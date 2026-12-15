import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Every Lambda this repository deploys runs on one Node.js runtime. A
 * Serverless file, deploy script or template that names another `nodejs*.x`
 * runtime would quietly move that function back to it on its next deploy.
 * When moving to a newer runtime, change LAMBDA_RUNTIME and every file this
 * guard lists together.
 */
const LAMBDA_RUNTIME = 'nodejs24.x';
const repoRoot = path.resolve(__dirname, '..');
const RUNTIME = /\bnodejs\d+\.x\b/g;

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

function isDeployConfig(file: string): boolean {
  if (file.startsWith('.github/workflows/')) return true;
  if (file === 'scripts/generate-deploy-config.mjs') return true;
  if (file.startsWith('ops/monitoring/') && /\.(json|mjs)$/.test(file)) {
    return !file.endsWith('package-lock.json');
  }
  if (!file.startsWith('src/')) return false;
  return /\/(serverless\.(ya?ml|ts)|deploy\.sh)$/.test(file);
}

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), 'utf8');
}

describe('Lambda runtime guard', () => {
  const files = trackedFiles().filter(isDeployConfig);

  it('finds the deploy configuration it guards', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        '.github/workflows/deploy.yml',
        'scripts/generate-deploy-config.mjs',
        'src/api-serverless/serverless.ts',
        'src/nextgenMediaProxyInterceptor/deploy.sh'
      ])
    );
  });

  it(`names no Node.js Lambda runtime other than ${LAMBDA_RUNTIME}`, () => {
    const others = files.flatMap((file) =>
      (read(file).match(RUNTIME) ?? [])
        .filter((runtime) => runtime !== LAMBDA_RUNTIME)
        .map((runtime) => `${file}: ${runtime}`)
    );
    expect(others).toEqual([]);
  });

  it(`declares ${LAMBDA_RUNTIME} in every Serverless service`, () => {
    const services = files.filter((file) => /\/serverless\.ya?ml$/.test(file));
    expect(services.length).toBeGreaterThan(0);
    const missing = services.filter(
      (file) =>
        !new RegExp(String.raw`^\s+runtime: ${LAMBDA_RUNTIME}\s*$`, 'm').test(
          read(file)
        )
    );
    expect(missing).toEqual([]);
  });
});
