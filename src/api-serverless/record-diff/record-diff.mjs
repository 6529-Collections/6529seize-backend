#!/usr/bin/env node
/* global AbortSignal, Buffer, console, fetch, URL */
// Record-and-diff for API routes: replays a request set against two local
// API builds, or one API before and after a deploy, and diffs status, headers
// and body. Writes are recorded only against a deployed test API. See README.md next to this file, or run `node record-diff.mjs help`.
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPT_PATH = fileURLToPath(import.meta.url);

// The local API always listens on API_PORT (src/app.ts).
const API_PORT = 3000;
const LOCAL_API_URL = `http://127.0.0.1:${API_PORT}`;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
// Headers that change on every response, or follow from the body alone,
// including those API Gateway and the rate limiter add on a deployed API.
const VOLATILE_HEADERS = new Set([
  'connection',
  'content-length',
  'date',
  'etag',
  'keep-alive',
  'transfer-encoding',
  'x-amz-apigw-id',
  'x-amzn-remapped-content-length',
  'x-amzn-requestid',
  'x-amzn-trace-id',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-request-id'
]);
const MAX_DIFFS_PER_REQUEST = 20;
const REQUEST_TIMEOUT_MS = 60_000;
const REDIS_IMAGE = 'redis:7.4.5-alpine';
// Where docker is usually installed; it is not looked up through PATH.
// RECORD_DIFF_DOCKER (an absolute path) points at any other install.
const DOCKER_ENV = 'RECORD_DIFF_DOCKER';
const DOCKER_PATHS = [
  '/usr/local/bin/docker',
  '/opt/homebrew/bin/docker',
  '/usr/bin/docker',
  '/snap/bin/docker',
  '/Applications/Docker.app/Contents/Resources/bin/docker'
];
// The staging and team gate: the API reads it from x-6529-auth.
const ACCESS_CODE_ENV = 'RECORD_DIFF_ACCESS_CODE';
// Bearer tokens for a deployed API: RECORD_DIFF_BEARER_TOKEN for
// "auth": true, RECORD_DIFF_BEARER_TOKEN_<NAME> for "auth": "<name>".
const BEARER_TOKEN_ENV = 'RECORD_DIFF_BEARER_TOKEN';
const READ_METHODS = new Set(['GET']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// Writes never go here, whatever the flags say.
const PRODUCTION_HOSTS = new Set(['api.6529.io', '6529.io', 'www.6529.io']);
const IDENTITY_NAME = /^[a-z0-9_]+$/i;

const USAGE = `Usage: node record-diff.mjs <command> [options]

  compare --base <worktree> --head <worktree> --requests <set.json>
          [--env-file <path>]... [--auth-wallet <0x...>] [--out <dir>]
          [--start-timeout <seconds>] [--redis on|off]
      Builds each worktree's API bundle (6529 run build), runs it on port
      ${API_PORT}, records the request set, stops it, and diffs the two
      recordings. Both builds share a throwaway Redis container (docker,
      ${REDIS_IMAGE}) that is emptied before each build starts; --redis off
      runs them without Redis.
      The env file defaults to the base worktree's .env.local (several
      --env-file: later files win). DB_HOST and DB_HOST_READ must be local.

  record --requests <set.json> [--base-url <url>] [--out <file>]
         [--env-file <path>]... [--auth-wallet <0x...>] [--replay <base.json>]
         [--fresh] [--fresh-wait <seconds>] [--fresh-timeout <seconds>]
         [--skip-auth] [--allow-writes]
      Records the request set against an API that is already running.
      --replay and --fresh are for GET-only sets; --replay asks the exact
      paths of an earlier recording.
      --auth-wallet signs a token for a local --base-url only. Otherwise
      "auth": true sends ${BEARER_TOKEN_ENV} and "auth": "<name>" sends
      ${BEARER_TOKEN_ENV}_<NAME>, only to a local --base-url or over https;
      --skip-auth leaves authenticated requests out.
      A set with writes (POST, PUT, PATCH, DELETE, in "requests" or
      "cleanup") needs --allow-writes and goes only to a local API or a
      staging host, never production. Its "cleanup" requests run after the
      others, whatever happened to them; writes that may need undoing by
      hand are named on stderr, also on Ctrl-C.
      ${ACCESS_CODE_ENV}, when set, is sent as x-6529-auth (the staging
      access code), only to a local --base-url or over https.
      --fresh asks again, every --fresh-wait seconds (65), any request the
      request cache answered (X-Cache: HIT) until the API answers it itself;
      one still cached after --fresh-timeout seconds (1000) is not run.

  diff <base.json> <head.json> [--requests <set.json>]
       [--ignore <pointer>]... [--ignore-header <name>]...
      Diffs two recordings.

  init --prefix </api/...> [--spec <openapi.yaml>]
      Prints a starter request set with the spec's GET operations under a
      path prefix. Replace the {param} placeholders before using it.

Exit codes: 0 every request ran and matched, 1 differences, 2 a request
did not run (failed capture or request), or a usage or run error.
`;

class UsageError extends Error {}

// Options that take no value.
const FLAGS = new Set(['fresh', 'skip-auth', 'allow-writes']);

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (FLAGS.has(key)) {
      options[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`--${key} needs a value`);
    }
    i++;
    options[key] = key in options ? [options[key], value].flat() : value;
  }
  return { positional, options };
}

