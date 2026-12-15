/**
 * What a generated route runs before its handler, beyond the contract check,
 * auth and the ttl cache: fixed response headers (`x-6529-router.headers`),
 * route middleware (`x-6529-router.middleware`) and a custom cache middleware
 * (`x-6529-router.cache.middleware`).
 *
 * Each header and middleware runs at a stage: `beforeAuth` (right after the
 * contract check, so it also covers auth's 401) or `afterAuth` (after auth
 * and before the cache, so a cache hit has passed it too). Within a stage,
 * headers come first, then middleware in the order listed. A custom cache
 * takes the ttl cache's place.
 *
 * The served spec is public and carries these blocks, so `args` are JSON
 * constants written into the route file as literals: nothing secret and
 * nothing that depends on the environment.
 */

export const ROUTE_MIDDLEWARE_STAGES = ['beforeAuth', 'afterAuth'] as const;

export type RouteMiddlewareStage = (typeof ROUTE_MIDDLEWARE_STAGES)[number];

export type RouteMiddlewareConfig = {
  import: string;
  name: string;
  /** Present: `name(...args)` is the middleware. Absent: `name` itself is. */
  args?: unknown[];
};

export type RouteHeadersConfig = Partial<
  Record<RouteMiddlewareStage, Record<string, string>>
>;

export type RouteMiddlewareStagesConfig = Partial<
  Record<RouteMiddlewareStage, RouteMiddlewareConfig[]>
>;

/** The keys of `x-6529-router` this module reads. */
export type RouteMiddlewareSource = {
  headers?: RouteHeadersConfig;
  middleware?: RouteMiddlewareStagesConfig;
  cache?: unknown;
};

/** Rendered middleware expressions, in the order the route runs them. */
export type RouteMiddleware = Record<RouteMiddlewareStage, string[]> & {
  /** Replaces the ttl cache (`cacheRequest(...)`) when present. */
  cache?: string;
  /** Named imports the rendered expressions need. */
  imports: { importPath: string; name: string }[];
};

const MIDDLEWARE_KEYS = new Set(['import', 'name', 'args']);
const TTL_CACHE_KEYS = ['ttlSeconds', 'authDependent', 'methods'];
// An RFC 9110 field name (token).
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Printable ASCII, no leading or trailing space.
const HEADER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const IMPORT_PATH = /^[^\s'"\\`]+$/;
// Importing a routes module would register its routes as a side effect.
const ROUTES_MODULE = /\.routes(?:\.ts)?$/;

/**
 * Headers a constant cannot stand for: the body, Express, compression, CORS,
 * the request cache or the request itself set them per response.
 */
const REFUSED_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'content-type',
  'etag',
  'set-cookie',
  'transfer-encoding',
  'vary',
  'x-cache',
  'x-request-id'
]);
const REFUSED_HEADER_PREFIX = 'access-control-';

/**
 * The type every rendered header and middleware is cast to, like the auth and
 * cache middleware: an imported middleware typed for a plain `Request` would
 * otherwise clash with the route's typed request.
 */
const MIDDLEWARE_TYPE = 'RouteMiddleware';

/** Identifiers the generated routes file declares or imports itself. */
const RESERVED_NAMES = new Set([
  MIDDLEWARE_TYPE,
  'ApiResponse',
  'RequestHandler',
  'Response',
  'Time',
  'asyncRouter',
  'cacheRequest',
  'maybeAuthenticatedUser',
  'needsAuthenticatedUser',
  'openApiOperation',
  'router',
  'runOpenApiOperation',
  'runOpenApiRawOperation'
]);

