const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const pin = {
  version: '7.10.0',
  bytes: 30147456,
  sha256: '615e014705af34861e789e0b2a11075d3c80db134f881e937265479a4a83996e'
};

function verify(bytes, artifact, recovery = '') {
  if (
    bytes.length !== artifact.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== artifact.sha256
  ) {
    throw new Error('OpenAPI generator integrity check failed.' + recovery);
  }
}

function cached(file, artifact) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return false;
  const recovery =
    ' Invalidate the cached node_modules/@openapitools/openapi-generator-cli/' +
    `versions/${artifact.version}.jar and restore the pinned artifact.`;
  if (!info.isFile() || info.size !== artifact.bytes) {
    throw new Error('Unexpected OpenAPI generator file.' + recovery);
  }
  verify(fs.readFileSync(file), artifact, recovery);
  return true;
}

async function download(artifact, request) {
  const signal = AbortSignal.timeout(90000);
  try {
    return await fetchVerified(artifact, request, signal);
  } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError') {
      throw new Error('OpenAPI generator download timed out after 90 seconds');
    }
    throw error;
  }
}

async function fetchVerified(artifact, request, signal) {
  const url =
    'https://repo.maven.apache.org/maven2/org/openapitools/' +
    `openapi-generator-cli/${artifact.version}/openapi-generator-cli-${artifact.version}.jar`;
  const response = await request(url, {
    redirect: 'error',
    signal
  });
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel?.();
    const retry = response.headers.get('retry-after');
    const advice = /^\d+$/.test(retry) ? ` (Retry-After: ${retry})` : '';
    throw new Error(`OpenAPI generator HTTP ${response.status}${advice}`);
  }
  const length = response.headers.get('content-length');
  if (length !== null && length !== String(artifact.bytes)) {
    await response.body.cancel();
    throw new Error('Unexpected OpenAPI generator content length');
  }
  const bytes = Buffer.alloc(artifact.bytes);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > bytes.length) {
      throw new Error('Oversized OpenAPI generator download');
    }
    bytes.set(chunk, size);
    size += chunk.length;
  }
  verify(bytes.subarray(0, size), artifact);
  return bytes;
}

async function ensureJar(directory, config, offline, request, artifact = pin) {
  if (
    config.version !== artifact.version ||
    config.storageDir !== undefined ||
    config.useDocker
  ) {
    throw new Error('Review the OpenAPI generator version, storage and digest');
  }
  const versions = path.join(directory, 'versions');
  fs.mkdirSync(versions, { recursive: true });
  if (!fs.lstatSync(versions).isDirectory()) {
    throw new Error('Unexpected OpenAPI generator storage');
  }
  const file = path.join(versions, artifact.version + '.jar');
  if (cached(file, artifact)) return;
  if (offline) throw new Error('OpenAPI generator missing in offline mode');
  const bytes = await download(artifact, request);
  const temp = fs.mkdtempSync(path.join(versions, '.verified-'));
  const staged = path.join(temp, 'generator.jar');
  try {
    fs.writeFileSync(staged, bytes, { flag: 'wx' });
    try {
      fs.linkSync(staged, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!cached(file, artifact)) throw new Error('OpenAPI generator missing');
  } finally {
    fs.rmSync(staged, { force: true });
    fs.rmdirSync(temp);
  }
}

// The CLI resolves its config from PWD before INIT_CWD and process.cwd().
// Refuse a stale shell path before either the download or the CLI can run.
function assertConfigPath(directory, env) {
  const cwd = env.PWD || env.INIT_CWD || process.cwd();
  const expected = fs.realpathSync(path.join(directory, 'openapitools.json'));
  const actual = fs.realpathSync(path.resolve(cwd, 'openapitools.json'));
  if (path.relative(expected, actual) !== '') {
    throw new Error('OpenAPI generator would use a different config');
  }
}

module.exports = { assertConfigPath, ensureJar };

if (require.main === module) {
  assertConfigPath(__dirname, process.env);
  const directory = fs.realpathSync(
    path.join(__dirname, 'node_modules/@openapitools/openapi-generator-cli')
  );
  ensureJar(
    directory,
    require('./openapitools.json')['generator-cli'],
    ['true', '1'].includes(process.env.npm_config_offline),
    fetch
  ).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
