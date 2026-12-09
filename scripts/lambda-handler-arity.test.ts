import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';

/**
 * The Lambda nodejs24.x runtime fails every invocation of a handler that
 * declares a third (callback) parameter. Bundle each deployed entry point,
 * load it in a fresh Node process the way Lambda does, and check that the
 * configured export is a function taking at most (event, context).
 */
const repoRoot = path.resolve(__dirname, '..');
const run = promisify(execFile);

// Packages the service builds keep out of their bundles (native or binary).
const EXTERNAL = [
  '@contentauth/c2pa-node',
  '@ffmpeg-installer/ffmpeg',
  'db-migrate',
  'db-migrate-mysql',
  'fluent-ffmpeg',
  'imagescript',
  'libheif-js',
  'libheif-js/*',
  'sharp'
];

const CHECK = `
const [file, name] = process.argv.slice(1);
try {
  const handler = require(file)[name];
  console.log(JSON.stringify({ type: typeof handler, length: handler?.length }));
  process.exit(0);
} catch (error) {
  console.log(JSON.stringify({ error: String(error?.message ?? error).split('\\n')[0] }));
  process.exit(0);
}
`;

interface BuildError {
  readonly text: string;
  readonly location?: { readonly file: string } | null;
}

interface Entry {
  readonly name: string;
  readonly file: string;
  readonly exportName: string;
  readonly cwd: string;
}

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), 'utf8');
}

function trackedFiles(): string[] {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.status !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr}`);
  }
  return result.stdout.split('\0').filter(Boolean);
}

function serverlessEntries(): Entry[] {
  return trackedFiles()
    .filter((file) => /^src\/[^/]+\/serverless\.ya?ml$/.test(file))
    .flatMap((file) => {
      const dir = path.dirname(file);
      return Array.from(read(file).matchAll(/^\s+handler:\s*(\S+)\s*$/gm)).map(
        ([, spec]) => {
          const dot = spec.lastIndexOf('.');
          return {
            name: `${dir}: ${spec}`,
            file: `${dir}/${spec.slice(0, dot)}.ts`,
            exportName: spec.slice(dot + 1),
            cwd: dir
          };
        }
      );
    });
}

function otherEntries(): Entry[] {
  const services: { name: string; deploy_adapter: string }[] = JSON.parse(
    read('src/config/deploy-services.json')
  ).services;
  return services.flatMap((service): Entry[] => {
    switch (service.deploy_adapter) {
      case 'api-zip':
        return [
          {
            name: service.name,
            file: 'src/api-serverless/src/handler.ts',
            exportName: 'handler',
            cwd: 'src/api-serverless'
          }
        ];
      case 'direct-lambda-zip':
      case 'special-script':
        return [
          {
            name: service.name,
            file: `src/${service.name}/index.ts`,
            exportName: 'handler',
            cwd: `src/${service.name}`
          }
        ];
      default:
        return [];
    }
  });
}

function unique(entries: Entry[]): Entry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = `${entry.file}#${entry.exportName}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function bundle(entries: Entry[], outdir: string): Promise<void> {
  const points = (list: Entry[]) =>
    Object.fromEntries(
      list.map((entry) => [
        bundleName(entries, entry),
        path.join(repoRoot, entry.file)
      ])
    );
  const shared = {
    bundle: true,
    platform: 'node' as const,
    target: 'es2020',
    format: 'cjs' as const,
    outdir,
    external: EXTERNAL,
    logLevel: 'silent' as const
  };
  const api = entries.filter((entry) => entry.cwd === 'src/api-serverless');
  const rest = entries.filter((entry) => entry.cwd !== 'src/api-serverless');
  const repoSrc = path.join(repoRoot, 'src');
  await build({ ...shared, entryPoints: points(rest) });
  // Same aliases as src/api-serverless/esbuild.config.mjs.
  await build({
    ...shared,
    entryPoints: points(api),
    alias: Object.fromEntries(
      ['constants', 'minting-claims', 'entities', 'numbers', 'strings'].map(
        (name) => [`@/${name}`, path.join(repoSrc, name)]
      )
    )
  });
}

function bundleName(entries: Entry[], entry: Entry): string {
  return `entry-${entries.indexOf(entry)}`;
}

async function inspect(
  entries: Entry[],
  entry: Entry,
  outdir: string
): Promise<string | null> {
  const file = path.join(outdir, `${bundleName(entries, entry)}.js`);
  const { stdout } = await run(
    process.execPath,
    ['-e', CHECK, file, entry.exportName],
    {
      cwd: path.join(repoRoot, entry.cwd),
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        NODE_PATH: [
          path.join(repoRoot, 'node_modules'),
          path.join(repoRoot, 'src/api-serverless/node_modules')
        ].join(path.delimiter),
        AWS_REGION: 'eu-west-1',
        AWS_LAMBDA_FUNCTION_NAME: entry.exportName
      }
    }
  );
  const lines = stdout.trim().split('\n');
  const result = JSON.parse(lines[lines.length - 1]);
  if (result.error) return `${entry.name}: failed to load (${result.error})`;
  if (result.type !== 'function') {
    return `${entry.name}: export is ${result.type}`;
  }
  if (result.length > 2) {
    return `${entry.name}: declares ${result.length} parameters`;
  }
  return null;
}

async function inspectAll(entries: Entry[], outdir: string): Promise<string[]> {
  const failures: string[] = [];
  const queue = [...entries];
  const workers = Array.from(
    { length: Math.max(1, Math.min(4, os.cpus().length - 1)) },
    async () => {
      for (let entry = queue.shift(); entry; entry = queue.shift()) {
        const failure = await inspect(entries, entry, outdir);
        if (failure) failures.push(failure);
      }
    }
  );
  await Promise.all(workers);
  return failures.sort((a, b) => a.localeCompare(b));
}

describe('Lambda handler arity', () => {
  const entries = unique([...serverlessEntries(), ...otherEntries()]);
  let outdir: string;

  beforeAll(() => {
    outdir = mkdtempSync(path.join(os.tmpdir(), 'lambda-handler-arity-'));
  });

  afterAll(() => {
    rmSync(outdir, { recursive: true, force: true });
  });

  it('finds every deployed entry point', () => {
    expect(entries.length).toBeGreaterThan(60);
    expect(entries.map((entry) => entry.file)).toEqual(
      expect.arrayContaining([
        'src/api-serverless/src/handler.ts',
        'src/mediaResizerLoop/index.ts',
        'src/nextgenMediaProxyInterceptor/index.ts'
      ])
    );
  });

  it('exports an (event, context) function from every entry point', async () => {
    await bundle(entries, outdir).catch((error: { errors?: BuildError[] }) => {
      throw new Error(
        (error.errors ?? [])
          .map((e) => `${e.location?.file ?? ''}: ${e.text}`)
          .join('\n') || String(error)
      );
    });
    expect(await inspectAll(entries, outdir)).toEqual([]);
  }, 900_000);
});
