// Run in the Lambda package directory before zipping the handler and map.
// Tree shaking can parse unused modules. Only files in the output are shipped.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) =>
  JSON.parse(fs.readFileSync(path.join('dist', name), 'utf8'));
const sdk = require('@sentry/serverless/package.json');
assert.equal(path.posix.normalize(sdk.module), 'esm/index.js');

const { inputs } = read('esbuild-meta.json').outputs['dist/index.js'];
const emitted = Object.keys(inputs).filter((p) => inputs[p].bytesInOutput > 0);
const { sources } = read('index.js.map');
assert.ok(emitted.length > 0 && sources.length > 0);

for (const file of [...emitted, ...sources]) {
  const name = '/' + file.replaceAll('\\', '/');
  assert.ok(
    !name.includes('/node_modules/node-fetch/') &&
      !name.includes('/@sentry/serverless/esm/gcpfunction/') &&
      !name.includes('/@sentry/serverless/cjs/gcpfunction/'),
    `Unexpected Lambda dependency in ${file}`
  );
}
assert.ok(
  emitted.some((file) => file.includes('/@sentry/serverless/esm/awslambda')),
  'Expected the AWS monitoring wrapper in the handler'
);
