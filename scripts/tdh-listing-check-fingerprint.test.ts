import * as esbuild from 'esbuild';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

type Resolution = { absWorkingDir?: string; platform?: 'node' };
const tdhListingCheckFingerprint: {
  (bundler: typeof esbuild, resolution: Resolution): Promise<string>;
  inputs(bundler: typeof esbuild, resolution: Resolution): Promise<string[]>;
  define(fingerprint: string): Record<string, string>;
  ENV_NAME: string;
  CHECK_ENTRY: string;
} = require('./tdh-listing-check-fingerprint.cjs');

const repoRoot = path.resolve(__dirname, '..');
const apiPackage = path.join(repoRoot, 'src', 'api-serverless');
const { CHECK_ENTRY } = tdhListingCheckFingerprint;

type Tree = Record<string, string>;

// A check that reaches an adapter, a constant outside it, a JSON input and a
// library with a dependency of its own; the rest is code a check never loads.
function checkout(changes: Tree = {}): Tree {
  return {
    [CHECK_ENTRY]:
      "import { describe } from '../adapter/provider';\nexport const check = describe;\n",
    'src/adapter/provider.ts': [
      "import { RATE } from '../shared/constants';",
      "import abi from './abi.json';",
      "import { hash } from 'hasher';",
      'export const describe = () => hash(RATE + abi.length);'
    ].join('\n'),
    'src/adapter/abi.json': '[1]',
    'src/shared/constants.ts': 'export const RATE = 1;\n',
    'node_modules/hasher/package.json':
      '{"name":"hasher","version":"1.0.0","main":"index.js"}',
    'node_modules/hasher/index.js':
      "exports.hash = (value) => require('keccak')(value);\n",
    'node_modules/keccak/package.json':
      '{"name":"keccak","version":"1.0.0","main":"index.js"}',
    'node_modules/keccak/index.js': 'module.exports = (value) => value;\n',
    'src/adapter/provider.test.ts': 'test("a", () => {});\n',
    'src/collect/collect-tdh-listings.service.ts': 'export const s = 1;\n',
    'src/other/unrelated.ts': 'export const unrelated = 1;\n',
    ...changes
  };
}

describe('tdhListingCheckFingerprint', () => {
  const roots: string[] = [];

  function write(tree: Tree): Resolution {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tdh-check-'));
    roots.push(root);
    for (const [file, content] of Object.entries(tree)) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    return { absWorkingDir: root, platform: 'node' };
  }

  const fingerprintOf = (tree: Tree) =>
    tdhListingCheckFingerprint(esbuild, write(tree));

  afterEach(() => {
    for (const root of roots.splice(0))
      fs.rmSync(root, { recursive: true, force: true });
  });
  afterAll(() => esbuild.stop());

  it('is the same for the same checking code in another checkout', async () => {
    const fingerprint = await fingerprintOf(checkout());
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    await expect(fingerprintOf(checkout())).resolves.toBe(fingerprint);
  });

  it.each<[string, Tree]>([
    ['the check module', { [CHECK_ENTRY]: 'export const check = 1;\n' }],
    [
      'a module the check imports',
      { 'src/adapter/provider.ts': 'export const describe = () => 9;\n' }
    ],
    [
      'a shared constant the adapter imports from elsewhere',
      { 'src/shared/constants.ts': 'export const RATE = 2;\n' }
    ],
    ['an input that is not code', { 'src/adapter/abi.json': '[1,2]' }],
    [
      'a library file',
      { 'node_modules/hasher/index.js': 'exports.hash = (value) => value;\n' }
    ],
    [
      "a library's own dependency, with every version unchanged",
      { 'node_modules/keccak/index.js': 'module.exports = () => 0;\n' }
    ]
  ])('changes when %s changes', async (_name, changes) => {
    expect(await fingerprintOf(checkout(changes))).not.toBe(
      await fingerprintOf(checkout())
    );
  });

  it('changes when the check starts to load another file', async () => {
    expect(
      await fingerprintOf(
        checkout({
          [CHECK_ENTRY]:
            "import { describe } from '../adapter/provider';\nimport { unrelated } from '../other/unrelated';\nexport const check = [describe, unrelated];\n"
        })
      )
    ).not.toBe(await fingerprintOf(checkout()));
  });

  it('ignores code a check never loads', async () => {
    expect(
      await fingerprintOf(
        checkout({
          'src/adapter/provider.test.ts': 'test("b", () => {});\n',
          'src/collect/collect-tdh-listings.service.ts': 'export const s = 2;',
          'src/other/unrelated.ts': 'export const unrelated = 2;\n',
          'src/other/new-loop.ts': 'export const loop = 1;\n',
          'node_modules/unused/index.js': 'module.exports = 1;\n'
        })
      )
    ).toBe(await fingerprintOf(checkout()));
  });

  it('tells one content of an input from another', async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), fc.jsonValue(), async (one, other) => {
        const [first, second] = [one, other].map((value) =>
          JSON.stringify([value])
        );
        const same =
          (await fingerprintOf(checkout({ 'src/adapter/abi.json': first }))) ===
          (await fingerprintOf(checkout({ 'src/adapter/abi.json': second })));
        expect(same).toBe(first === second);
      }),
      { numRuns: 15 }
    );
  });

  it('stops the build when the check cannot be bundled', async () => {
    const { 'node_modules/keccak/index.js': _missing, ...tree } = checkout();
    await expect(fingerprintOf(tree)).rejects.toThrow();
  });
});

