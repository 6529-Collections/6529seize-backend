import type { APIGatewayProxyResult, Context, Handler } from 'aws-lambda';
import { ethers } from 'ethers';
import { DEVICE_GRANT_KEY_TYPE } from '@/api/device-signing/device-grant-message';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';
import { describeWithSeed } from '@/tests/_setup/seed';

/**
 * The ten `/api/auth` routes through the Lambda handler and the whole API:
 * the app's middleware (request log, CORS, body parser, helmet), the routers
 * in their registration order, the error middleware and the Lambda
 * Set-Cookie normalisation, on the test database. Only Redis is replaced, by
 * an in-memory map.
 *
 * It pins what a client sees: status, body (exact error bodies, the key
 * order and value kinds of success bodies), the set of response headers, the
 * CORS headers, the session cookies' names and attributes, and the legacy
 * sign-in metric each legacy route records. It exercises no internal
 * function, so it holds whichever router registers a route.
 *
 * Request and response validation run in `log` mode on every response, as
 * in production, and a response that does not match openapi.yaml fails the
 * test (`failOnResponseMismatches`). The guard counts what the reporter is
 * handed, so this suite's own stdout capture does not hide it.
 */

// Under ts-jest, `import * as passport` drops the instance's methods.
jest.mock('passport', () => {
  const actual = jest.requireActual<typeof import('passport')>('passport');
  Object.defineProperty(actual, '__esModule', { value: true });
  return actual;
});
// Wires the app without connecting to the configured database or Redis.
jest.mock('@/api/app-initialization', () => ({
  ...jest.requireActual('@/api/app-initialization'),
  createRetryableInitializer: ({ wire }: { wire: () => void }) => {
    let wiring: Promise<void> | null = null;
    return () => (wiring ??= Promise.resolve().then(wire));
  }
}));
// The API docs read these relative to the API package directory.
jest.mock('@/api/openapi-spec-loader', () => {
  const document = { openapi: '3.0.3', info: { title: 'test' }, paths: {} };
  return {
    parseOpenApiDocument: () => document,
    loadOpenApiSpec: () => ({ raw: '', document })
  };
});
jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs');
  return {
    ...actual,
    readFileSync: (file: unknown, ...rest: unknown[]) =>
      file === 'openapi.yaml'
        ? 'openapi: 3.0.3\n'
        : actual.readFileSync(file, ...rest)
  };
});

// The validator files are build output that the CI test job does not
// generate; build each operation's validators from openapi.yaml instead.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

const guard = failOnResponseMismatches();

type RedisSetOptions = { readonly NX?: boolean };

/** The Redis commands the auth routes use, kept in memory. */
class InMemoryRedis {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(
    key: string,
    value: string,
    options?: RedisSetOptions
  ): Promise<string | null> {
    if (options?.NX && this.values.has(key)) {
      return null;
    }
    this.values.set(key, value);
    return 'OK';
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.values.get(key) ?? 0) + 1;
    this.values.set(key, String(next));
    return next;
  }

  async del(key: string): Promise<number> {
    return this.values.delete(key) ? 1 : 0;
  }

  multi() {
    const steps: Array<() => Promise<unknown>> = [];
    const chain = {
      set: (key: string, value: string, options?: RedisSetOptions) => {
        steps.push(() => this.set(key, value, options));
        return chain;
      },
      incr: (key: string) => {
        steps.push(() => this.incr(key));
        return chain;
      },
      exec: async () => {
        const results: unknown[] = [];
        for (const step of steps) {
          results.push(await step());
        }
        return results;
      }
    };
    return chain;
  }

  clear(): void {
    this.values.clear();
  }
}

const redis = new InMemoryRedis();
jest.mock('@/redis', () => ({
  ...jest.requireActual('@/redis'),
  getRedisClient: () => redis
}));

const API_HOST = 'api.6529.io';
const WEB_ORIGIN = 'https://6529.io';
const OTHER_ORIGIN = 'https://elsewhere.example';
const DESKTOP_ORIGIN = 'http://localhost:5173';
/** A configured web origin on another site than the API's. */
const OTHER_SITE_ORIGIN = 'https://other-site.example';
/** The Origins the credentialed routes grant CORS to in this test. */
const CREDENTIALED_ORIGINS = new Set([WEB_ORIGIN, OTHER_SITE_ORIGIN]);
const JWT_SECRET = 'auth-full-stack-test-jwt-secret';
const SESSION_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

const HELMET_HEADERS = [
  'content-security-policy',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'origin-agent-cluster',
  'referrer-policy',
  'strict-transport-security',
  'x-content-type-options',
  'x-dns-prefetch-control',
  'x-download-options',
  'x-frame-options',
  'x-permitted-cross-domain-policies',
  'x-xss-protection'
];
const JSON_BODY_HEADERS = ['content-length', 'content-type', 'etag'];
const PUBLIC_CORS_HEADERS = [
  'access-control-allow-origin',
  'access-control-expose-headers'
];
const CREDENTIALED_CORS_HEADERS = [
  'access-control-allow-credentials',
  ...PUBLIC_CORS_HEADERS
];
const PUBLIC_EXPOSED_HEADERS = 'X-Request-Id,X-6529-Identity-Source';
/** The routes with credentialed CORS (WEB_AUTH_CREDENTIAL_ROUTE_PATHS). */
const CREDENTIALED_PATHS = new Set([
  '/api/auth/session-login',
  '/api/auth/session-refresh',
  '/api/auth/session-logout',
  '/api/auth/connection-share',
  '/api/auth/connection-share/legacy-desktop',
  '/api/auth/connection-share/redeem'
]);
const CREDENTIALED_EXPOSED_HEADERS =
  'Retry-After,X-RateLimit-Reset,X-Request-Id,X-6529-Identity-Source';

function headerSet(...groups: string[][]): string[] {
  return Array.from(new Set(groups.flat())).sort((a, b) => a.localeCompare(b));
}

/** A JSON answer on a route with the public (`*`) CORS policy. */
const PUBLIC_JSON = headerSet(
  ['vary', 'x-request-id'],
  PUBLIC_CORS_HEADERS,
  HELMET_HEADERS,
  JSON_BODY_HEADERS
);
/** A JSON answer on a credentialed route, to an allowed Origin. */
const CREDENTIALED_JSON = headerSet(
  ['vary', 'x-request-id'],
  CREDENTIALED_CORS_HEADERS,
  HELMET_HEADERS,
  JSON_BODY_HEADERS
);
/** A JSON answer on a credentialed route, to no Origin or another one. */
const UNCREDENTIALED_JSON = headerSet(
  ['vary', 'x-request-id'],
  HELMET_HEADERS,
  JSON_BODY_HEADERS
);

const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const HEX_128 = /^[0-9a-f]{128}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface Reply {
  readonly path: string;
  readonly origin: string | undefined;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly cookies: readonly string[];
  readonly body: string;
  /** The legacy sign-in metric lines the request wrote. */
  readonly legacyMetrics: readonly LegacyMetric[];
}

interface LegacyMetric {
  readonly Route: string;
  readonly Format: string;
  readonly Client: string;
  readonly Outcome: string;
  readonly Refusal: string;
}

interface Call {
  readonly query?: Record<string, string>;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  /** The caller's address as API Gateway reports it. */
  readonly sourceIp?: string;
}

interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  readonly attributes: readonly string[];
}

