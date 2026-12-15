// Jest transform for the ES-module-only @noble packages: @noble/post-quantum
// 0.7.1 (SLH-DSA verification of post-quantum device approval, D258(b)) and
// the @noble/curves, @noble/hashes and @noble/ciphers 2.x it imports.
//
// The backend runs its tests as CommonJS through ts-jest. Without
// --experimental-vm-modules Jest loads every file as CommonJS, so these
// files are rewritten from ESM to CommonJS here, with esbuild: the same tool
// that bundles them into the API Lambda (src/api-serverless/esbuild.config.mjs).
// jest.config.ts applies it only to those packages; everything else in
// node_modules stays untransformed.
const { createHash } = require('node:crypto');
const { transformSync, version } = require('esbuild');

module.exports = {
  process(sourceText, sourcePath) {
    const { code, map } = transformSync(sourceText, {
      loader: 'js',
      format: 'cjs',
      target: 'node20',
      sourcefile: sourcePath,
      sourcemap: true
    });
    return { code, map };
  },
  getCacheKey(sourceText, sourcePath) {
    return createHash('sha256')
      .update('jest-esm-to-cjs:1:')
      .update(version)
      .update('\0')
      .update(sourcePath)
      .update('\0')
      .update(sourceText)
      .digest('hex');
  }
};
