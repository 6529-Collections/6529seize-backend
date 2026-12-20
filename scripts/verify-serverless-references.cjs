'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, rm, rmdir, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');

const fromCli = createRequire(require.resolve('serverless/bin/serverless.js'));
const YamlParser = fromCli('serverless/lib/classes/yaml-parser');
const fromRefs = createRequire(fromCli.resolve('json-refs'));
const loader = fromRefs('path-loader');
assert.equal(
  fromRefs.resolve('path-loader'),
  require.resolve('../vendor/serverless-path-loader')
);

async function checkFiles(directory) {
  const source = path.join(directory, 'root.yml');
  const child = path.join(directory, 'child file.yml');
  const body = "value:\n  $ref: './leaf.json#/item'\n";
  await writeFile(child, body);
  await writeFile(path.join(directory, 'leaf.json'), '{"item":{"id":42}}');
  assert.equal(await loader.load(child), body);
  assert.equal(await loader.load('file://' + child), body);
  await assert.rejects(loader.load(source), { code: 'ENOENT' });

  const parser = new YamlParser({
    utils: {
      readFileSync(file) {
        assert.equal(file, source);
        return { entry: { $ref: './child%20file.yml#/value' } };
      }
    }
  });
  assert.deepEqual(await parser.parse(source), { entry: { id: 42 } });

  const failure = new Error('processor rejected the document');
  await assert.rejects(
    loader.load(child, {
      processContent({ text, location }, done) {
        assert.equal(text, body);
        assert.equal(location, child);
        done(failure);
      }
    }),
    (error) => error === failure
  );
}

async function checkRemote() {
  const previous = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(url.href);
    return url.pathname === '/child.yml'
      ? new Response('value: true')
      : new Response('Missing document', { status: 404 });
  };
  try {
    const location = 'https://example.invalid/child.yml';
    const parser = new YamlParser({
      utils: { readFileSync: () => ({ entry: { $ref: location } }) }
    });
    assert.deepEqual(await parser.parse('/root.yml'), {
      entry: { value: true }
    });
    const missing = 'https://example.invalid/missing';
    await assert.rejects(loader.load(missing), /HTTP 404/);
    await assert.rejects(loader.load('unsupported://example'), /scheme/);
    await assert.rejects(loader.load(location, { method: 'post' }), /reads/);
    assert.deepEqual(requests, [location, missing]);
  } finally {
    globalThis.fetch = previous;
  }
}

async function main() {
  const directory = await mkdtemp(path.join(tmpdir(), 'serverless-refs-'));
  try {
    await checkFiles(directory);
    await checkRemote();
  } finally {
    await rm(path.join(directory, 'child file.yml'), { force: true });
    await rm(path.join(directory, 'leaf.json'), { force: true });
    await rmdir(directory);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