function single(options, key, fallback) {
  const value = options[key] ?? fallback;
  if (value === undefined) throw new UsageError(`--${key} is required`);
  if (Array.isArray(value)) throw new UsageError(`--${key} is given twice`);
  return value;
}

function seconds(options, key, fallback) {
  const value = Number(single(options, key, fallback));
  if (!Number.isFinite(value) || value <= 0) {
    throw new UsageError(`--${key} must be a positive number of seconds`);
  }
  return value;
}

/** Reads the --fresh settings before anything is recorded; null without --fresh. */
function freshOptions(options) {
  if (!options.fresh) {
    for (const key of ['fresh-wait', 'fresh-timeout']) {
      if (options[key] !== undefined) {
        throw new UsageError(`--${key} needs --fresh`);
      }
    }
    return null;
  }
  const waitSeconds = seconds(options, 'fresh-wait', '65');
  const timeoutSeconds = seconds(options, 'fresh-timeout', '1000');
  if (waitSeconds > timeoutSeconds) {
    throw new UsageError(
      '--fresh-wait must not be longer than --fresh-timeout'
    );
  }
  return { waitSeconds, timeoutSeconds };
}

function list(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------- request sets ----------

function validateCapture(file, index, key, spec) {
  const pointer = typeof spec === 'string' ? spec : spec?.pointer;
  if (
    typeof pointer !== 'string' ||
    !(pointer === '' || pointer.startsWith('/'))
  ) {
    throw new UsageError(
      `${file}: request ${index} capture "${key}" needs a JSON pointer or { pointer, match }`
    );
  }
  if (typeof spec === 'string') return null;
  try {
    if (typeof spec.match !== 'string') throw new Error('not a string');
    return new RegExp(spec.match);
  } catch {
    throw new UsageError(
      `${file}: request ${index} capture "${key}" needs match as a regular expression string`
    );
  }
}

function validateRequest(file, request, index, names) {
  // A path like //host/x would leave the local API, with the token.
  if (
    typeof request.path !== 'string' ||
    !request.path.startsWith('/') ||
    request.path.startsWith('//') ||
    request.path.includes('\\')
  ) {
    throw new UsageError(
      `${file}: request ${index} needs a path that starts with a single / and has no backslash`
    );
  }
  for (const [key, spec] of Object.entries(request.capture ?? {})) {
    validateCapture(file, index, key, spec);
  }
  const method = validateMethod(file, request, index);
  validateAuth(file, request, index);
  const headers = Object.keys(request.headers ?? {}).map((h) =>
    h.toLowerCase()
  );
  if (headers.includes('authorization')) {
    throw new UsageError(
      `${file}: request ${index} sets Authorization; use "auth": true`
    );
  }
  const name = request.name ?? request.path;
  if (names.has(name))
    throw new UsageError(`${file}: duplicate request name "${name}"`);
  names.add(name);
  return { ...request, name, method };
}

function validateMethod(file, request, index) {
  const method = String(request.method ?? 'GET').toUpperCase();
  if (!READ_METHODS.has(method) && !WRITE_METHODS.has(method)) {
    throw new UsageError(
      `${file}: request ${index} has method ${method}; use GET, POST, PUT, PATCH or DELETE`
    );
  }
  if (request.body !== undefined && READ_METHODS.has(method)) {
    throw new UsageError(`${file}: request ${index} is a GET with a body`);
  }
  return method;
}

function validateAuth(file, request, index) {
  const { auth } = request;
  if (auth === undefined || typeof auth === 'boolean') return;
  if (typeof auth !== 'string' || !IDENTITY_NAME.test(auth)) {
    throw new UsageError(
      `${file}: request ${index} "auth" must be true, false or an identity name of letters, digits and _`
    );
  }
}

function isWrite(request) {
  return WRITE_METHODS.has(request.method);
}

function loadRequestSet(file) {
  const set = readJson(file);
  if (!Array.isArray(set.requests) || set.requests.length === 0) {
    throw new UsageError(`${file}: "requests" must be a non-empty array`);
  }
  if (set.cleanup !== undefined && !Array.isArray(set.cleanup)) {
    throw new UsageError(`${file}: "cleanup" must be an array`);
  }
  const names = new Set();
  const requests = set.requests.map((request, index) =>
    validateRequest(file, request, index, names)
  );
  const cleanup = (set.cleanup ?? []).map((request, index) =>
    validateRequest(file, request, `cleanup ${index}`, names)
  );
  return {
    ignore: list(set.ignore),
    ignoreHeaders: list(set.ignoreHeaders).map((h) => h.toLowerCase()),
    requests,
    cleanup,
    hasWrites: [...requests, ...cleanup].some(isWrite)
  };
}

/** The requests in the order they run: the set's, then its cleanup. */
function allRequests(set) {
  return [...set.requests, ...(set.cleanup ?? [])];
}

/**
 * Fills a body: a string that is exactly "{var}" becomes the captured value,
 * with its JSON type kept. Other strings are sent as they are.
 */
function fillBody(value, vars) {
  if (typeof value === 'string') {
    const placeholder = /^\{([A-Za-z0-9_]+)\}$/.exec(value);
    if (!placeholder) return value;
    const captured = vars[placeholder[1]];
    if (captured === undefined || captured === null) {
      throw new Error(`no captured value for ${value}`);
    }
    return captured;
  }
  if (Array.isArray(value)) return value.map((item) => fillBody(item, vars));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fillBody(item, vars)])
    );
  }
  return value;
}

