'use strict';

const { readFile } = require('node:fs/promises');

// Serverless 3 passes json-refs a processor for YAML and JSON. It only reads
// references, so multipart request handling is unnecessary here.
async function readReference(location, encoding) {
  if (location.startsWith('file://')) {
    return readFile(location.slice('file://'.length), encoding);
  }
  if (!location.includes('://')) {
    return readFile(location, encoding);
  }

  const url = new URL(location);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Unsupported reference scheme');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Reference request failed with HTTP ' + response.status);
  }
  return response.text();
}

exports.load = async function load(location, options = {}) {
  if (typeof location !== 'string') {
    throw new TypeError('Reference location must be a string');
  }
  const { processContent, encoding = 'utf8', method = 'get' } = options;
  if (method !== 'get' || options.prepareRequest !== undefined) {
    throw new TypeError('Only unmodified reference reads are supported');
  }
  if (processContent !== undefined && typeof processContent !== 'function') {
    throw new TypeError('Reference processing requires a callback');
  }
  const text = await readReference(location, encoding);
  if (!processContent) return text;
  return new Promise((resolve, reject) => {
    processContent({ text, location }, (error, value) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
};
