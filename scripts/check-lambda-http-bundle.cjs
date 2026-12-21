// Tree shaking can parse unused modules. Only the emitted files are shipped.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) =>
  JSON.parse(fs.readFileSync(path.join('dist', name), 'utf8'));

function checkOutput(file, inputs, sources) {
  const emitted = Object.keys(inputs).filter(
    (p) => inputs[p].bytesInOutput > 0
  );
  assert.ok(
    emitted.length > 0 && sources.length > 0,
    `Empty inputs in ${file}`
  );

  for (const dependency of [...emitted, ...sources]) {
    const name = '/' + dependency.replaceAll('\\', '/');
    assert.ok(
      !name.includes('/node_modules/node-fetch/') &&
        !name.includes('/@sentry/serverless/esm/gcpfunction/') &&
        !name.includes('/@sentry/serverless/cjs/'),
      `Unexpected Lambda dependency in ${file} from ${dependency}`
    );
  }

  // Sidecars such as the PDF parser are plain worker threads.
  if (file === 'index.js') {
    assert.ok(
      emitted.some((p) =>
        p.replaceAll('\\', '/').includes('/@sentry/serverless/esm/awslambda')
      ),
      'Expected the AWS monitoring wrapper in the handler'
    );
  }
}

function checkLambdaHttpBundle({ outputs }, readOutput = read) {
  assert.ok(outputs['dist/index.js'], 'Expected the Lambda handler');
  for (const [output, { inputs }] of Object.entries(outputs)) {
    if (!output.endsWith('.js')) continue;
    assert.match(output, /^dist\/[\w.-]+\.js$/);
    const file = path.posix.basename(output);
    checkOutput(file, inputs, readOutput(file + '.map').sources);
  }
}

module.exports = checkLambdaHttpBundle;

if (require.main === module) {
  const sdk = require('@sentry/serverless/package.json');
  assert.equal(path.posix.normalize(sdk.module), 'esm/index.js');
  checkLambdaHttpBundle(read('esbuild-meta.json'));
}
