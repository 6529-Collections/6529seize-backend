// A fingerprint of the code that checks an indexed TDH listing's signed order.
// The API build stamps it into the bundle (src/api-serverless/esbuild.config.mjs)
// and GET /collect/tdh-listings remembers its checks under it, so a deploy that
// leaves this code alone keeps them and rechecks only the orders that are new.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

/** The build replaces `process.env.<this>` in the bundle with the fingerprint. */
const ENV_NAME = 'TDH_LISTING_CHECK_FINGERPRINT';

/** The marketplace adapter: every source file here can change a check's result. */
const CHECK_SOURCE_DIR = 'src/marketplace';

/** The caller's own conditions on a checked order, and how a check is keyed. */
const CHECK_SOURCE_FILES = [
  'src/api-serverless/src/collect/collect-tdh-listings.service.ts'
];

/** The libraries that parse and hash an order, as the adapter resolves them. */
const CHECK_PACKAGES = ['ethers', 'zod'];

const SOURCE_FILE = /\.ts$/;
const TEST_FILE = /\.test(?:-fixture)?\.ts$/;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** Code-unit order: the same on every machine, whatever its locale. */
function byName(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function sourceFilesUnder(repoRoot, dir) {
  return fs
    .readdirSync(path.join(repoRoot, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return sourceFilesUnder(repoRoot, file);
      return SOURCE_FILE.test(file) && !TEST_FILE.test(file) ? [file] : [];
    });
}

/** The installed version of a package, as code in the adapter imports it. */
function packageVersion(repoRoot, name) {
  const adapter = createRequire(
    path.join(repoRoot, CHECK_SOURCE_DIR, 'index.js')
  );
  let dir = path.dirname(adapter.resolve(name));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      const { name: found, version } = JSON.parse(
        fs.readFileSync(manifest, 'utf8')
      );
      if (found === name && typeof version === 'string') return version;
    }
    const parent = path.dirname(dir);
    if (parent === dir)
      throw new Error(`Could not read the installed version of ${name}`);
    dir = parent;
  }
}

/**
 * Changes when a check's source or one of its libraries changes, and only
 * then: tests, other code and the commit do not count.
 */
function tdhListingCheckFingerprint(repoRoot) {
  const sources = [
    ...sourceFilesUnder(repoRoot, CHECK_SOURCE_DIR),
    ...CHECK_SOURCE_FILES
  ]
    .sort(byName)
    .map((file) => [file, sha256(fs.readFileSync(path.join(repoRoot, file)))]);
  const packages = CHECK_PACKAGES.map((name) => [
    name,
    packageVersion(repoRoot, name)
  ]);
  return sha256(JSON.stringify({ sources, packages }));
}

module.exports = tdhListingCheckFingerprint;
module.exports.ENV_NAME = ENV_NAME;
