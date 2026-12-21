// file-type is ESM-only. Exercise the real buffer parser under CommonJS
// Jest with the same bundling target as the attachmentsProcessor Lambda.
const { buildSync } = require('esbuild');

module.exports = {
  process(_source, filename) {
    const result = buildSync({
      entryPoints: [filename],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'es2020',
      write: false
    });
    return { code: result.outputFiles[0].text };
  }
};
