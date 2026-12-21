// NextGen media workers publish a plain Lambda handler without Sentry.
// Validate the files actually emitted, including the map shipped with the ZIP.
const assert = require('node:assert/strict');
const fs = require('node:fs');

const read = (name) => JSON.parse(fs.readFileSync(name, 'utf8'));
const { inputs } = read('dist/esbuild-meta.json').outputs['dist/index.js'];
const { sources } = read('dist/index.js.map');
const emitted = Object.keys(inputs).filter((p) => inputs[p].bytesInOutput > 0);
assert.ok(emitted.includes('index.ts') && sources.length > 0);
for (const file of [...emitted, ...sources]) {
  const name = '/' + file.replaceAll('\\', '/');
  assert.ok(
    !name.includes('/node_modules/node-fetch/'),
    `Unexpected HTTP client in ${file}`
  );
}
