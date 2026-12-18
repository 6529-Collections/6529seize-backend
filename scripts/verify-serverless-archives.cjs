// Exercise the CommonJS interfaces used by the Serverless 3 downloader
// in a native Node process, where it can also load ESM dependencies.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

async function verify() {
  const fromServerless = createRequire(
    require.resolve('serverless/bin/serverless.js')
  );
  const fromDownloader = createRequire(
    fromServerless.resolve('@serverless/utils/download')
  );
  const fileType = fromDownloader('file-type');
  const decompress = fromDownloader('decompress');
  assert.equal(fromServerless('decompress'), decompress);
  const bytes = readFileSync(
    join(
      __dirname,
      '../src/artwork-documentation/museum/fixtures/synthetic-installation.zip'
    )
  );

  assert.equal((await fileType.fromBuffer(bytes)).ext, 'zip');
  const files = await decompress(bytes, {
    filter: (file) => file.path === 'README.txt'
  });
  assert.equal(files.length, 1);
  assert.match(
    files[0].data.toString(),
    /^Synthetic installation test package\./
  );
}

verify().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