function fail(operationId: string, message: string): never {
  throw new Error(`Cannot generate route for ${operationId}: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function quote(value: string): string {
  // JSON escapes control characters, backslashes and double quotes; the
  // literal is single-quoted like the rest of the generated file.
  const escaped = JSON.stringify(value)
    .slice(1, -1)
    .replace(/\\"|'/g, (match) => (match === "'" ? String.raw`\'` : '"'));
  return `'${escaped}'`;
}

/** A JSON constant as a TypeScript literal; throws on anything else. */
function renderLiteral(value: unknown, path: string): string {
  if (value === null || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'string') {
    return quote(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path} must be a finite number`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item, index) => renderLiteral(item, `${path}[${index}]`))
      .join(', ')}]`;
  }
  if (isPlainObject(value)) {
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      // An object literal would read it as the prototype, not a key.
      throw new TypeError(`${path} must not have a __proto__ key`);
    }
    const entries = Object.entries(value).map(
      ([key, item]) =>
        `${IDENTIFIER.test(key) ? key : quote(key)}: ${renderLiteral(
          item,
          `${path}.${key}`
        )}`
    );
    return entries.length ? `{ ${entries.join(', ')} }` : '{}';
  }
  throw new TypeError(
    `${path} must be a JSON constant (string, number, boolean, null, array or object)`
  );
}

function readMiddleware(
  entry: unknown,
  where: string,
  operationId: string
): { expression: string; importPath: string; name: string } {
  if (!isPlainObject(entry)) {
    fail(operationId, `${where} must be an object with import, name and args`);
  }
  const unknownKeys = Object.keys(entry).filter(
    (key) => !MIDDLEWARE_KEYS.has(key)
  );
  if (unknownKeys.length) {
    fail(
      operationId,
      `${where} has unsupported keys ${unknownKeys.join(', ')}`
    );
  }
  const { import: importPath, name, args } = entry;
  if (typeof importPath !== 'string' || !IMPORT_PATH.test(importPath)) {
    fail(
      operationId,
      `${where}.import must be a module path with no spaces or quotes`
    );
  }
  if (ROUTES_MODULE.test(importPath)) {
    fail(
      operationId,
      `${where}.import ${importPath} is a routes module; export the middleware from another module`
    );
  }
  if (typeof name !== 'string' || !IDENTIFIER.test(name)) {
    fail(operationId, `${where}.name must be an identifier`);
  }
  if (RESERVED_NAMES.has(name)) {
    fail(
      operationId,
      `${where}.name ${name} is already a name in the generated routes file`
    );
  }
  if (args === undefined) {
    return { expression: `${name} as ${MIDDLEWARE_TYPE}`, importPath, name };
  }
  if (!Array.isArray(args)) {
    fail(operationId, `${where}.args must be an array`);
  }
  let rendered: string;
  try {
    rendered = args
      .map((arg, index) => renderLiteral(arg, `${where}.args[${index}]`))
      .join(', ');
  } catch (error) {
    fail(operationId, (error as Error).message);
  }
  return {
    expression: `${name}(${rendered}) as ${MIDDLEWARE_TYPE}`,
    importPath,
    name
  };
}

function readStages(
  value: unknown,
  key: string,
  operationId: string
): Partial<Record<RouteMiddlewareStage, unknown>> {
  if (!isPlainObject(value)) {
    fail(operationId, `${key} must be an object keyed by beforeAuth/afterAuth`);
  }
  const unknownStages = Object.keys(value).filter(
    (stage) => !(ROUTE_MIDDLEWARE_STAGES as readonly string[]).includes(stage)
  );
  if (unknownStages.length || !Object.keys(value).length) {
    fail(
      operationId,
      `${key} must have beforeAuth and/or afterAuth, not ${
        unknownStages.length ? unknownStages.join(', ') : 'nothing'
      }`
    );
  }
  return value;
}

function headerRefusal(name: string): string | null {
  const lower = name.toLowerCase();
  if (REFUSED_HEADERS.has(lower) || lower.startsWith(REFUSED_HEADER_PREFIX)) {
    return `header ${name} is set per response and cannot be a fixed header`;
  }
  return null;
}

