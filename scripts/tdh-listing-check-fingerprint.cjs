// A fingerprint of the code that checks an indexed TDH listing's signed order.
// The API build stamps it into the bundle (src/api-serverless/esbuild.config.mjs)
// and GET /collect/tdh-listings remembers its checks under it, so a deploy that
// leaves this code alone keeps them and rechecks only the orders that are new.
//
// The code is found, not listed: the check module is bundled on its own and
// every file the bundler loads for it counts, libraries and their own
// dependencies included. Nothing a check runs can change without changing the
// fingerprint, and code a check never loads does not count.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** The build replaces `process.env.<this>` in the bundle with the fingerprint. */
const ENV_NAME = 'TDH_LISTING_CHECK_FINGERPRINT';

/** The check and the key its result is remembered under, from the API package. */
const CHECK_ENTRY = 'src/collect/collect-tdh-listing-check.ts';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** Code-unit order: the same on every machine, whatever its locale. */
function byName(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Every file the check loads, relative to the API package, in a fixed order.
 * `resolution` is how the API bundle finds and loads modules (its working
 * directory, aliases, platform), so these are the files the deployed check
 * is built from.
 */
async function tdhListingCheckInputs(esbuild, resolution = {}) {
  const { metafile } = await esbuild.build({
    ...resolution,
    entryPoints: [CHECK_ENTRY],
    bundle: true,
    write: false,
    metafile: true,
    logLevel: 'silent'
  });
  return Object.keys(metafile.inputs).sort(byName);
}

/** Changes when the content of any file the check loads changes, and only then. */
async function tdhListingCheckFingerprint(esbuild, resolution = {}) {
  const root = resolution.absWorkingDir ?? process.cwd();
  const inputs = await tdhListingCheckInputs(esbuild, resolution);
  return sha256(
    JSON.stringify(
      inputs.map((file) => [
        file,
        sha256(fs.readFileSync(path.resolve(root, file)))
      ])
    )
  );
}

/** The esbuild `define` that puts a fingerprint where the listing service reads it. */
function tdhListingCheckDefine(fingerprint) {
  return { [`process.env.${ENV_NAME}`]: JSON.stringify(fingerprint) };
}

module.exports = tdhListingCheckFingerprint;
module.exports.inputs = tdhListingCheckInputs;
module.exports.define = tdhListingCheckDefine;
module.exports.ENV_NAME = ENV_NAME;
module.exports.CHECK_ENTRY = CHECK_ENTRY;