function fillPath(request, vars) {
  return request.path.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key) => {
    if (vars[key] === undefined || vars[key] === null) {
      throw new Error(`no captured value for {${key}}`);
    }
    return encodeURIComponent(String(vars[key]));
  });
}

/**
 * A capture is a JSON pointer, or { pointer, match } where match is a regular
 * expression whose first group (or whole match) is kept.
 */
function captureValue(body, spec) {
  const pointer = typeof spec === 'string' ? spec : spec.pointer;
  const value = getPointer(body, pointer);
  if (typeof spec === 'string' || value === undefined || value === null)
    return value;
  const match = new RegExp(spec.match).exec(String(value));
  return match ? (match[1] ?? match[0]) : undefined;
}

function getPointer(value, pointer) {
  return pointer
    .split('/')
    .slice(1)
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce(
      (current, key) => (current == null ? undefined : current[key]),
      value
    );
}

// ---------- auth ----------

function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** An access token shaped like issueAccessToken() signs (HS256, legacy client). */
function localAccessToken(wallet, secret) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
    throw new UsageError('--auth-wallet must be a wallet address');
  }
  if (!secret) {
    throw new UsageError(
      'authenticated requests need JWT_SECRET in the env file'
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const unsigned = [
    base64UrlJson({ alg: 'HS256', typ: 'JWT' }),
    base64UrlJson({
      id: randomUUID(),
      sub: wallet.toLowerCase(),
      ct: 'legacy',
      iat: now,
      exp: now + 3600
    })
  ].join('.');
  const signature = createHmac('sha256', secret)
    .update(unsigned)
    .digest('base64url');
  return `${unsigned}.${signature}`;
}

/**
 * The token a request is sent with: null for an unauthenticated one. A local
 * --auth-wallet token serves "auth": true; tokens.named holds the bearer
 * tokens from the environment.
 */
function tokenFor(request, tokens) {
  if (!request.auth) return null;
  const key = request.auth === true ? '' : request.auth.toUpperCase();
  const token = key ? tokens.named[key] : (tokens.wallet ?? tokens.named['']);
  if (!token) {
    throw new UsageError(
      key
        ? `request "${request.name}" needs ${BEARER_TOKEN_ENV}_${key}`
        : `request "${request.name}" needs --auth-wallet or ${BEARER_TOKEN_ENV}`
    );
  }
  return token;
}

/** Bearer tokens from the environment, by identity name ('' for true). */
function bearerTokensFromEnv(env) {
  const named = {};
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    if (key === BEARER_TOKEN_ENV) named[''] = value;
    else if (key.startsWith(`${BEARER_TOKEN_ENV}_`)) {
      named[key.slice(BEARER_TOKEN_ENV.length + 1).toUpperCase()] = value;
    }
  }
  return named;
}

// ---------- recording ----------

function parseBody(text, contentType) {
  if (text === '') return { body: null, bodyText: null };
  if (contentType.includes('json')) {
    try {
      return { body: JSON.parse(text), bodyText: null };
    } catch {
      // recorded as text below
    }
  }
  return { body: null, bodyText: text };
}