function parseSetCookie(value: string): ParsedCookie {
  const [pair, ...attributes] = value.split('; ');
  const separator = pair.indexOf('=');
  return {
    name: pair.slice(0, separator),
    value: pair.slice(separator + 1),
    attributes
  };
}

function cookieHeaderOf(reply: Reply): string {
  return reply.cookies.map((cookie) => cookie.split(';')[0]).join('; ');
}

function jwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8')
  );
}

function maxAgeOf(cookie: ParsedCookie): number {
  const attribute = cookie.attributes.find((it) => it.startsWith('Max-Age='));
  return Number(attribute?.slice('Max-Age='.length));
}

describeWithSeed('the auth routes through the full API stack', [], () => {
  let handler: Handler;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    process.env.JWT_EXPIRY_SECONDS = '3600';
    process.env.AUTH_SESSION_HASH_SECRET = 'auth-full-stack-test-session-hash';
    process.env.WEB_APP_ADDITIONAL_ORIGINS = OTHER_SITE_ORIGIN;
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
    // Outside local mode wireApp calls app.listen; the test never serves.
    process.env.NODE_ENV = 'auth-full-stack-test';
    const express = require('express');
    jest
      .spyOn(express.application, 'listen')
      .mockImplementation(() => undefined);
    // The strategies initializeApp would register.
    const passport = require('passport');
    const {
      createAccessTokenStrategy
    } = require('@/api/auth/access-token-strategy');
    const { Strategy: AnonymousStrategy } = require('passport-anonymous');
    passport.use(createAccessTokenStrategy(JWT_SECRET));
    passport.use(new AnonymousStrategy());
    await require('@/api/app').ensureInitialized();
    handler = require('@/api/handler').handler;
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  beforeEach(() => {
    redis.clear();
    delete process.env.AUTH_LEGACY_TEXT_LOGIN_DISABLED;
    delete process.env.AUTH_LEGACY_REFRESH_DISABLED;
    delete process.env.AUTH_CONNECTION_SHARING_DISABLED;
  });

  async function call(
    method: string,
    path: string,
    { query, body, headers = {}, sourceIp = '203.0.113.7' }: Call = {}
  ): Promise<Reply> {
    const requestHeaders: Record<string, string> = {
      host: API_HOST,
      'user-agent': 'auth-full-stack-test',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers
    };
    const written: string[] = [];
    const stdout = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      const response = (await handler(
        {
          httpMethod: method,
          path,
          headers: requestHeaders,
          multiValueHeaders: Object.fromEntries(
            Object.entries(requestHeaders).map(([name, value]) => [
              name,
              [value]
            ])
          ),
          queryStringParameters: query ?? null,
          multiValueQueryStringParameters: query
            ? Object.fromEntries(
                Object.entries(query).map(([name, value]) => [name, [value]])
              )
            : null,
          body: body === undefined ? null : JSON.stringify(body),
          isBase64Encoded: false,
          requestContext: {
            requestId: 'gateway-request',
            identity: { sourceIp }
          }
        },
        { awsRequestId: 'lambda-request' } as Context,
        () => undefined
      )) as APIGatewayProxyResult;
      // Metrics are written when the response finishes.
      for (let tick = 0; tick < 3; tick++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return toReply(path, requestHeaders.origin, response, written);
    } finally {
      stdout.mockRestore();
      consoleError.mockRestore();
    }
  }

  function toReply(
    path: string,
    origin: string | undefined,
    response: APIGatewayProxyResult,
    written: string[]
  ): Reply {
    const headers: Record<string, string> = {};
    let cookies: string[] = [];
    for (const [name, value] of Object.entries(response.headers ?? {})) {
      headers[name.toLowerCase()] = String(value);
    }
    for (const [name, values] of Object.entries(
      response.multiValueHeaders ?? {}
    )) {
      const lower = name.toLowerCase();
      if (lower === 'set-cookie') {
        cookies = values.map(String);
      }
      headers[lower] = values.map(String).join(', ');
    }
    const legacyMetrics = written
      .join('')
      .split('\n')
      .filter((line) => line.includes('"6529.legacy_auth_use.v1"'))
      .map((line) => {
        const { Route, Format, Client, Outcome, Refusal } = JSON.parse(line);
        return { Route, Format, Client, Outcome, Refusal };
      });
    return {
      path,
      origin,
      status: response.statusCode,
      headers,
      cookies,
      body: response.body,
      legacyMetrics
    };
  }

  function json(reply: Reply): any {
    return JSON.parse(reply.body);
  }

  function headerNames(reply: Reply): string[] {
    return Object.keys(reply.headers).sort((a, b) => a.localeCompare(b));
  }

  /**
   * The header set of a JSON reply: the public CORS policy on the four
   * cookie-free routes, credentialed CORS on the other six for an allowed web
   * Origin, and no CORS grant for any other Origin.
   */
  function expectJsonHeaders(reply: Reply): void {
    expect(reply.headers['content-type']).toBe(
      'application/json; charset=utf-8'
    );
    const cookieHeader = reply.cookies.length > 0 ? ['set-cookie'] : [];
    if (!CREDENTIALED_PATHS.has(reply.path)) {
      expect(headerNames(reply)).toEqual(headerSet(PUBLIC_JSON, cookieHeader));
      expect(reply.headers['access-control-allow-origin']).toBe('*');
      expect(reply.headers['access-control-expose-headers']).toBe(
        PUBLIC_EXPOSED_HEADERS
      );
      expect(reply.headers['vary']).toBe('Accept-Encoding');
      return;
    }
    if (reply.origin && CREDENTIALED_ORIGINS.has(reply.origin)) {
      expect(headerNames(reply)).toEqual(
        headerSet(CREDENTIALED_JSON, cookieHeader)
      );
      expect(reply.headers['access-control-allow-origin']).toBe(reply.origin);
      expect(reply.headers['access-control-allow-credentials']).toBe('true');
      expect(reply.headers['access-control-expose-headers']).toBe(
        CREDENTIALED_EXPOSED_HEADERS
      );
      expect(reply.headers['vary']).toBe('Origin, Accept-Encoding');
      return;
    }
    expect(headerNames(reply)).toEqual(
      headerSet(UNCREDENTIALED_JSON, cookieHeader)
    );
    expect(reply.headers['vary']).toBe('Accept-Encoding');
  }

  function expectError(reply: Reply, status: number, error: string): void {
    expect({ status: reply.status, body: json(reply) }).toEqual({
      status,
      body: { error }
    });
    expectJsonHeaders(reply);
  }

  /** The two session cookies a web sign-in or refresh sets. */
  function expectSessionCookies(reply: Reply, sameSite = 'Lax'): void {
    const cookies = reply.cookies.map(parseSetCookie);
    expect(cookies.map((it) => it.name)).toEqual([
      '6529_session',
      expect.stringMatching(/^6529_session_[0-9a-f]{24}$/)
    ]);
    expect(cookies[0].value).toMatch(/^\S+$/);
    expect(cookies[1].value).toBe(cookies[0].value);
    for (const cookie of cookies) {
      expect(cookie.attributes).toEqual([
        expect.stringMatching(/^Max-Age=\d+$/),
        'Path=/api/auth',
        'HttpOnly',
        'Secure',
        `SameSite=${sameSite}`
      ]);
      expect(maxAgeOf(cookie)).toBeGreaterThan(SESSION_LIFETIME_SECONDS - 60);
      expect(maxAgeOf(cookie)).toBeLessThanOrEqual(SESSION_LIFETIME_SECONDS);
    }
  }

  /** The clearing cookies a web sign-out sends, by name. */
  function expectClearedCookies(
    reply: Reply,
    names: readonly (string | RegExp)[],
    sameSite = 'Lax'
  ): void {
    const cookies = reply.cookies.map(parseSetCookie);
    expect(cookies.map((it) => it.name)).toEqual(
      names.map((name) =>
        typeof name === 'string' ? name : expect.stringMatching(name)
      )
    );
    for (const cookie of cookies) {
      expect(cookie.value).toBe('');
      expect(cookie.attributes).toEqual([
        'Max-Age=0',
        'Path=/api/auth',
        'HttpOnly',
        'Secure',
        `SameSite=${sameSite}`
      ]);
    }
  }

  function newWallet(): { wallet: ethers.HDNodeWallet; address: string } {
    const wallet = ethers.Wallet.createRandom();
    return { wallet, address: wallet.address.toLowerCase() };
  }

  async function legacyNonce(address: string, shortNonce = false) {
    const reply = await call('GET', '/api/auth/nonce', {
      query: shortNonce
        ? { signer_address: address, short_nonce: 'true' }
        : { signer_address: address }
    });
    expect(reply.status).toBe(200);
    return json(reply) as { nonce: string; server_signature: string };
  }

  async function legacyLogin(
    wallet: ethers.HDNodeWallet,
    address: string,
    shortNonce = false
  ) {
    const challenge = await legacyNonce(address, shortNonce);
    return call('POST', '/api/auth/login', {
      body: {
        server_signature: challenge.server_signature,
        client_signature: await wallet.signMessage(challenge.nonce),
        client_address: address
      }
    });
  }

  async function sessionNonce(
    address: string,
    clientType: 'web' | 'native' | 'desktop',
    origin?: string
  ) {
    const reply = await call('GET', '/api/auth/session-nonce', {
      query: { signer_address: address, client_type: clientType },
      headers: origin ? { origin } : {}
    });
    expect(reply.status).toBe(200);
    return json(reply) as {
      signable_message: string;
      server_signature: string;
    };
  }

  async function webSessionLogin(
    wallet: ethers.HDNodeWallet,
    address: string,
    origin = WEB_ORIGIN
  ) {
    const challenge = await sessionNonce(address, 'web', origin);
    return call('POST', '/api/auth/session-login', {
      body: {
        client_type: 'web',
        server_signature: challenge.server_signature,
        client_signature: await wallet.signMessage(challenge.signable_message),
        client_address: address
      },
      headers: { origin }
    });
  }

  async function nativeSessionLogin(
    wallet: ethers.HDNodeWallet,
    address: string,
    clientType: 'native' | 'desktop' = 'native'
  ) {
    const origin = clientType === 'desktop' ? DESKTOP_ORIGIN : undefined;
    const challenge = await sessionNonce(address, clientType, origin);
    return call('POST', '/api/auth/session-login', {
      body: {
        client_type: clientType,
        server_signature: challenge.server_signature,
        client_signature: await wallet.signMessage(challenge.signable_message),
        client_address: address
      },
      headers: origin ? { origin } : {}
    });
  }

  /** A signed-in web session: its bearer token and cookie header. */
  async function webSession() {
    const { wallet, address } = newWallet();
    const login = await webSessionLogin(wallet, address);
    expect(login.status).toBe(201);
    return {
      wallet,
      address,
      accessToken: json(login).access_token as string,
      cookie: cookieHeaderOf(login)
    };
  }

  /** A signed-in native session: its bearer token and refresh token. */
  async function nativeSession() {
    const { wallet, address } = newWallet();
    const login = await nativeSessionLogin(wallet, address);
    expect(login.status).toBe(201);
    return {
      wallet,
      address,
      accessToken: json(login).access_token as string,
      refreshToken: json(login).native_refresh_token as string
    };
  }

  describe('GET /api/auth/nonce', () => {
    it('answers 200 with a plain-text challenge for the address and its signed token', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/nonce', {
        query: { signer_address: address }
      });
      expect(reply.status).toBe(200);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual(['nonce', 'server_signature']);
      expect(body.nonce).toMatch(
        new RegExp(
          String.raw`^\nAre you ready to Seize The Memes of Production\?\n[\s\S]*\nWallet Address That You Are Verifying\n${address}\n\nNonce \(Unique Identifier\)\n[0-9a-f-]{36}$`
        )
      );
      expect(body.server_signature).toMatch(JWT);
      expect(reply.legacyMetrics).toEqual([]);
    });

    // The guard sees only what validation checks: a request or response it
    // never saw would pass whatever it holds. Responses are validated on the
    // operation's success status only.
    it('validates the request and the response against openapi.yaml', async () => {
      const { address } = newWallet();
      await call('GET', '/api/auth/nonce', {
        query: { signer_address: address }
      });
      await call('GET', '/api/auth/nonce', {
        query: { signer_address: address, short_nonce: 'yes' }
      });
      expect(guard.requestVerdicts()).toEqual([
        { operationId: 'getNonce', status: 200, outcome: undefined },
        expect.objectContaining({
          operationId: 'getNonce',
          status: 400,
          outcome: 'request_invalid_rejected'
        })
      ]);
      expect(guard.responsesChecked()).toEqual([
        { operationId: 'getNonce', status: 200 }
      ]);
    });

    it('answers a UUID nonce when short_nonce is true', async () => {
      const { address } = newWallet();
      const body = await legacyNonce(address, true);
      expect(body.nonce).toMatch(UUID);
      expect(body.server_signature).toMatch(JWT);
    });

    it('ignores an Authorization header that is not a valid token', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/nonce', {
        query: { signer_address: address },
        headers: { authorization: 'Bearer not-a-token' }
      });
      expect(reply.status).toBe(200);
      expectJsonHeaders(reply);
    });

    it('answers on the path with a trailing slash', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/nonce/', {
        query: { signer_address: address }
      });
      expect(reply.status).toBe(200);
      expect(Object.keys(json(reply))).toEqual(['nonce', 'server_signature']);
    });

    it('keeps the public CORS policy for any Origin', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/nonce', {
        query: { signer_address: address },
        headers: { origin: OTHER_ORIGIN }
      });
      expect(reply.status).toBe(200);
      expectJsonHeaders(reply);
    });

    it('refuses a missing signer address with 400', async () => {
      const reply = await call('GET', '/api/auth/nonce');
      expectError(reply, 400, '"signer_address" is required');
    });

    it('refuses an unknown query parameter with 400', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/nonce', {
        query: { signer_address: address, extra: '1' }
      });
      expectError(reply, 400, '"extra" is not allowed');
    });

    it('refuses an invalid signer address with 401', async () => {
      const reply = await call('GET', '/api/auth/nonce', {
        query: { signer_address: 'not-an-address' }
      });
      expectError(reply, 401, 'Invalid signer address not-an-address');
    });

    it('answers 410 while plain-text sign-in is switched off', async () => {
      process.env.AUTH_LEGACY_TEXT_LOGIN_DISABLED = 'true';
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/nonce', {
        query: { signer_address: address }
      });
      expectError(
        reply,
        410,
        'Plain-text sign-in is disabled; use /auth/session-nonce'
      );
    });
  });

  describe('GET /api/auth/session-nonce', () => {
    it('answers a SIWE message for a web client on an allowed Origin', async () => {
      const { wallet, address } = newWallet();
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: { signer_address: address },
        headers: { origin: WEB_ORIGIN }
      });
      expect(reply.status).toBe(200);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual([
        'signable_message',
        'server_signature'
      ]);
      expect(body.signable_message).toMatch(
        new RegExp(
          String.raw`^https://6529\.io wants you to sign in with your Ethereum account:\n${wallet.address}\n`
        )
      );
      expect(body.server_signature).toMatch(JWT);
    });

    it('ignores an Authorization header that is not a valid token', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: { signer_address: address, client_type: 'native' },
        headers: { authorization: 'Bearer not-a-token' }
      });
      expect(reply.status).toBe(200);
      expectJsonHeaders(reply);
    });

    it('answers a structured message for a native client', async () => {
      const { address } = newWallet();
      const body = await sessionNonce(address, 'native');
      expect(body.signable_message).toMatch(
        new RegExp(
          String.raw`^6529 Authentication\nVersion: 2\nAudience: api\.6529\.io\nDomain: native\nSession Type: native\nWallet: ${address}\n`
        )
      );
      expect(body.server_signature).toMatch(JWT);
    });

    it('answers a structured message for a desktop client on a localhost Origin', async () => {
      const { address } = newWallet();
      const body = await sessionNonce(address, 'desktop', DESKTOP_ORIGIN);
      expect(body.signable_message).toMatch(
        /^6529 Authentication\nVersion: 2\nAudience: api\.6529\.io\nDomain: localhost:5173\n/
      );
      expect(body.signable_message).toContain('\nSession Type: desktop\n');
    });

    it('refuses a web client without an Origin with 400', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: { signer_address: address }
      });
      expectError(
        reply,
        400,
        'Wallet auth web sessions require an Origin header'
      );
    });

    it('refuses a web client on another site with 400', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: { signer_address: address },
        headers: { origin: OTHER_ORIGIN }
      });
      expectError(
        reply,
        400,
        'Wallet auth web sessions require a first-party Origin'
      );
    });

    it('refuses a desktop client without a localhost Origin with 400', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: { signer_address: address, client_type: 'desktop' },
        headers: { origin: WEB_ORIGIN }
      });
      expectError(
        reply,
        400,
        'Wallet auth desktop sessions require a localhost Origin'
      );
    });

    it('refuses device grant parameters from a native client with 400', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: {
          signer_address: address,
          client_type: 'native',
          device_key: `0x${'1'.repeat(64)}`,
          device_key_type: DEVICE_GRANT_KEY_TYPE
        }
      });
      expectError(
        reply,
        400,
        'Device grants are only available for web sessions'
      );
    });

    it('refuses an invalid signer address with 401', async () => {
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: { signer_address: 'not-an-address', client_type: 'native' }
      });
      expectError(reply, 401, 'Invalid signer address not-an-address');
    });

    it('refuses an unknown client type with 400', async () => {
      const { address } = newWallet();
      const reply = await call('GET', '/api/auth/session-nonce', {
        query: { signer_address: address, client_type: 'phone' }
      });
      expectError(
        reply,
        400,
        '"client_type" must be one of [web, native, desktop]'
      );
    });
  });

  describe('POST /api/auth/login', () => {
    it('answers 201 with an access token and a refresh token for a signed text challenge', async () => {
      const { wallet, address } = newWallet();
      const reply = await legacyLogin(wallet, address);
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual(['token', 'refresh_token']);
      expect(body.token).toMatch(JWT);
      expect(jwtPayload(body.token)).toMatchObject({ sub: address });
      expect(body.refresh_token).toMatch(HEX_128);
      expect(reply.legacyMetrics).toEqual([
        {
          Route: 'login',
          Format: 'text',
          Client: 'other',
          Outcome: 'ok',
          Refusal: 'none'
        }
      ]);
    });

    it('signs in with a short nonce too', async () => {
      const { wallet, address } = newWallet();
      const reply = await legacyLogin(wallet, address, true);
      expect(reply.status).toBe(201);
      expect(Object.keys(json(reply))).toEqual(['token', 'refresh_token']);
      expect(reply.legacyMetrics).toEqual([
        expect.objectContaining({ Route: 'login', Outcome: 'ok' })
      ]);
    });

    it('answers the same refresh token on a second sign-in', async () => {
      const { wallet, address } = newWallet();
      const first = json(await legacyLogin(wallet, address));
      const second = json(await legacyLogin(wallet, address));
      expect(second.refresh_token).toBe(first.refresh_token);
    });

    it('refuses a challenge that was already used with 401', async () => {
      const { wallet, address } = newWallet();
      const challenge = await legacyNonce(address);
      const body = {
        server_signature: challenge.server_signature,
        client_signature: await wallet.signMessage(challenge.nonce),
        client_address: address
      };
      expect((await call('POST', '/api/auth/login', { body })).status).toBe(
        201
      );
      const reply = await call('POST', '/api/auth/login', { body });
      expectError(
        reply,
        401,
        'Authentication failed: Invalid or consumed wallet auth challenge'
      );
      expect(reply.legacyMetrics).toEqual([
        expect.objectContaining({
          Route: 'login',
          Format: 'text',
          Outcome: 'refused'
        })
      ]);
    });

    it('refuses a signature from another wallet with 401', async () => {
      const { address } = newWallet();
      const other = newWallet();
      const challenge = await legacyNonce(address);
      const reply = await call('POST', '/api/auth/login', {
        body: {
          server_signature: challenge.server_signature,
          client_signature: await other.wallet.signMessage(challenge.nonce),
          client_address: address
        }
      });
      expectError(
        reply,
        401,
        'Authentication failed: Invalid client signature'
      );
    });

    it('refuses a forged server signature with 401', async () => {
      const { wallet, address } = newWallet();
      const challenge = await legacyNonce(address);
      const reply = await call('POST', '/api/auth/login', {
        body: {
          server_signature: `${challenge.server_signature}x`,
          client_signature: await wallet.signMessage(challenge.nonce),
          client_address: address
        }
      });
      expectError(reply, 401, 'Authentication failed: invalid signature');
      expect(reply.legacyMetrics).toEqual([
        expect.objectContaining({ Route: 'login', Outcome: 'refused' })
      ]);
    });

    it('answers a role choice without a profile with 401, not 400', async () => {
      const { wallet, address } = newWallet();
      const challenge = await legacyNonce(address);
      const reply = await call('POST', '/api/auth/login', {
        body: {
          server_signature: challenge.server_signature,
          client_signature: await wallet.signMessage(challenge.nonce),
          client_address: address,
          role: 'someone'
        }
      });
      expectError(
        reply,
        401,
        'Authentication failed: You need to create a profile before you can choose a role'
      );
    });

    it('refuses a body without signatures with 400', async () => {
      const reply = await call('POST', '/api/auth/login', { body: {} });
      expectError(reply, 400, '"server_signature" is required');
      expect(reply.legacyMetrics).toEqual([
        {
          Route: 'login',
          Format: 'unverified',
          Client: 'other',
          Outcome: 'refused',
          Refusal: 'other'
        }
      ]);
    });

    it('ignores an Authorization header that is not a valid token', async () => {
      const { wallet, address } = newWallet();
      const challenge = await legacyNonce(address);
      const reply = await call('POST', '/api/auth/login', {
        body: {
          server_signature: challenge.server_signature,
          client_signature: await wallet.signMessage(challenge.nonce),
          client_address: address
        },
        headers: { authorization: 'Bearer not-a-token' }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
    });

    it('answers on the path with a trailing slash', async () => {
      const { wallet, address } = newWallet();
      const challenge = await legacyNonce(address);
      const reply = await call('POST', '/api/auth/login/', {
        body: {
          server_signature: challenge.server_signature,
          client_signature: await wallet.signMessage(challenge.nonce),
          client_address: address
        }
      });
      expect(reply.status).toBe(201);
      expect(Object.keys(json(reply))).toEqual(['token', 'refresh_token']);
    });

    it('ignores the signer_address query parameter', async () => {
      const { wallet, address } = newWallet();
      const challenge = await legacyNonce(address);
      const reply = await call('POST', '/api/auth/login', {
        query: { signer_address: '0x0000000000000000000000000000000000000001' },
        body: {
          server_signature: challenge.server_signature,
          client_signature: await wallet.signMessage(challenge.nonce),
          client_address: address
        }
      });
      expect(reply.status).toBe(201);
      expect(jwtPayload(json(reply).token)).toMatchObject({ sub: address });
    });
  });

  describe('POST /api/auth/redeem-refresh-token', () => {
    it('answers 201 with a new access token for a refresh token', async () => {
      const { wallet, address } = newWallet();
      const login = json(await legacyLogin(wallet, address));
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { address, token: login.refresh_token }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual(['address', 'token']);
      expect(body.address).toBe(address);
      expect(jwtPayload(body.token)).toMatchObject({ sub: address });
      expect(reply.legacyMetrics).toEqual([
        {
          Route: 'redeem_refresh_token',
          Format: 'refresh_token',
          Client: 'other',
          Outcome: 'ok',
          Refusal: 'none'
        }
      ]);
    });

    it('ignores an Authorization header that is not a valid token', async () => {
      const { wallet, address } = newWallet();
      const login = json(await legacyLogin(wallet, address));
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { address, token: login.refresh_token },
        headers: { authorization: 'Bearer not-a-token' }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
    });

    it('accepts a request without an address', async () => {
      const { wallet, address } = newWallet();
      const login = json(await legacyLogin(wallet, address));
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { token: login.refresh_token }
      });
      expect(reply.status).toBe(201);
      expect(json(reply).address).toBe(address);
    });

    it('refuses a missing token with 400', async () => {
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: {}
      });
      expectError(reply, 400, 'Refresh token is required');
      expect(reply.legacyMetrics).toEqual([
        expect.objectContaining({
          Route: 'redeem_refresh_token',
          Outcome: 'refused'
        })
      ]);
    });

    it('refuses a token that is not hex with 400', async () => {
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { token: 'not-hex' }
      });
      expectError(
        reply,
        400,
        '"token" must only contain hexadecimal characters'
      );
    });

    it('refuses an unknown token with 400', async () => {
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { token: 'ab'.repeat(64) }
      });
      expectError(reply, 400, 'Invalid refresh token');
    });

    it('refuses a token sent with another address with 400', async () => {
      const { wallet, address } = newWallet();
      const login = json(await legacyLogin(wallet, address));
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { address: newWallet().address, token: login.refresh_token }
      });
      expectError(reply, 400, 'Invalid refresh token');
    });

    it('answers 410 while legacy refresh is switched off', async () => {
      process.env.AUTH_LEGACY_REFRESH_DISABLED = 'true';
      const reply = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { token: 'ab'.repeat(64) }
      });
      expectError(reply, 410, 'Legacy refresh token redemption is disabled');
    });
  });

  describe('POST /api/auth/session-login', () => {
    it('answers 201 to a web client and sets both session cookies', async () => {
      const { wallet, address } = newWallet();
      const reply = await webSessionLogin(wallet, address);
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      expectSessionCookies(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual([
        'address',
        'role',
        'access_token',
        'access_token_expires_at',
        'client_type'
      ]);
      expect(body).toMatchObject({ address, role: null, client_type: 'web' });
      expect(body.access_token).toMatch(JWT);
      expect(body.access_token_expires_at).toMatch(ISO_DATE);
    });

    it('sets SameSite=None for a configured web origin on another site', async () => {
      const { wallet, address } = newWallet();
      const reply = await webSessionLogin(wallet, address, OTHER_SITE_ORIGIN);
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      expectSessionCookies(reply, 'None');
    });

    it('answers 201 to a native client with a refresh token and no cookie', async () => {
      const { wallet, address } = newWallet();
      const reply = await nativeSessionLogin(wallet, address);
      expect(reply.status).toBe(201);
      expect(reply.cookies).toEqual([]);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual([
        'address',
        'role',
        'access_token',
        'access_token_expires_at',
        'client_type',
        'native_refresh_token',
        'refresh_token_expires_at'
      ]);
      expect(body).toMatchObject({
        address,
        role: null,
        client_type: 'native'
      });
      expect(body.native_refresh_token).toMatch(HEX_128);
      expect(body.refresh_token_expires_at).toMatch(ISO_DATE);
    });

    it('answers 201 to a desktop client on its localhost Origin', async () => {
      const { wallet, address } = newWallet();
      const reply = await nativeSessionLogin(wallet, address, 'desktop');
      expect(reply.status).toBe(201);
      expect(reply.cookies).toEqual([]);
      expectJsonHeaders(reply);
      expect(json(reply)).toMatchObject({ address, client_type: 'desktop' });
    });

    it('refuses a challenge that was already used with 401', async () => {
      const { wallet, address } = newWallet();
      const challenge = await sessionNonce(address, 'native');
      const body = {
        client_type: 'native',
        server_signature: challenge.server_signature,
        client_signature: await wallet.signMessage(challenge.signable_message),
        client_address: address
      };
      expect(
        (await call('POST', '/api/auth/session-login', { body })).status
      ).toBe(201);
      const reply = await call('POST', '/api/auth/session-login', { body });
      expectError(reply, 401, 'Invalid or consumed wallet auth challenge');
    });

    it('refuses a native challenge signed in as a web session with 400', async () => {
      const { wallet, address } = newWallet();
      const challenge = await sessionNonce(address, 'native');
      const reply = await call('POST', '/api/auth/session-login', {
        body: {
          client_type: 'web',
          server_signature: challenge.server_signature,
          client_signature: await wallet.signMessage(
            challenge.signable_message
          ),
          client_address: address
        },
        headers: { origin: WEB_ORIGIN }
      });
      expectError(
        reply,
        400,
        'Wallet auth web sessions require a first_party_web structured signature'
      );
      expect(reply.cookies).toEqual([]);
    });

    it('refuses a forged server signature with 401', async () => {
      const { wallet, address } = newWallet();
      const challenge = await sessionNonce(address, 'native');
      const reply = await call('POST', '/api/auth/session-login', {
        body: {
          client_type: 'native',
          server_signature: `${challenge.server_signature}x`,
          client_signature: await wallet.signMessage(
            challenge.signable_message
          ),
          client_address: address
        }
      });
      expectError(reply, 401, 'Authentication failed');
    });

    it('refuses a web sign-in without its Origin with 400', async () => {
      const { wallet, address } = newWallet();
      const challenge = await sessionNonce(address, 'web', WEB_ORIGIN);
      const reply = await call('POST', '/api/auth/session-login', {
        body: {
          client_type: 'web',
          server_signature: challenge.server_signature,
          client_signature: await wallet.signMessage(
            challenge.signable_message
          ),
          client_address: address
        }
      });
      expectError(reply, 400, 'Wallet auth web session Origin is not allowed');
      expect(reply.cookies).toEqual([]);
    });

    it('refuses a body without a client type with 400', async () => {
      const reply = await call('POST', '/api/auth/session-login', {
        body: { server_signature: 'x', client_signature: 'y' },
        headers: { origin: WEB_ORIGIN }
      });
      expectError(reply, 400, '"client_type" is required');
    });
  });

  describe('POST /api/auth/session-refresh', () => {
    it('answers 201 to a web client with its cookie and sets new cookies', async () => {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/session-refresh', {
        body: { client_type: 'web', client_address: session.address },
        headers: { origin: WEB_ORIGIN, cookie: session.cookie }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      expectSessionCookies(reply);
      expect(cookieHeaderOf(reply)).not.toBe(session.cookie);
      expect(Object.keys(json(reply))).toEqual([
        'address',
        'role',
        'access_token',
        'access_token_expires_at',
        'client_type'
      ]);
    });

    it('answers 201 to a native client and rotates its refresh token', async () => {
      const session = await nativeSession();
      const reply = await call('POST', '/api/auth/session-refresh', {
        body: {
          client_type: 'native',
          client_address: session.address,
          native_refresh_token: session.refreshToken
        }
      });
      expect(reply.status).toBe(201);
      expect(reply.cookies).toEqual([]);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(body.native_refresh_token).toMatch(HEX_128);
      expect(body.native_refresh_token).not.toBe(session.refreshToken);
    });

    it('gives a web retry with the old cookie the same new cookie, then refuses it once the session rotates again', async () => {
      const session = await webSession();
      const refresh = (cookie: string) =>
        call('POST', '/api/auth/session-refresh', {
          body: { client_type: 'web', client_address: session.address },
          headers: { origin: WEB_ORIGIN, cookie }
        });
      const first = await refresh(session.cookie);
      expect(first.status).toBe(201);
      const retry = await refresh(session.cookie);
      expect(retry.status).toBe(201);
      expect(cookieHeaderOf(retry)).toBe(cookieHeaderOf(first));

      expect((await refresh(cookieHeaderOf(first))).status).toBe(201);
      const stale = await refresh(session.cookie);
      expectError(stale, 401, 'Invalid session');
      expect(stale.cookies).toEqual([]);
    });

    it('gives a native retry with the old token the same new token, then refuses it once the session rotates again', async () => {
      const session = await nativeSession();
      const refresh = (token: string) =>
        call('POST', '/api/auth/session-refresh', {
          body: {
            client_type: 'native',
            client_address: session.address,
            native_refresh_token: token
          }
        });
      const first = await refresh(session.refreshToken);
      expect(first.status).toBe(201);
      const next = json(first).native_refresh_token as string;
      const retry = await refresh(session.refreshToken);
      expect(retry.status).toBe(201);
      expect(json(retry).native_refresh_token).toBe(next);

      expect((await refresh(next)).status).toBe(201);
      expectError(await refresh(session.refreshToken), 401, 'Invalid session');
    });

    it('refuses a web client without a session cookie with 401', async () => {
      const { address } = newWallet();
      const reply = await call('POST', '/api/auth/session-refresh', {
        body: { client_type: 'web', client_address: address },
        headers: { origin: WEB_ORIGIN }
      });
      expectError(reply, 401, 'Invalid session');
      expect(reply.cookies).toEqual([]);
    });

    it('refuses a web client on another Origin with 400', async () => {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/session-refresh', {
        body: { client_type: 'web', client_address: session.address },
        headers: { origin: OTHER_ORIGIN, cookie: session.cookie }
      });
      expectError(reply, 400, 'Wallet auth web session Origin is not allowed');
    });

    it('refuses an unknown client type with 400', async () => {
      const reply = await call('POST', '/api/auth/session-refresh', {
        body: { client_type: 'phone' }
      });
      expectError(reply, 400, 'client_type must be web, native, or desktop');
    });
  });

  describe('POST /api/auth/session-logout', () => {
    it('answers 204 to a web client with its address and clears the address cookie', async () => {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/session-logout', {
        body: { client_type: 'web', client_address: session.address },
        headers: { origin: WEB_ORIGIN, cookie: session.cookie }
      });
      expect(reply.status).toBe(204);
      expect(reply.body).toBe('');
      expect(headerNames(reply)).toEqual(
        headerSet(
          ['set-cookie', 'vary', 'x-request-id'],
          CREDENTIALED_CORS_HEADERS,
          HELMET_HEADERS
        )
      );
      expectClearedCookies(reply, [/^6529_session_[0-9a-f]{24}$/]);
      const refresh = await call('POST', '/api/auth/session-refresh', {
        body: { client_type: 'web', client_address: session.address },
        headers: { origin: WEB_ORIGIN, cookie: session.cookie }
      });
      expect(refresh.status).toBe(401);
    });

    it('answers 204 to a web client without its address and clears both cookies', async () => {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/session-logout', {
        body: { client_type: 'web' },
        headers: { origin: WEB_ORIGIN, cookie: session.cookie }
      });
      expect(reply.status).toBe(204);
      expectClearedCookies(reply, [
        '6529_session',
        /^6529_session_[0-9a-f]{24}$/
      ]);
    });

    it('answers 204 with no session and clears the address cookie', async () => {
      const { address } = newWallet();
      const reply = await call('POST', '/api/auth/session-logout', {
        body: { client_type: 'web', client_address: address },
        headers: { origin: WEB_ORIGIN }
      });
      expect(reply.status).toBe(204);
      expectClearedCookies(reply, [/^6529_session_[0-9a-f]{24}$/]);
    });

    it('answers 204 with no session and no address and clears the shared cookie', async () => {
      const reply = await call('POST', '/api/auth/session-logout', {
        body: { client_type: 'web' },
        headers: { origin: WEB_ORIGIN }
      });
      expect(reply.status).toBe(204);
      expectClearedCookies(reply, ['6529_session']);
    });

    it('answers 204 to a native client without cookies', async () => {
      const session = await nativeSession();
      const reply = await call('POST', '/api/auth/session-logout', {
        body: {
          client_type: 'native',
          client_address: session.address,
          native_refresh_token: session.refreshToken
        }
      });
      expect(reply.status).toBe(204);
      expect(reply.cookies).toEqual([]);
      const refresh = await call('POST', '/api/auth/session-refresh', {
        body: {
          client_type: 'native',
          client_address: session.address,
          native_refresh_token: session.refreshToken
        }
      });
      expectError(refresh, 401, 'Invalid session');
    });

    it('refuses a web client on another Origin with 400', async () => {
      const reply = await call('POST', '/api/auth/session-logout', {
        body: { client_type: 'web' },
        headers: { origin: OTHER_ORIGIN }
      });
      expectError(reply, 400, 'Wallet auth web session Origin is not allowed');
      expect(reply.cookies).toEqual([]);
    });
  });

  describe('POST /api/auth/connection-share', () => {
    it('answers 201 with a share code for a web session', async () => {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: 'native' },
        headers: {
          origin: WEB_ORIGIN,
          cookie: session.cookie,
          authorization: `Bearer ${session.accessToken}`
        }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual([
        'connection_share_code',
        'expires_at',
        'address',
        'role',
        'target_client_type',
        'deep_link_path'
      ]);
      expect(body).toMatchObject({
        address: session.address,
        role: null,
        target_client_type: 'native'
      });
      expect(body.connection_share_code).toMatch(HEX_64);
      expect(body.expires_at).toMatch(ISO_DATE);
      expect(body.deep_link_path).toBe(
        `/accept-connection-sharing?connection_share_code=${body.connection_share_code}&address=${session.address}`
      );
    });

    it('answers 201 for a native session that proves itself in the body', async () => {
      const session = await nativeSession();
      const reply = await call('POST', '/api/auth/connection-share', {
        body: {
          target_client_type: 'desktop',
          client_type: 'native',
          client_address: session.address,
          native_refresh_token: session.refreshToken
        },
        headers: { authorization: `Bearer ${session.accessToken}` }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      expect(json(reply).target_client_type).toBe('desktop');
    });

    it('answers 401 Unauthorized as plain text without a token', async () => {
      const reply = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: 'native' },
        headers: { origin: WEB_ORIGIN }
      });
      expect(reply.status).toBe(401);
      expect(reply.body).toBe('Unauthorized');
      expect(headerNames(reply)).toEqual(
        headerSet(
          ['vary', 'x-request-id'],
          CREDENTIALED_CORS_HEADERS,
          HELMET_HEADERS
        )
      );
      expect(reply.headers['vary']).toBe('Origin');
    });

    it('refuses a token without a live session with 401', async () => {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: 'native' },
        headers: {
          origin: WEB_ORIGIN,
          authorization: `Bearer ${session.accessToken}`
        }
      });
      expectError(
        reply,
        401,
        'Connection sharing requires an active session-v2 web session'
      );
    });

    it('answers 201 with a live cookie, then 401 with the same cookie after logout', async () => {
      const session = await webSession();
      const headers = {
        origin: WEB_ORIGIN,
        cookie: session.cookie,
        authorization: `Bearer ${session.accessToken}`
      };
      const live = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: 'native' },
        headers
      });
      expect(live.status).toBe(201);
      const logout = await call('POST', '/api/auth/session-logout', {
        body: { client_type: 'web', client_address: session.address },
        headers: { origin: WEB_ORIGIN, cookie: session.cookie }
      });
      expect(logout.status).toBe(204);
      const after = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: 'native' },
        headers
      });
      expectError(
        after,
        401,
        'Connection sharing requires an active session-v2 web session'
      );
    });

    it("refuses one wallet's session cookie with another wallet's token with 401", async () => {
      const cookieOwner = await webSession();
      const tokenOwner = await webSession();
      const reply = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: 'native' },
        headers: {
          origin: WEB_ORIGIN,
          cookie: cookieOwner.cookie,
          authorization: `Bearer ${tokenOwner.accessToken}`
        }
      });
      expectError(
        reply,
        401,
        'Connection sharing requires an active session-v2 web session'
      );
    });

    it('refuses a native proof for another wallet with 400', async () => {
      const session = await nativeSession();
      const reply = await call('POST', '/api/auth/connection-share', {
        body: {
          target_client_type: 'desktop',
          client_type: 'native',
          client_address: newWallet().address,
          native_refresh_token: session.refreshToken
        },
        headers: { authorization: `Bearer ${session.accessToken}` }
      });
      expectError(
        reply,
        400,
        'Share source session must match authenticated wallet'
      );
    });

    it('refuses a body without a target with 400', async () => {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/connection-share', {
        body: {},
        headers: {
          origin: WEB_ORIGIN,
          cookie: session.cookie,
          authorization: `Bearer ${session.accessToken}`
        }
      });
      expectError(reply, 400, '"target_client_type" is required');
    });

    it('answers 400 while connection sharing is switched off', async () => {
      const session = await webSession();
      process.env.AUTH_CONNECTION_SHARING_DISABLED = 'true';
      const reply = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: 'native' },
        headers: {
          origin: WEB_ORIGIN,
          cookie: session.cookie,
          authorization: `Bearer ${session.accessToken}`
        }
      });
      expectError(reply, 400, 'Wallet auth connection sharing is disabled');
    });
  });

  describe('POST /api/auth/connection-share/legacy-desktop', () => {
    it('answers 201 with the legacy refresh token and a desktop link', async () => {
      const session = await webSession();
      const reply = await call(
        'POST',
        '/api/auth/connection-share/legacy-desktop',
        {
          body: {},
          headers: {
            origin: WEB_ORIGIN,
            cookie: session.cookie,
            authorization: `Bearer ${session.accessToken}`
          }
        }
      );
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual([
        'refresh_token',
        'address',
        'role',
        'deep_link_path'
      ]);
      expect(body.refresh_token).toMatch(HEX_128);
      expect(body).toMatchObject({ address: session.address, role: null });
      expect(body.deep_link_path).toBe(
        `/accept-connection-sharing?token=${body.refresh_token}&address=${session.address}`
      );
      expect(reply.legacyMetrics).toEqual([
        {
          Route: 'legacy_desktop_link',
          Format: 'refresh_token',
          Client: 'other',
          Outcome: 'ok',
          Refusal: 'none'
        }
      ]);
      const redeemed = await call('POST', '/api/auth/redeem-refresh-token', {
        body: { address: session.address, token: body.refresh_token }
      });
      expect(redeemed.status).toBe(201);
    });

    it("refuses one wallet's session cookie with another wallet's token with 401", async () => {
      const cookieOwner = await webSession();
      const tokenOwner = await webSession();
      const reply = await call(
        'POST',
        '/api/auth/connection-share/legacy-desktop',
        {
          body: {},
          headers: {
            origin: WEB_ORIGIN,
            cookie: cookieOwner.cookie,
            authorization: `Bearer ${tokenOwner.accessToken}`
          }
        }
      );
      expectError(
        reply,
        401,
        'Connection sharing requires an active session-v2 web session'
      );
    });

    it('answers 201 to a request without a body', async () => {
      const session = await webSession();
      const reply = await call(
        'POST',
        '/api/auth/connection-share/legacy-desktop',
        {
          headers: {
            origin: WEB_ORIGIN,
            cookie: session.cookie,
            authorization: `Bearer ${session.accessToken}`
          }
        }
      );
      expect(reply.status).toBe(201);
    });

    it('answers 401 Unauthorized as plain text without a token and still records the use', async () => {
      const reply = await call(
        'POST',
        '/api/auth/connection-share/legacy-desktop',
        { headers: { origin: WEB_ORIGIN } }
      );
      expect(reply.status).toBe(401);
      expect(reply.body).toBe('Unauthorized');
      expect(headerNames(reply)).toEqual(
        headerSet(
          ['vary', 'x-request-id'],
          CREDENTIALED_CORS_HEADERS,
          HELMET_HEADERS
        )
      );
      expect(reply.legacyMetrics).toEqual([
        {
          Route: 'legacy_desktop_link',
          Format: 'refresh_token',
          Client: 'other',
          Outcome: 'refused',
          Refusal: 'other'
        }
      ]);
    });

    it('refuses a token without a live session with 401', async () => {
      const session = await webSession();
      const reply = await call(
        'POST',
        '/api/auth/connection-share/legacy-desktop',
        {
          body: {},
          headers: {
            origin: WEB_ORIGIN,
            authorization: `Bearer ${session.accessToken}`
          }
        }
      );
      expectError(
        reply,
        401,
        'Connection sharing requires an active session-v2 web session'
      );
    });

    it('answers 410 while legacy refresh is switched off', async () => {
      const session = await webSession();
      process.env.AUTH_LEGACY_REFRESH_DISABLED = 'true';
      const reply = await call(
        'POST',
        '/api/auth/connection-share/legacy-desktop',
        {
          body: {},
          headers: {
            origin: WEB_ORIGIN,
            cookie: session.cookie,
            authorization: `Bearer ${session.accessToken}`
          }
        }
      );
      expectError(reply, 410, 'Legacy refresh token redemption is disabled');
    });
  });

  describe('POST /api/auth/connection-share/redeem', () => {
    async function shareCode(target: 'native' | 'desktop' = 'native') {
      const session = await webSession();
      const reply = await call('POST', '/api/auth/connection-share', {
        body: { target_client_type: target },
        headers: {
          origin: WEB_ORIGIN,
          cookie: session.cookie,
          authorization: `Bearer ${session.accessToken}`
        }
      });
      expect(reply.status).toBe(201);
      return {
        address: session.address,
        code: json(reply).connection_share_code
      };
    }

    it('answers 201 with a new native session for a share code', async () => {
      const share = await shareCode();
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body: {
          connection_share_code: share.code,
          target_client_type: 'native'
        }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      const body = json(reply);
      expect(Object.keys(body)).toEqual([
        'address',
        'role',
        'encrypted_device_setup',
        'access_token',
        'access_token_expires_at',
        'client_type',
        'native_refresh_token',
        'refresh_token_expires_at'
      ]);
      expect(body).toMatchObject({
        address: share.address,
        role: null,
        encrypted_device_setup: null,
        client_type: 'native'
      });
      expect(body.native_refresh_token).toMatch(HEX_128);
    });

    it('answers with credentialed CORS to the web Origin', async () => {
      const share = await shareCode('desktop');
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body: {
          connection_share_code: share.code,
          target_client_type: 'desktop'
        },
        headers: { origin: WEB_ORIGIN }
      });
      expect(reply.status).toBe(201);
      expectJsonHeaders(reply);
      expect(json(reply).client_type).toBe('desktop');
    });

    it('refuses a code that was already redeemed with 401', async () => {
      const share = await shareCode();
      const body = {
        connection_share_code: share.code,
        target_client_type: 'native'
      };
      expect(
        (await call('POST', '/api/auth/connection-share/redeem', { body }))
          .status
      ).toBe(201);
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body
      });
      expectError(reply, 401, 'Invalid connection share code');
    });

    it('refuses a code for another target with 401', async () => {
      const share = await shareCode('native');
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body: {
          connection_share_code: share.code,
          target_client_type: 'desktop'
        }
      });
      expectError(reply, 401, 'Invalid connection share code');
    });

    it('refuses a malformed code with 400', async () => {
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body: { connection_share_code: 'abc', target_client_type: 'native' }
      });
      expectError(
        reply,
        400,
        '"connection_share_code" length must be 64 characters long'
      );
    });

    it('answers 429 without Retry-After after 20 invalid codes from one source', async () => {
      const body = {
        connection_share_code: 'cd'.repeat(32),
        target_client_type: 'native'
      };
      for (let attempt = 0; attempt < 20; attempt++) {
        const refused = await call(
          'POST',
          '/api/auth/connection-share/redeem',
          { body }
        );
        expect(refused.status).toBe(401);
      }
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body
      });
      expectError(
        reply,
        429,
        'Too many invalid connection share codes; try again later'
      );
      expect(reply.headers['retry-after']).toBeUndefined();
      const otherSource = await call(
        'POST',
        '/api/auth/connection-share/redeem',
        { body, sourceIp: '203.0.113.8' }
      );
      expectError(otherSource, 401, 'Invalid connection share code');
    });

    it('sends no CORS grant to another Origin', async () => {
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body: {
          connection_share_code: 'ef'.repeat(32),
          target_client_type: 'native'
        },
        headers: { origin: OTHER_ORIGIN }
      });
      expectError(reply, 401, 'Invalid connection share code');
    });

    it('answers 400 while connection sharing is switched off', async () => {
      process.env.AUTH_CONNECTION_SHARING_DISABLED = 'true';
      const reply = await call('POST', '/api/auth/connection-share/redeem', {
        body: {
          connection_share_code: 'ef'.repeat(32),
          target_client_type: 'native'
        }
      });
      expectError(reply, 400, 'Wallet auth connection sharing is disabled');
    });
  });

  describe('CORS preflight', () => {
    it.each([
      '/api/auth/session-login',
      '/api/auth/session-refresh',
      '/api/auth/session-logout',
      '/api/auth/connection-share',
      '/api/auth/connection-share/legacy-desktop',
      '/api/auth/connection-share/redeem'
    ])('grants credentials to the web Origin on %s', async (path) => {
      const reply = await call('OPTIONS', path, {
        headers: {
          origin: WEB_ORIGIN,
          'access-control-request-method': 'POST'
        }
      });
      expect(reply.status).toBe(204);
      expect(reply.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
      expect(reply.headers['access-control-allow-credentials']).toBe('true');
      expectPreflightGrant(reply);
      expect(reply.headers['vary']).toBe('Origin');
    });

    it.each([
      '/api/auth/nonce',
      '/api/auth/session-nonce',
      '/api/auth/login',
      '/api/auth/redeem-refresh-token'
    ])('answers any Origin without credentials on %s', async (path) => {
      const reply = await call('OPTIONS', path, {
        headers: {
          origin: OTHER_ORIGIN,
          'access-control-request-method': 'POST'
        }
      });
      expect(reply.status).toBe(204);
      expect(reply.headers['access-control-allow-origin']).toBe('*');
      expect(reply.headers['access-control-allow-credentials']).toBeUndefined();
      expectPreflightGrant(reply);
      expect(reply.headers['vary']).toBeUndefined();
    });

    it("grants nothing to another Origin on a credentialed route: Express's own OPTIONS answer", async () => {
      const reply = await call('OPTIONS', '/api/auth/connection-share', {
        headers: {
          origin: OTHER_ORIGIN,
          'access-control-request-method': 'POST'
        }
      });
      expect(reply.status).toBe(200);
      expect(reply.body).toBe('POST');
      expect(headerNames(reply)).toEqual(
        headerSet(
          ['allow', 'content-length', 'content-type', 'etag', 'vary'],
          ['x-request-id'],
          HELMET_HEADERS
        )
      );
      expect(reply.headers['allow']).toBe('POST');
      expect(reply.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(reply.headers['vary']).toBe('Accept-Encoding');
    });
  });
});

function expectPreflightGrant(reply: Reply): void {
  expect(reply.headers['access-control-allow-methods']).toBe(
    'GET,POST,PUT,PATCH,OPTIONS,HEAD,DELETE'
  );
  expect(reply.headers['access-control-allow-headers']).toBe(
    'Content-Type,x-6529-auth,Origin,Accept,X-Requested-With,Authorization,x-6529-signed-records'
  );
  expect(reply.headers['access-control-max-age']).toBe('7200');
}