describe('the TDH listing check in this repository', () => {
  const resolution: Resolution = {
    absWorkingDir: apiPackage,
    platform: 'node'
  };
  const fromRepo = (file: string) =>
    path
      .relative(repoRoot, path.resolve(apiPackage, file))
      .split(path.sep)
      .join('/');
  let inputs: string[];

  beforeAll(async () => {
    inputs = (await tdhListingCheckFingerprint.inputs(esbuild, resolution)).map(
      fromRepo
    );
  });
  afterAll(() => esbuild.stop());

  it('is fingerprinted with everything a check runs', async () => {
    await expect(
      tdhListingCheckFingerprint(esbuild, resolution)
    ).resolves.toMatch(/^[0-9a-f]{64}$/);
    expect(inputs).toEqual(
      expect.arrayContaining([
        'src/api-serverless/src/collect/collect-tdh-listing-check.ts',
        'src/marketplace/provider.opensea.ts',
        'src/marketplace/quote-validation.ts',
        'src/marketplace/seaport.hash.ts',
        'src/marketplace/seaport.registry.ts',
        'src/marketplace/seaport.schema.ts',
        // Outside the adapter: the supported network and the contract addresses.
        'src/ethereum-rpc/ethereum-rpc-network.ts',
        'src/constants/index.ts'
      ])
    );
    for (const library of ['ethers', 'zod'])
      expect(
        inputs.some((file) => file.startsWith(`node_modules/${library}/`))
      ).toBe(true);
  });

  // Every file here discards the remembered checks when it changes. Code a
  // check does not need (the listing service, Redis, the database) must stay
  // out, or most deploys will discard them again. A new entry is fine when the
  // check really runs that code.
  it('loads only the adapter and the shared modules it needs', () => {
    const allowed = [
      /^node_modules\//,
      /^src\/api-serverless\/src\/collect\/collect-tdh-listing-check\.ts$/,
      /^src\/marketplace\/(?!.*\.test\.ts$)/,
      /^src\/constants\//,
      /^src\/ethereum-rpc\/ethereum-rpc[-.](?:network|config)\.ts$/,
      /^src\/(?:exceptions|logger-context|logging|operational-errors|provider-secret-redaction)\.ts$/
    ];
    expect(
      inputs.filter((file) => !allowed.some((pattern) => pattern.test(file)))
    ).toEqual([]);
  });

  it('reaches the listing service through the build', async () => {
    const service = fs.readFileSync(
      path.join(apiPackage, 'src/collect/collect-tdh-listings.service.ts'),
      'utf8'
    );
    const variable = `process.env.${tdhListingCheckFingerprint.ENV_NAME}`;
    expect(service).toContain(variable);
    const built = await esbuild.transform(service, {
      loader: 'ts',
      define: tdhListingCheckFingerprint.define('stamped-fingerprint')
    });
    expect(built.code).toContain('"stamped-fingerprint"');
    expect(built.code).not.toContain(variable);

    // The deploy build stamps the bundle with the check's own fingerprint,
    // found the way the bundle itself finds modules.
    const build = fs.readFileSync(
      path.join(apiPackage, 'esbuild.config.mjs'),
      'utf8'
    );
    expect(build.replace(/\s+/g, ' ')).toContain(
      'define: tdhListingCheckFingerprint.define( await tdhListingCheckFingerprint(esbuild, resolution) )'
    );
    expect(build).toContain('...resolution,');
  });
});