async function fetchOne(
  baseUrl,
  requestPath,
  extraHeaders,
  { token, accessCode, method = 'GET', body }
) {
  const headers = { accept: 'application/json', ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (accessCode) headers['x-6529-auth'] = accessCode;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const url = new URL(requestPath, baseUrl);
  if (url.origin !== new URL(baseUrl).origin) {
    throw new Error(`${requestPath} leaves ${baseUrl}`);
  }
  const started = Date.now();
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const text = await response.text();
  const responseHeaders = Object.fromEntries(response.headers.entries());
  return {
    status: response.status,
    headers: responseHeaders,
    ...parseBody(text, responseHeaders['content-type'] ?? ''),
    durationMs: Date.now() - started
  };
}

/**
 * Records every request of the set. With `replay` (a base recording), each
 * request goes to the exact path the base build was asked, so both builds
 * answer the same requests; otherwise `{var}` placeholders are filled from
 * values earlier responses captured.
 */
async function recordSet(
  set,
  { baseUrl, tokens, accessCode, replay, progress }
) {
  const replayPaths = new Map(
    (replay?.responses ?? []).map((r) => [r.name, r])
  );
  const requests = allRequests(set);
  // Every token is checked before the first request, so a missing one
  // can't stop a run halfway, before its cleanup.
  for (const request of requests) tokenFor(request, tokens);
  const vars = {};
  const responses = [];
  // Read on an interrupt, to name what the run already wrote.
  if (progress) progress.responses = responses;
  for (const request of requests) {
    const method = request.method ?? 'GET';
    let resolvedPath = request.path;
    let result;
    try {
      resolvedPath = replay
        ? replayPathFor(replayPaths, request)
        : fillPath(request, vars);
      // An interrupt while this is in flight reports it as unanswered.
      if (progress) {
        progress.pending = { name: request.name, method, path: resolvedPath };
      }
      result = await fetchOne(baseUrl, resolvedPath, request.headers ?? {}, {
        token: tokenFor(request, tokens),
        accessCode,
        method,
        body:
          request.body === undefined ? undefined : fillBody(request.body, vars)
      });
    } catch (error) {
      responses.push({
        name: request.name,
        method,
        path: resolvedPath,
        error: error.message
      });
      continue;
    } finally {
      if (progress) progress.pending = null;
    }
    responses.push({
      name: request.name,
      method,
      path: resolvedPath,
      auth: request.auth ?? false,
      ...result
    });
    for (const [key, spec] of Object.entries(request.capture ?? {})) {
      vars[key] = captureValue(result.body, spec) ?? vars[key];
    }
  }
  return {
    tool: 'record-diff',
    version: 1,
    baseUrl,
    recordedAt: new Date().toISOString(),
    responses
  };
}

function isCached(response) {
  return response.headers?.['x-cache'] === 'HIT';
}

/**
 * Asks again every request the request cache answered, until the API answers
 * it itself. Cache keys do not change with a deploy, so right after one the
 * cache can still hold what the old code returned.
 */
async function askCachedAgain(set, recording, options) {
  const { waitSeconds, timeoutSeconds } = options;
  const requests = new Map(allRequests(set).map((r) => [r.name, r]));
  const deadline = Date.now() + timeoutSeconds * 1000;
  // Only a GET is asked again: a write is never sent twice.
  const isCachedRead = (response) =>
    isCached(response) && !isWrite(requests.get(response.name));
  let cached = recording.responses.filter(isCachedRead);
  // The first pass always runs (the wait is never longer than the timeout);
  // later ones only while another wait still fits before the deadline.
  while (cached.length) {
    console.error(
      `${cached.length} response(s) came from the request cache; asking again in ${waitSeconds}s`
    );
    await sleep(waitSeconds * 1000);
    for (const old of cached) {
      const request = requests.get(old.name);
      const index = recording.responses.indexOf(old);
      try {
        recording.responses[index] = {
          name: old.name,
          method: old.method,
          path: old.path,
          auth: old.auth,
          ...(await fetchOne(options.baseUrl, old.path, request.headers ?? {}, {
            token: tokenFor(request, options.tokens),
            accessCode: options.accessCode
          }))
        };
      } catch (error) {
        recording.responses[index] = {
          name: old.name,
          method: old.method,
          path: old.path,
          error: error.message
        };
      }
    }
    cached = recording.responses.filter(isCachedRead);
    if (Date.now() + waitSeconds * 1000 > deadline) break;
  }
  for (const old of cached) {
    recording.responses[recording.responses.indexOf(old)] = {
      name: old.name,
      method: old.method,
      path: old.path,
      error: `still answered from the request cache after ${timeoutSeconds}s`
    };
  }
}

function replayPathFor(replayPaths, request) {
  const recorded = replayPaths.get(request.name);
  if (!recorded) throw new Error('not in the base recording');
  if (recorded.error) throw new Error(recorded.error);
  return recorded.path;
}

// ---------- diffing ----------

function pointerMatches(pattern, pointer) {
  const patternParts = pattern.split('/');
  const pointerParts = pointer.split('/');
  // A pattern also covers everything below it; * matches any key or index.
  return (
    patternParts.length <= pointerParts.length &&
    patternParts.every((part, i) => part === '*' || part === pointerParts[i])
  );
}

function escapePointer(key) {
  return String(key).replaceAll('~', '~0').replaceAll('/', '~1');
}

function preview(value) {
  if (value === undefined) return '(missing)';
  const text = JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function childKeys(base, head) {
  if (Array.isArray(base))
    return [...new Array(Math.max(base.length, head.length)).keys()];
  return [...new Set([...Object.keys(base), ...Object.keys(head)])].sort(
    (a, b) => a.localeCompare(b)
  );
}

function sameKeysInOtherOrder(base, head) {
  const baseKeys = Object.keys(base);
  const headKeys = Object.keys(head);
  if (baseKeys.join('\n') === headKeys.join('\n')) return false;
  const sorted = (keys) =>
    [...keys].sort((a, b) => a.localeCompare(b)).join('\n');
  return sorted(baseKeys) === sorted(headKeys);
}

function diffValues(base, head, pointer, ignore, out) {
  if (
    ignore.some((pattern) => pointerMatches(pattern, pointer)) ||
    base === head
  )
    return;
  const where = pointer || '/';
  if (
    !isObject(base) ||
    !isObject(head) ||
    Array.isArray(base) !== Array.isArray(head)
  ) {
    out.push(`body ${where}: ${preview(base)} -> ${preview(head)}`);
    return;
  }
  if (Array.isArray(base) && base.length !== head.length) {
    out.push(`body ${where}: array length ${base.length} -> ${head.length}`);
  }
  if (!Array.isArray(base) && sameKeysInOtherOrder(base, head)) {
    out.push(`body ${where}: same keys in another order`);
  }
  for (const key of childKeys(base, head)) {
    diffValues(
      base[key],
      head[key],
      `${pointer}/${escapePointer(key)}`,
      ignore,
      out
    );
  }
}

function diffHeaders(base, head, skip, out) {
  const names = [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter((name) => !skip.has(name))
    .sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    if (base[name] !== head[name]) {
      out.push(
        `header ${name}: ${preview(base[name])} -> ${preview(head[name])}`
      );
    }
  }
}

function diffResponse(base, head, ignore, skipHeaders) {
  const out = [];
  if (!head) return ['missing from the head recording'];
  if (base.error || head.error) return [];
  if (base.path !== head.path) out.push(`path ${base.path} -> ${head.path}`);
  if (base.status !== head.status)
    out.push(`status ${base.status} -> ${head.status}`);
  diffHeaders(base.headers, head.headers, skipHeaders, out);
  if (base.bodyText !== head.bodyText) {
    out.push(
      `body text: ${preview(base.bodyText)} -> ${preview(head.bodyText)}`
    );
  }
  diffValues(base.body, head.body, '', ignore, out);
  return out;
}

function diffRecordings(base, head, { ignore = [], ignoreHeaders = [] }) {
  const skipHeaders = new Set([...VOLATILE_HEADERS, ...ignoreHeaders]);
  const headByName = new Map(head.responses.map((r) => [r.name, r]));
  const baseNames = new Set(base.responses.map((r) => r.name));
  const results = base.responses.map((b) => {
    const h = headByName.get(b.name);
    const error = b.error ?? h?.error;
    return {
      name: b.name,
      path: b.path,
      // A request that did not run on either side proves nothing.
      notRun: error ? `${b.error ? 'base' : 'head'}: ${error}` : null,
      diffs: diffResponse(b, h, ignore, skipHeaders)
    };
  });
  for (const h of head.responses.filter((r) => !baseNames.has(r.name))) {
    results.push({
      name: h.name,
      path: h.path,
      notRun: null,
      diffs: ['missing from the base recording']
    });
  }
  return results;
}

function printDiff(results) {
  const notRun = results.filter((result) => result.notRun);
  for (const result of notRun) {
    console.log(`NOT RUN ${result.name} (${result.path}): ${result.notRun}`);
  }
  const differing = results.filter((result) => result.diffs.length);
  for (const result of differing) {
    console.log(`DIFF ${result.name} (${result.path})`);
    for (const line of result.diffs.slice(0, MAX_DIFFS_PER_REQUEST))
      console.log(`  ${line}`);
    if (result.diffs.length > MAX_DIFFS_PER_REQUEST) {
      console.log(
        `  ... and ${result.diffs.length - MAX_DIFFS_PER_REQUEST} more`
      );
    }
  }
  console.log(
    `${results.length} request(s), ${differing.length} with differences, ${notRun.length} not run`
  );
  if (differing.length) return 1;
  return notRun.length ? 2 : 0;
}

// ---------- API environment ----------

/**
 * The API's environment: local database only, the tool's own Redis (or none),
 * no rate limiting, no secrets download.
 */
function buildApiEnv(fileEnv, redis) {
  const env = {
    ...process.env,
    ...fileEnv,
    NODE_ENV: 'local',
    // REDIS_URL is the host; empty disables Redis.
    REDIS_URL: redis ? '127.0.0.1' : '',
    REDIS_PORT: redis ? String(redis.port) : '',
    REDIS_PASSWORD: '',
    REDIS_TLS: 'false',
    // A burst limit would make runs depend on timing.
    API_RATE_LIMIT_ENABLED: 'false',
    API_LOAD_SECRETS: 'false',
    ACTIVATE_API_PASSWORD: 'false',
    DB_IAM_HOST: '',
    DB_IAM_HOST_READ: ''
  };
  for (const key of ['DB_HOST', 'DB_HOST_READ']) {
    if (!LOCAL_HOSTS.has(env[key] ?? '')) {
      throw new UsageError(
        `${key} must point at a local database (${[...LOCAL_HOSTS].join(', ')}); refusing to start an API against "${env[key] ?? ''}"`
      );
    }
  }
  return env;
}

// ---------- Redis ----------

function dockerCommand() {
  const override = process.env[DOCKER_ENV];
  if (override) {
    if (!path.isAbsolute(override) || !fs.existsSync(override)) {
      throw new UsageError(
        `${DOCKER_ENV} must be the absolute path of an existing docker CLI`
      );
    }
    return override;
  }
  const found = DOCKER_PATHS.find((file) => fs.existsSync(file));
  if (!found) {
    throw new UsageError(
      `--redis on needs docker, which is not in ${DOCKER_PATHS.join(', ')}; set ${DOCKER_ENV} to its absolute path or pass --redis off`
    );
  }
  return found;
}

function docker(args) {
  const command = dockerCommand();
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) {
    throw new UsageError(
      `--redis on needs docker (${result.error.message}); pass --redis off to run without Redis`
    );
  }
  return {
    ok: result.status === 0,
    out: result.stdout.trim(),
    err: result.stderr.trim()
  };
}

/** Starts a Redis container on a free loopback port; nothing is saved to disk. */
function runRedis() {
  const run = docker([
    'run',
    '--rm',
    '--detach',
    '--publish',
    '127.0.0.1::6379',
    REDIS_IMAGE,
    'redis-server',
    '--save',
    '',
    '--appendonly',
    'no'
  ]);
  if (!run.ok) throw new Error(`could not start Redis: ${run.err}`);
  return { id: run.out, port: null };
}

/** Reads the container's port and waits until Redis answers. */
async function waitForRedis(redis) {
  const port = docker(['port', redis.id, '6379/tcp']);
  redis.port = Number(port.out.split('\n')[0].split(':').pop());
  for (let i = 0; i < 30; i++) {
    if (docker(['exec', redis.id, 'redis-cli', 'ping']).out === 'PONG') return;
    await sleep(500);
  }
  throw new Error('Redis did not answer');
}

function flushRedis(redis) {
  const flush = docker(['exec', redis.id, 'redis-cli', 'FLUSHALL']);
  if (flush.out !== 'OK') {
    throw new Error(`could not empty Redis: ${flush.err || flush.out}`);
  }
}

function stopRedis(redis) {
  // --rm removes the container once it stops; a second call finds nothing.
  docker(['rm', '--force', redis.id]);
}

// ---------- local API builds ----------

function portIsFree() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: API_PORT });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(true));
  });
}

