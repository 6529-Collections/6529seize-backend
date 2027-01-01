// Validate the files about to be zipped. Esbuild may parse unused modules
// during tree shaking, so inspect the two emitted outputs, not all inputs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dist = path.resolve(__dirname, '../src/artworkDocumentationProcessor/dist');
const readJson = (file) =>
  JSON.parse(fs.readFileSync(path.join(dist, file), 'utf8'));
const { outputs } = readJson('esbuild-meta.json');
const sdk = require('@sentry/serverless/package.json');

// The alias is local to this worker and must follow the SDK's ESM entry.
assert.equal(path.posix.normalize(sdk.module), 'esm/index.js');

function checkFiles(files) {
  for (const file of files) {
    const name = '/' + file.split(path.sep).join('/');
    assert.ok(
      !name.includes('/node_modules/node-fetch/') &&
        !name.includes('/node_modules/@sentry/serverless/esm/gcpfunction/'),
      `Unexpected worker dependency in ${file}`
    );
  }
}

checkFiles(fs.readdirSync(dist, { recursive: true }));

for (const file of ['index.js', 'pdf-validation-worker.js']) {
  const { inputs } = outputs['dist/' + file];
  const emitted = Object.keys(inputs).filter(
    (name) => inputs[name].bytesInOutput > 0
  );
  const { sources } = readJson(file + '.map');
  assert.ok(emitted.length > 0 && sources.length > 0);
  checkFiles(emitted);
  checkFiles(sources);
  if (file === 'index.js') {
    assert.ok(
      emitted.some((name) =>
        name.includes('/@sentry/serverless/esm/awslambda')
      ),
      'Expected the AWS monitoring wrapper in the handler'
    );
  }
}