function renderHeaders(
  headers: unknown,
  where: string,
  seen: Set<string>,
  operationId: string
): string {
  if (!isPlainObject(headers) || !Object.keys(headers).length) {
    fail(
      operationId,
      `${where} must be a non-empty map of header names to values`
    );
  }
  const lines = Object.entries(headers).map(([name, value]) => {
    if (!HEADER_NAME.test(name)) {
      fail(
        operationId,
        `${where} has an invalid header name ${JSON.stringify(name)}`
      );
    }
    const refusal = headerRefusal(name);
    if (refusal) {
      fail(operationId, refusal);
    }
    if (seen.has(name.toLowerCase())) {
      fail(operationId, `header ${name} is listed more than once`);
    }
    seen.add(name.toLowerCase());
    if (typeof value !== 'string' || !HEADER_VALUE.test(value)) {
      fail(
        operationId,
        `${where}.${name} must be a constant string of printable ASCII with no leading or trailing space`
      );
    }
    return `    res.setHeader(${quote(name)}, ${quote(value)});`;
  });
  return `((_req, res, next) => {\n${lines.join(
    '\n'
  )}\n    next();\n  }) as ${MIDDLEWARE_TYPE}`;
}

function readCustomCache(
  cache: unknown,
  operationId: string
): Record<string, unknown> | undefined {
  if (!isPlainObject(cache) || cache.middleware === undefined) {
    return undefined;
  }
  const ttlKeys = TTL_CACHE_KEYS.filter((key) => cache[key] !== undefined);
  if (ttlKeys.length || cache.enabled === false) {
    fail(
      operationId,
      `cache.middleware replaces the ttl cache, so it cannot be combined with ${
        ttlKeys.length
          ? `cache.${ttlKeys.join(', cache.')}`
          : 'cache.enabled: false'
      }`
    );
  }
  return cache;
}

/**
 * The type the rendered expressions are cast to, declared once after the
 * routes file's imports; empty when no route has headers or middleware, so
 * the file is generated exactly as before.
 */
export function renderRouteMiddlewareType(
  routeMiddleware: RouteMiddleware[]
): string {
  const used = routeMiddleware.some(
    (route) => route.beforeAuth.length || route.afterAuth.length || route.cache
  );
  return used
    ? [
        "import type { RequestHandler } from 'express';",
        `type ${MIDDLEWARE_TYPE} = RequestHandler<any, any, any, any, any>;`
      ].join('\n')
    : '';
}

/** True when `cache` names a custom cache middleware instead of the ttl cache. */
export function hasCustomCache(cache: unknown): boolean {
  return isPlainObject(cache) && cache.middleware !== undefined;
}

/**
 * Validates and renders an operation's headers, middleware and custom cache.
 * An operation with none of them gets empty stages, so its route is
 * generated exactly as before.
 */
export function getRouteMiddleware(
  config: RouteMiddlewareSource,
  operationId: string
): RouteMiddleware {
  const result: RouteMiddleware = {
    beforeAuth: [],
    afterAuth: [],
    imports: []
  };
  const seenHeaders = new Set<string>();
  const headerStages =
    config.headers === undefined
      ? {}
      : readStages(config.headers, 'headers', operationId);
  const middlewareStages =
    config.middleware === undefined
      ? {}
      : readStages(config.middleware, 'middleware', operationId);

  for (const stage of ROUTE_MIDDLEWARE_STAGES) {
    if (headerStages[stage] !== undefined) {
      result[stage].push(
        renderHeaders(
          headerStages[stage],
          `headers.${stage}`,
          seenHeaders,
          operationId
        )
      );
    }
    const entries = middlewareStages[stage];
    if (entries === undefined) {
      continue;
    }
    if (!Array.isArray(entries) || !entries.length) {
      fail(operationId, `middleware.${stage} must be a non-empty list`);
    }
    entries.forEach((entry, index) => {
      const middleware = readMiddleware(
        entry,
        `middleware.${stage}[${index}]`,
        operationId
      );
      result[stage].push(middleware.expression);
      result.imports.push(middleware);
    });
  }

  const customCache = readCustomCache(config.cache, operationId);
  if (customCache) {
    const middleware = readMiddleware(
      customCache.middleware,
      'cache.middleware',
      operationId
    );
    result.cache = middleware.expression;
    result.imports.push(middleware);
  }
  return result;
}