async function waitUntilReady(child, logFile, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (hasExited(child)) {
      throw new Error(`the API stopped before it was ready; see ${logFile}`);
    }
    try {
      // Requests wait until the API has initialized; any answer but the
      // initialization failure means it is serving.
      const response = await fetch(new URL('/api/settings', LOCAL_API_URL), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      if (!(await response.text()).includes('Initialization failed')) return;
    } catch {
      // not listening yet
    }
    await sleep(1000);
  }
  throw new Error(
    `the API was not ready after ${timeoutSeconds}s; see ${logFile}`
  );
}

// A child killed by a signal has signalCode set and exitCode null.
function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // the group is already gone
  }
}

async function stopApi(child) {
  if (!hasExited(child)) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    killGroup(child, 'SIGTERM');
    const timedOut = await Promise.race([
      exited.then(() => false),
      sleep(15000).then(() => true)
    ]);
    if (timedOut) killGroup(child, 'SIGKILL');
  }
  for (let i = 0; i < 30 && !(await portIsFree()); i++) await sleep(500);
}

/** Builds the API bundle the way it ships (esbuild, `6529 run build`). */
function buildApi(label, root, apiDir, log) {
  console.log(`${label}: building the API in ${root}`);
  const build = spawnSync(path.join(root, 'bin', '6529'), ['run', 'build'], {
    cwd: apiDir,
    stdio: ['ignore', log, log]
  });
  if (build.status !== 0) {
    throw new Error(`${label}: the API build failed`);
  }
}

