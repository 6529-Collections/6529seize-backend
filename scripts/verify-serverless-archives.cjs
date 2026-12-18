// Exercise the CommonJS interfaces used by the Serverless 3 downloader
// in a native Node process, where it can also load ESM dependencies.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const AdmZip = require('adm-zip');

async function verify() {
  const fromDownloader = createRequire(
    require.resolve('@serverless/utils/download')
  );
  const fileType = fromDownloader('file-type');
  const decompress = fromDownloader('decompress');
  const zip = new AdmZip();
  zip.addFile('a.txt', Buffer.from('first'));
  zip.addFile('b.txt', Buffer.from('second'));
  const bytes = zip.toBuffer();

  assert.equal((await fileType.fromBuffer(bytes)).ext, 'zip');
  const files = await decompress(bytes, {
    filter: (file) => file.path === 'b.txt'
  });
  assert.equal(files.length, 1);
  assert.equal(files[0].data.toString(), 'second');
}

verify().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
