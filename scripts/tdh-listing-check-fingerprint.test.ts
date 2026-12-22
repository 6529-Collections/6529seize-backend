import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tdhListingCheckFingerprint: {
  (repoRoot: string): string;
  ENV_NAME: string;
} = require('./tdh-listing-check-fingerprint.cjs');

const repoRoot = path.resolve(__dirname, '..');
const ADAPTER = 'src/marketplace/provider.opensea.ts';
const SERVICE =
  'src/api-serverless/src/collect/collect-tdh-listings.service.ts';

type Tree = Record<string, string>;

function installed(name: string, version: string, main: string): Tree {
  return {
    [`node_modules/${name}/package.json`]: JSON.stringify({
      name,
      version,
      main
    }),
    [`node_modules/${name}/${main}`]: ''
  };
}

function checkout(changes: Tree = {}): Tree {
  return {
    [ADAPTER]: 'export const adapter = 1;\n',
    'src/marketplace/seaport.hash.ts': 'export const hash = 2;\n',
    [SERVICE]: 'export const service = 3;\n',
    ...installed('ethers', '6.17.0', 'lib.commonjs/index.js'),
    // Like the real package: a manifest beside the entry that names nothing.
    'node_modules/ethers/lib.commonjs/package.json': '{"type":"commonjs"}',
    ...installed('zod', '4.1.0', 'index.cjs'),
    ...changes
  };
}

describe('tdhListingCheckFingerprint', () => {
  const roots: string[] = [];

  function fingerprintOf(tree: Tree, order = Object.keys(tree)): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tdh-check-'));
    roots.push(root);
    for (const file of order) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, tree[file]);
    }
    return tdhListingCheckFingerprint(root);
  }

  afterEach(() => {
    for (const root of roots.splice(0))
      fs.rmSync(root, { recursive: true, force: true });
  });

  it('is the same for the same checking code, whatever order it was written in', () => {
    const tree = checkout();
    const fingerprint = fingerprintOf(tree);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintOf(tree, Object.keys(tree).reverse())).toBe(fingerprint);
  });

  it.each<[string, Tree]>([
    ['an adapter file changes', { [ADAPTER]: 'export const adapter = 9;\n' }],
    ['an adapter file appears', { 'src/marketplace/new-rule.ts': '' }],
    [
      'a nested adapter file appears',
      { 'src/marketplace/seaport/new-rule.ts': '' }
    ],
    ['the listing service changes', { [SERVICE]: 'export const s = 9;\n' }],
    ['ethers is upgraded', installed('ethers', '6.18.0', 'index.js')],
    ['zod is upgraded', installed('zod', '4.2.0', 'index.cjs')]
  ])('changes when %s', (_name, changes) => {
    expect(fingerprintOf(checkout(changes))).not.toBe(
      fingerprintOf(checkout())
    );
  });

  it('changes when an adapter file is renamed', () => {
    const { [ADAPTER]: source, ...rest } = checkout();
    expect(
      fingerprintOf({ ...rest, 'src/marketplace/provider.renamed.ts': source })
    ).not.toBe(fingerprintOf(checkout()));
  });

  it('ignores tests, fixtures, other code and files that are not source', () => {
    expect(
      fingerprintOf(
        checkout({
          'src/marketplace/provider.opensea.test.ts': 'test("a", () => {});',
          'src/marketplace/market-batch.test-fixture.ts': 'export {};',
          'src/marketplace/README.md': 'notes',
          'src/market-depth/opensea-poller.ts': 'export const poller = 1;',
          'src/api-serverless/src/collect/collect-tdh-listings-service.test.ts':
            'test("b", () => {});'
        })
      )
    ).toBe(fingerprintOf(checkout()));
  });

  it('tells one file content from another', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (one, other) => {
        const same =
          fingerprintOf(checkout({ [ADAPTER]: one })) ===
          fingerprintOf(checkout({ [ADAPTER]: other }));
        expect(same).toBe(one === other);
      }),
      { numRuns: 20 }
    );
  });

  it('stops the build when a library the check uses is not installed', () => {
    const tree = checkout();
    delete tree['node_modules/zod/package.json'];
    delete tree['node_modules/zod/index.cjs'];
    expect(() => fingerprintOf(tree)).toThrow();
  });

  it('stamps this repository, under the name the listing service reads', () => {
    expect(tdhListingCheckFingerprint(repoRoot)).toMatch(/^[0-9a-f]{64}$/);
    const variable = `process.env.${tdhListingCheckFingerprint.ENV_NAME}`;
    expect(fs.readFileSync(path.join(repoRoot, SERVICE), 'utf8')).toContain(
      variable
    );
    // The API's deploy build replaces that expression with the fingerprint.
    const build = fs.readFileSync(
      path.join(repoRoot, 'src/api-serverless/esbuild.config.mjs'),
      'utf8'
    );
    expect(build).toMatch(
      /define:\s*\{[^}]*\[`process\.env\.\$\{tdhListingCheckFingerprint\.ENV_NAME\}`\]:\s*JSON\.stringify\(\s*tdhListingCheckFingerprint\(/
    );
  });
});