async function recordBuild(
  label,
  worktree,
  env,
  set,
  { outDir, token, replay, timeout, redis }
) {
  const root = path.resolve(worktree);
  const apiDir = path.join(root, 'src', 'api-serverless');
  for (const needed of [
    path.join(root, 'bin', '6529'),
    path.join(apiDir, 'node_modules')
  ]) {
    if (!fs.existsSync(needed)) {
      throw new UsageError(
        `${label}: ${needed} is missing (run 6529 ci in the worktree and in src/api-serverless)`
      );
    }
  }
  if (!(await portIsFree())) {
    throw new UsageError(
      `port ${API_PORT} is in use; stop the API running there first`
    );
  }
  const logFile = path.join(outDir, `${label}.log`);
  const log = fs.openSync(logFile, 'w');
  let child;
  // compareCommand turns Ctrl-C into an exit; the API must not outlive it.
  const killApi = () => child && killGroup(child, 'SIGKILL');
  process.once('exit', killApi);
  try {
    buildApi(label, root, apiDir, log);
    if (redis) flushRedis(redis);
    console.log(`${label}: starting the API (log: ${logFile})`);
    // The bundle reads openapi.yaml from its working directory, as in Lambda.
    child = spawn(process.execPath, ['--enable-source-maps', 'index.js'], {
      cwd: path.join(apiDir, 'dist'),
      env,
      detached: true,
      stdio: ['ignore', log, log]
    });
    await waitUntilReady(child, logFile, timeout);
    console.log(`${label}: recording ${set.requests.length} request(s)`);
    return await recordSet(set, {
      baseUrl: LOCAL_API_URL,
      tokens: { wallet: token, named: {} },
      replay
    });
  } finally {
    if (child) await stopApi(child);
    process.off('exit', killApi);
    fs.closeSync(log);
  }
}

// ---------- commands ----------

function isLocalUrl(url) {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname.replace(/^\[(.*)\]$/, '$1'));
  } catch {
    return false;
  }
}

/** The set without requests that need a token, warning about dropped cleanup. */
function withoutAuth(set) {
  const requests = set.requests.filter((r) => !r.auth);
  const cleanup = set.cleanup.filter((r) => !r.auth);
  const dropped = set.cleanup.filter((r) => r.auth).map((r) => r.name);
  const keepsWrites = [...requests, ...cleanup].some(isWrite);
  if (dropped.length && keepsWrites) {
    console.error(
      `warning: --skip-auth leaves out cleanup request(s) ${dropped.join(', ')}; undo by hand anything the remaining writes create`
    );
  }
  return { ...set, requests, cleanup, hasWrites: keepsWrites };
}

/** The lowercased host without trailing dots: `api.6529.io.` is `api.6529.io`. */
function hostOf(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function isStagingHost(host) {
  return host.split('.').includes('staging');
}

/**
 * A set with writes needs --allow-writes, goes only to a local API or a
 * staging host (never production), and resolves ids live: the ids an
 * earlier run created are not this run's.
 */
function checkWrites(set, baseUrl, options) {
  if (!set.hasWrites) return;
  if (!options['allow-writes']) {
    throw new UsageError(
      'the request set has writes (POST, PUT, PATCH or DELETE); pass --allow-writes to send them'
    );
  }
  const host = hostOf(baseUrl);
  if (PRODUCTION_HOSTS.has(host)) {
    throw new UsageError(`writes never go to production (${baseUrl})`);
  }
  if (!isLocalUrl(baseUrl) && !isStagingHost(host)) {
    throw new UsageError(
      `writes go only to a local API or a staging host (a "staging" label in its name); ${baseUrl} is neither`
    );
  }
  if (options.replay) {
    throw new UsageError(
      '--replay is for GET-only sets; a set with writes fills its placeholders from this run'
    );
  }
  if (options.fresh) {
    // It would ask reads again after the cleanup removed what they read.
    throw new UsageError(
      '--fresh is for GET-only sets; record the reads to re-ask in a set of their own'
    );
  }
}

const isSuccess = (response) =>
  !response.error && response.status >= 200 && response.status < 300;

/** Why a run's successful writes may still be there, or null when cleaned up. */
function leftoverReason(set, interrupted, cleanupDone) {
  if (interrupted) return 'interrupted before the cleanup finished';
  if (!set.cleanup.length) return 'the set has no cleanup';
  if (!cleanupDone) return 'the cleanup did not finish';
  return null;
}

/**
 * Names the writes a run left behind when its cleanup didn't finish, or when
 * a write got no answer and may still have been applied, so they can be
 * undone by hand.
 */
function warnAboutLeftovers(set, responses, interrupted) {
  const cleanupNames = new Set(set.cleanup.map((r) => r.name));
  const writes = responses.filter(
    (r) => WRITE_METHODS.has(r.method) && !cleanupNames.has(r.name)
  );
  const cleanups = responses.filter((r) => cleanupNames.has(r.name));
  const cleanupDone =
    !interrupted &&
    cleanups.length === set.cleanup.length &&
    cleanups.every(isSuccess);
  const applied = writes.filter(isSuccess);
  const unanswered = writes.filter((r) => r.error);
  const describe = (r) =>
    `  ${r.method} ${r.path} (${r.name}): ${r.error ?? r.status}`;
  const reason = leftoverReason(set, interrupted, cleanupDone);
  if (reason && applied.length) {
    console.error(
      `warning: ${reason}; these writes succeeded and may need undoing:\n${applied.map(describe).join('\n')}`
    );
  }
  if (unanswered.length) {
    console.error(
      `warning: these writes got no answer and may still have been applied:\n${unanswered.map(describe).join('\n')}`
    );
  }
}

/** Until stopped, Ctrl-C or SIGTERM names what was written and saves a partial recording. */
function onInterrupt(set, progress, out) {
  const handler = (signal) => {
    if (progress.pending) {
      progress.responses.push({
        ...progress.pending,
        error: 'interrupted before an answer'
      });
    }
    warnAboutLeftovers(set, progress.responses, true);
    if (out) {
      fs.writeFileSync(
        out,
        JSON.stringify(
          {
            tool: 'record-diff',
            version: 1,
            interrupted: signal,
            responses: progress.responses
          },
          null,
          2
        )
      );
    }
    process.exit(130);
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return () => {
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
  };
}

function isHttpsUrl(url) {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Reads env files in order; a later file wins. */
function loadEnvFiles(files) {
  const dotenv = require('dotenv');
  return Object.assign(
    {},
    ...files.map((file) => {
      if (!fs.existsSync(file)) {
        throw new UsageError(
          `${file} not found; pass --env-file with the local API settings`
        );
      }
      return dotenv.parse(fs.readFileSync(file));
    })
  );
}

/** compare signs only --auth-wallet tokens, so it checks before building. */
function checkCompareAuth(set, options) {
  for (const request of set.requests) {
    if (typeof request.auth === 'string') {
      throw new UsageError(
        `request "${request.name}" uses identity "${request.auth}"; compare signs only --auth-wallet tokens, so use "auth": true`
      );
    }
    if (request.auth && !options['auth-wallet']) {
      throw new UsageError(`request "${request.name}" needs --auth-wallet`);
    }
  }
}

async function compareCommand(options) {
  const set = loadRequestSet(single(options, 'requests'));
  if (set.hasWrites) {
    // Both builds share one local database: base's writes would change
    // what head reads, and they would stay in the database.
    throw new UsageError(
      'compare replays GETs only; record a set with writes against a deployed test API'
    );
  }
  checkCompareAuth(set, options);
  const baseDir = single(options, 'base');
  const headDir = single(options, 'head');
  const envFiles = options['env-file']
    ? list(options['env-file'])
    : [path.join(baseDir, '.env.local')];
  const useRedis = single(options, 'redis', 'on');
  if (!['on', 'off'].includes(useRedis)) {
    throw new UsageError('--redis must be on or off');
  }
  const fileEnv = loadEnvFiles(envFiles);
  // Checks the database settings before starting anything; the token is
  // signed with the same merged environment the API gets.
  const apiEnv = buildApiEnv(fileEnv, null);
  const timeout = seconds(options, 'start-timeout', '300');
  const wallet = options['auth-wallet'];
  const token = wallet
    ? localAccessToken(single(options, 'auth-wallet'), apiEnv.JWT_SECRET)
    : null;
  const outDir =
    options.out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'record-diff-'));
  fs.mkdirSync(outDir, { recursive: true });
  // Ctrl-C becomes an exit, so the exit hooks remove the Redis container and
  // stop a running API at any point of the run.
  const interrupt = () => process.exit(130);
  let redis = null;
  const removeRedis = () => redis && stopRedis(redis);
  process.once('exit', removeRedis);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    if (useRedis === 'on') {
      redis = runRedis();
      await waitForRedis(redis);
    }
    return await compareBuilds(set, baseDir, headDir, {
      env: buildApiEnv(fileEnv, redis),
      outDir,
      token,
      timeout,
      redis
    });
  } finally {
    removeRedis();
    process.off('exit', removeRedis);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

async function compareBuilds(set, baseDir, headDir, options) {
  const { env, outDir } = options;
  const base = await recordBuild('base', baseDir, env, set, options);
  fs.writeFileSync(
    path.join(outDir, 'base.json'),
    JSON.stringify(base, null, 2)
  );
  const head = await recordBuild('head', headDir, env, set, {
    ...options,
    replay: base
  });
  fs.writeFileSync(
    path.join(outDir, 'head.json'),
    JSON.stringify(head, null, 2)
  );
  console.log(`recordings and API logs in ${outDir}`);
  return printDiff(diffRecordings(base, head, set));
}

async function recordCommand(options) {
  const fullSet = loadRequestSet(single(options, 'requests'));
  const set = options['skip-auth'] ? withoutAuth(fullSet) : fullSet;
  const baseUrl = single(options, 'base-url', LOCAL_API_URL);
  checkWrites(set, baseUrl, options);
  const wallet = options['auth-wallet'];
  if (wallet && !isLocalUrl(baseUrl)) {
    throw new UsageError(
      `--auth-wallet only signs for a local API; ${baseUrl} is not one`
    );
  }
  const named = bearerTokensFromEnv(process.env);
  if (
    Object.keys(named).length &&
    !isLocalUrl(baseUrl) &&
    !isHttpsUrl(baseUrl)
  ) {
    throw new UsageError(
      `${BEARER_TOKEN_ENV} only goes to a local API or over https; ${baseUrl} is neither`
    );
  }
  const tokens = {
    wallet: wallet
      ? localAccessToken(
          single(options, 'auth-wallet'),
          loadEnvFiles(list(options['env-file'])).JWT_SECRET
        )
      : null,
    named
  };
  const accessCode = process.env[ACCESS_CODE_ENV] || null;
  if (accessCode && !isLocalUrl(baseUrl) && !isHttpsUrl(baseUrl)) {
    throw new UsageError(
      `${ACCESS_CODE_ENV} only goes to a local API or over https; ${baseUrl} is neither`
    );
  }
  const fresh = freshOptions(options);
  const replay = options.replay ? readJson(single(options, 'replay')) : null;
  const ask = { baseUrl, tokens, accessCode };
  const progress = { responses: [] };
  const out = options.out ? single(options, 'out') : null;
  const stopWatching = set.hasWrites
    ? onInterrupt(set, progress, out)
    : () => {};
  let recording;
  try {
    recording = await recordSet(set, { ...ask, replay, progress });
  } finally {
    stopWatching();
  }
  if (set.hasWrites) warnAboutLeftovers(set, recording.responses, false);
  if (fresh) {
    await askCachedAgain(set, recording, { ...ask, ...fresh });
  } else {
    const cached = recording.responses.filter(isCached).length;
    if (cached) {
      console.warn(
        `warning: ${cached} response(s) came from the request cache; pass --fresh to ask them again until the API answers itself.`
      );
    }
  }
  const json = JSON.stringify(recording, null, 2);
  if (out) fs.writeFileSync(out, json);
  else console.log(json);
  const notRun = recording.responses.filter((r) => r.error);
  for (const r of notRun) {
    console.error(`NOT RUN ${r.name} (${r.path}): ${r.error}`);
  }
  return notRun.length ? 2 : 0;
}

function diffCommand(positional, options) {
  if (positional.length !== 2)
    throw new UsageError('diff needs two recordings');
  const set = options.requests
    ? loadRequestSet(single(options, 'requests'))
    : { ignore: [], ignoreHeaders: [] };
  const results = diffRecordings(
    readJson(positional[0]),
    readJson(positional[1]),
    {
      ignore: [...set.ignore, ...list(options.ignore)],
      ignoreHeaders: [
        ...set.ignoreHeaders,
        ...list(options['ignore-header']).map((h) => h.toLowerCase())
      ]
    }
  );
  return printDiff(results);
}

function initCommand(options) {
  const prefix = single(options, 'prefix');
  const specFile = single(
    options,
    'spec',
    path.join(path.dirname(SCRIPT_PATH), '..', 'openapi.yaml')
  );
  const yaml = require('js-yaml');
  const spec = yaml.load(fs.readFileSync(specFile, 'utf8'));
  const requests = Object.entries(spec.paths ?? {})
    .filter(([, item]) => item.get)
    .map(([specPath, item]) => ({
      name: item.get.operationId ?? specPath,
      path: `${item.servers?.[0]?.url === '/' ? '' : '/api'}${specPath}`
    }))
    .filter((request) => request.path.startsWith(prefix))
    .sort((a, b) => a.path.localeCompare(b.path));
  console.log(
    JSON.stringify(
      { description: `GET operations under ${prefix}`, ignore: [], requests },
      null,
      2
    )
  );
  return 0;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { positional, options } = parseArgs(rest);
  switch (command) {
    case 'compare':
      return compareCommand(options);
    case 'record':
      return recordCommand(options);
    case 'diff':
      return diffCommand(positional, options);
    case 'init':
      return initCommand(options);
    case undefined:
    case 'help':
      console.log(USAGE);
      return 0;
    default:
      console.error(USAGE);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error instanceof UsageError ? error.message : error);
    process.exitCode = 2;
  }
);
