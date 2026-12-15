import type { Server } from 'node:http';
import express, { type Request, type Response, Router } from 'express';
import passport from 'passport';
import { Strategy as AnonymousStrategy } from 'passport-anonymous';
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';
import * as jwt from 'jsonwebtoken';
import * as ts from 'typescript';
import * as asyncRouterModule from '@/api/async.router';
import { asyncRouter } from '@/api/async.router';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import * as authModule from '@/api/auth/auth';
import {
  maybeAuthenticatedUser,
  needsAuthenticatedUser
} from '@/api/auth/auth';
import * as validationModule from '@/api/openapi-validation/openapi-route-validation';
import * as requestCacheModule from '@/api/request-cache';
import { cacheRequest } from '@/api/request-cache';
import * as subscriptionsAdminModule from '@/api/subscriptions/require-subscriptions-admin';
import { requireSubscriptionsAdmin } from '@/api/subscriptions/require-subscriptions-admin';
import * as waveCacheModule from '@/api/waves/wave-response-cache';
import {
  anonymousWaveResponseCache,
  markShareableWaveResponse
} from '@/api/waves/wave-response-cache';
import type { ApiWave } from '@/api/generated/models/ApiWave';
import { BadRequestException, NotFoundException } from '@/exceptions';
import * as timeModule from '@/time';
import {
  generateOpenApiRouteFiles,
  OpenApiDocument
} from './generate-openapi-routes';

// Each test serves one route twice: hand-wired the way the real route is
// today, and generated from x-6529-router with the same building blocks
// (real auth, real request cache, real middleware where it has no outside
// dependency). Every request must get the same status, headers and body.

jest.mock('passport', () => {
  const actual = jest.requireActual<typeof import('passport')>('passport');
  // ts-jest's namespace import misses this inherited CommonJS method.
  return {
    __esModule: true,
    default: actual,
    authenticate: actual.authenticate.bind(actual)
  };
});

const mockRedis = new Map<string, unknown>();
jest.mock('@/redis', () => ({
  redisGet: async (key: string) => mockRedis.get(key) ?? null,
  redisSetJson: async (key: string, value: unknown) => {
    mockRedis.set(key, value);
  },
  evictKeyFromRedisCache: async (key: string) => {
    mockRedis.delete(key);
  }
}));

const JWT_SECRET = 'route-middleware-test-secret';
const ADMIN = '0x00000000000000000000000000000000000000aa';
const MEMBER = '0x00000000000000000000000000000000000000bb';

function tokenOf(wallet: string): string {
  return `Bearer ${jwt.sign({ sub: wallet }, JWT_SECRET)}`;
}

beforeAll(() => {
  passport.use(
    new JwtStrategy(
      {
        jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
        secretOrKey: JWT_SECRET
      },
      (payload: { sub: string }, done) => done(null, { wallet: payload.sub })
    )
  );
  passport.use(new AnonymousStrategy());
});

const SHARED_MODULES: Record<string, unknown> = {
  '@/api/async.router': asyncRouterModule,
  '@/api/auth/auth': authModule,
  '@/api/openapi-validation/openapi-route-validation': validationModule,
  '@/api/request-cache': requestCacheModule,
  '@/time': timeModule
};

/** Generates the routes file for `document` and loads it as Express code. */
function generatedRouter(
  document: OpenApiDocument,
  modules: Record<string, unknown>
): Router {
  const file = generateOpenApiRouteFiles(document).find(
    (candidate) => candidate.relativePath === 'openapi-generated.routes.ts'
  );
  if (!file) throw new Error('routes file not generated');
  const { outputText } = ts.transpileModule(file.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020
    }
  });
  const loaded = { exports: {} as { default?: Router } };
  new Function('module', 'exports', 'require', outputText)(
    loaded,
    loaded.exports,
    (id: string) => {
      const resolved = modules[id] ?? SHARED_MODULES[id];
      if (!resolved) throw new Error(`unexpected require ${id}`);
      return resolved;
    }
  );
  if (!loaded.exports.default) throw new Error('no router exported');
  return loaded.exports.default;
}

const SECURITY = {
  required: [{ bearerAuth: [] }],
  optional: [{ bearerAuth: [] }, {}],
  none: []
};

/** One opted-in operation whose handler is `handle` in module `things`. */
function documentOf(
  method: 'get' | 'post',
  path: string,
  router: Record<string, unknown> & { auth: keyof typeof SECURITY }
): OpenApiDocument {
  return {
    paths: {
      [path]: {
        [method]: {
          operationId: 'thingOperation',
          security: SECURITY[router.auth],
          'x-6529-router': {
            enabled: true,
            handler: { import: 'things', name: 'handle' },
            ...router
          },
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string' }
            }
          ],
          ...(method === 'post'
            ? {
                requestBody: {
                  content: {
                    'application/json': {
                      schema: { $ref: '#/components/schemas/ApiThingRequest' }
                    }
                  }
                }
              }
            : {}),
          responses: {
            '200': {
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiThing' }
                }
              }
            }
          }
        }
      }
    }
  } as OpenApiDocument;
}

type Probe = {
  label: string;
  method?: 'GET' | 'POST';
  path: string;
  auth?: string;
  body?: unknown;
};

type Observed = {
  label: string;
  status: number;
  headers: Record<string, string>;
  body: string;
};

/** Headers that differ per response whatever the route. */
const VOLATILE_HEADERS = new Set(['date', 'connection', 'keep-alive']);

function headersOf(response: globalThis.Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (!VOLATILE_HEADERS.has(name)) headers[name] = value;
  });
  return headers;
}

async function observe(
  mountRoutes: (api: Router) => void,
  probes: Probe[]
): Promise<Observed[]> {
  mockRedis.clear();
  const app = express();
  app.use(express.json());
  app.use(passport.initialize());
  const api = asyncRouter();
  mountRoutes(api);
  app.use('/api', api);
  app.use(customErrorMiddleware());
  const server = await new Promise<Server>((ready) => {
    const listener = app.listen(0, '127.0.0.1', () => ready(listener));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const observed: Observed[] = [];
    for (const probe of probes) {
      const headers: Record<string, string> = {};
      if (probe.auth) headers.authorization = probe.auth;
      if (probe.body !== undefined)
        headers['content-type'] = 'application/json';
      const response = await fetch(
        `http://127.0.0.1:${address.port}${probe.path}`,
        {
          method: probe.method ?? 'GET',
          headers,
          body:
            probe.body === undefined ? undefined : JSON.stringify(probe.body)
        }
      );
      observed.push({
        label: probe.label,
        status: response.status,
        headers: headersOf(response),
        body: await response.text()
      });
    }
    return observed;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((closed, fail) => {
      server.close((error) => (error ? fail(error) : closed()));
    });
  }
}

async function compare(
  handWired: (api: Router) => void,
  generated: Router,
  probes: Probe[]
): Promise<Observed[]> {
  const before = await observe(handWired, probes);
  const after = await observe((api) => api.use('', generated), probes);
  expect(after).toEqual(before);
  return before;
}

/** The body every test route sends; throws like a real service would. */
function thingOf(req: Request<any, any, any, any>) {
  const id = String(req.params.id);
  if (id === 'missing') throw new NotFoundException(`Thing ${id} not found`);
  const user = req.user as { wallet?: string } | undefined;
  return { id, viewer: user?.wallet ?? null, body: req.body ?? null };
}

const CACHE_CONTROL = 'private, no-store';

describe('generated route middleware against hand-wired routes', () => {
  afterEach(() => {
    delete process.env.DISTRIBUTION_ADMIN_WALLETS;
  });

  it('B, header before auth (content-moderation router-level header)', async () => {
    const observed = await compare(
      (api) => {
        const router = asyncRouter();
        router.use((_req, res, next) => {
          res.setHeader('Cache-Control', CACHE_CONTROL);
          next();
        });
        router.get(
          '/things/:id',
          needsAuthenticatedUser(),
          async (req: Request, res: Response) => {
            res.send(thingOf(req));
          }
        );
        api.use('/content-moderation', router);
      },
      generatedRouter(
        documentOf('get', '/content-moderation/things/{id}', {
          auth: 'required',
          headers: { beforeAuth: { 'Cache-Control': CACHE_CONTROL } }
        }),
        { things: { handle: async (req: Request) => thingOf(req) } }
      ),
      [
        {
          label: 'success',
          path: '/api/content-moderation/things/1',
          auth: tokenOf(MEMBER)
        },
        { label: 'auth refusal', path: '/api/content-moderation/things/1' },
        {
          label: 'handler error',
          path: '/api/content-moderation/things/missing',
          auth: tokenOf(MEMBER)
        }
      ]
    );
    expect(observed.map(({ status }) => status)).toEqual([200, 401, 404]);
    for (const { headers } of observed) {
      expect(headers['cache-control']).toBe(CACHE_CONTROL);
    }
  });

  it('B, header before auth: the one thing a route cannot carry is the prefix 404', async () => {
    // While the content-moderation router is mounted, an unknown path under
    // its prefix gets the header on its 404. A generated route does not.
    const probes = [
      { label: 'unknown path', path: '/api/content-moderation/nothing-here' }
    ];
    const handWired = await observe((api) => {
      const router = asyncRouter();
      router.use((_req, res, next) => {
        res.setHeader('Cache-Control', CACHE_CONTROL);
        next();
      });
      api.use('/content-moderation', router);
    }, probes);
    const generated = await observe(() => undefined, probes);
    expect(handWired[0].status).toBe(404);
    expect(handWired[0].headers['cache-control']).toBe(CACHE_CONTROL);
    expect(generated[0].status).toBe(404);
    expect(generated[0].headers['cache-control']).toBeUndefined();
  });

  it('B, header after auth (drops-bookmarked sets it first thing in the handler)', async () => {
    const observed = await compare(
      (api) => {
        const router = asyncRouter();
        router.get(
          '/things/:id',
          needsAuthenticatedUser(),
          async (req: Request, res: Response) => {
            res.set('Cache-Control', CACHE_CONTROL);
            res.send(thingOf(req));
          }
        );
        api.use('/drops-bookmarked', router);
      },
      generatedRouter(
        documentOf('get', '/drops-bookmarked/things/{id}', {
          auth: 'required',
          headers: { afterAuth: { 'Cache-Control': CACHE_CONTROL } }
        }),
        { things: { handle: async (req: Request) => thingOf(req) } }
      ),
      [
        {
          label: 'success',
          path: '/api/drops-bookmarked/things/1',
          auth: tokenOf(MEMBER)
        },
        { label: 'auth refusal', path: '/api/drops-bookmarked/things/1' },
        {
          label: 'handler error',
          path: '/api/drops-bookmarked/things/missing',
          auth: tokenOf(MEMBER)
        }
      ]
    );
    expect(observed.map(({ status }) => status)).toEqual([200, 401, 404]);
    expect(observed.map(({ headers }) => headers['cache-control'])).toEqual([
      CACHE_CONTROL,
      undefined,
      CACHE_CONTROL
    ]);
  });

  it('D, factory middleware before auth (recordLegacyAuthUseOnFinish on the legacy desktop link)', async () => {
    const outcomes: string[] = [];
    // Shaped like recordLegacyAuthUseOnFinish: records the final status.
    const recordOnFinish =
      (route: string) => (req: Request, res: Response, next: () => void) => {
        const userWhenRun = req.user ? 'user' : 'no user';
        res.once('finish', () =>
          outcomes.push(`${route} ${res.statusCode} ${userWhenRun}`)
        );
        next();
      };
    const probes: Probe[] = [
      {
        label: 'success',
        method: 'POST',
        path: '/api/auth/things/1',
        auth: tokenOf(MEMBER),
        body: { a: 1 }
      },
      {
        label: 'auth refusal',
        method: 'POST',
        path: '/api/auth/things/1',
        body: { a: 1 }
      },
      {
        label: 'handler error',
        method: 'POST',
        path: '/api/auth/things/missing',
        auth: tokenOf(MEMBER),
        body: { a: 1 }
      }
    ];
    await compare(
      (api) => {
        const router = asyncRouter();
        router.post(
          '/things/:id',
          recordOnFinish('legacy_desktop_link'),
          needsAuthenticatedUser(),
          async (req: Request, res: Response) => {
            res.send(thingOf(req));
          }
        );
        api.use('/auth', router);
      },
      generatedRouter(
        documentOf('post', '/auth/things/{id}', {
          auth: 'required',
          middleware: {
            beforeAuth: [
              {
                import: 'metrics',
                name: 'recordOnFinish',
                args: ['legacy_desktop_link']
              }
            ]
          }
        }),
        {
          things: { handle: async (req: Request) => thingOf(req) },
          metrics: { recordOnFinish }
        }
      ),
      probes
    );
    const expected = [
      'legacy_desktop_link 200 no user',
      'legacy_desktop_link 401 no user',
      'legacy_desktop_link 404 no user'
    ];
    expect(outcomes).toEqual([...expected, ...expected]);
  });

  it('D, factory middleware after auth and before the ttl cache (requireSubscriptionsAdmin on the distribution overview)', async () => {
    process.env.DISTRIBUTION_ADMIN_WALLETS = ADMIN;
    const message = 'Only Subscription Admins can fetch distribution overview';
    const observed = await compare(
      (api) => {
        const router = asyncRouter();
        router.get(
          '/distributions/:id/overview',
          needsAuthenticatedUser(),
          requireSubscriptionsAdmin(message),
          cacheRequest(),
          async (req: Request, res: Response) => {
            res.json(thingOf(req));
          }
        );
        api.use('', router);
      },
      generatedRouter(
        documentOf('get', '/distributions/{id}/overview', {
          auth: 'required',
          cache: true,
          middleware: {
            afterAuth: [
              {
                import: '@/api/subscriptions/require-subscriptions-admin',
                name: 'requireSubscriptionsAdmin',
                args: [message]
              }
            ]
          }
        }),
        {
          things: { handle: async (req: Request) => thingOf(req) },
          '@/api/subscriptions/require-subscriptions-admin':
            subscriptionsAdminModule
        }
      ),
      [
        {
          label: 'admin, cache miss',
          path: '/api/distributions/1/overview',
          auth: tokenOf(ADMIN)
        },
        {
          label: 'admin, cache hit',
          path: '/api/distributions/1/overview',
          auth: tokenOf(ADMIN)
        },
        {
          label: 'not an admin, cached path',
          path: '/api/distributions/1/overview',
          auth: tokenOf(MEMBER)
        },
        { label: 'auth refusal', path: '/api/distributions/1/overview' },
        {
          label: 'handler error',
          path: '/api/distributions/missing/overview',
          auth: tokenOf(ADMIN)
        }
      ]
    );
    expect(
      observed.map(({ status, headers }) => `${status} ${headers['x-cache']}`)
    ).toEqual([
      '200 MISS',
      '200 HIT',
      '403 undefined',
      '401 undefined',
      '404 MISS'
    ]);
  });

  it('D, plain middleware with no auth before the ttl cache (validateCollectionId on nextgen)', async () => {
    // Shaped like validateCollectionId: throws, or rewrites the id.
    function validateThingId(req: any, _res: unknown, next: () => void) {
      const id = Number.parseInt(req.params.id, 10);
      if (Number.isNaN(id)) {
        throw new BadRequestException('Collection ID must be a number.');
      }
      req.params.id = id === 404 ? 'missing' : id;
      next();
    }
    const observed = await compare(
      (api) => {
        const router = asyncRouter();
        router.get(
          '/collections/:id/tokens',
          validateThingId,
          cacheRequest(),
          async (req: Request, res: Response) => {
            res.json(thingOf(req));
          }
        );
        api.use('/nextgen', router);
      },
      generatedRouter(
        documentOf('get', '/nextgen/collections/{id}/tokens', {
          auth: 'none',
          cache: true,
          middleware: {
            afterAuth: [{ import: 'nextgen', name: 'validateThingId' }]
          }
        }),
        {
          things: { handle: async (req: Request) => thingOf(req) },
          nextgen: { validateThingId }
        }
      ),
      [
        {
          label: 'success, cache miss',
          path: '/api/nextgen/collections/7/tokens'
        },
        {
          label: 'success, cache hit',
          path: '/api/nextgen/collections/7/tokens'
        },
        {
          label: 'middleware refusal',
          path: '/api/nextgen/collections/abc/tokens'
        },
        { label: 'handler error', path: '/api/nextgen/collections/404/tokens' }
      ]
    );
    expect(observed.map(({ status }) => status)).toEqual([200, 200, 400, 404]);
  });

  it('D, async plain middleware with no auth on a POST (the rememe validators)', async () => {
    // Shaped like validateRememe: awaits, then hands the handler its result.
    async function validateThingBody(
      req: any,
      _res: unknown,
      next: () => void
    ) {
      await Promise.resolve();
      if (typeof req.body?.name !== 'string') {
        throw new BadRequestException('name is required');
      }
      req.validatedBody = { ...req.body, valid: true };
      next();
    }
    const handle = async (req: any) => ({
      ...thingOf(req),
      validated: req.validatedBody
    });
    await compare(
      (api) => {
        const router = asyncRouter();
        router.post(
          '/things/:id',
          validateThingBody,
          async (req: any, res: any) => {
            res.send(await handle(req));
          }
        );
        api.use('/rememes', router);
      },
      generatedRouter(
        documentOf('post', '/rememes/things/{id}', {
          auth: 'none',
          middleware: {
            afterAuth: [{ import: 'rememes', name: 'validateThingBody' }]
          }
        }),
        { things: { handle }, rememes: { validateThingBody } }
      ),
      [
        {
          label: 'success',
          method: 'POST',
          path: '/api/rememes/things/1',
          body: { name: 'a' }
        },
        {
          label: 'middleware refusal',
          method: 'POST',
          path: '/api/rememes/things/1',
          body: {}
        },
        {
          label: 'handler error',
          method: 'POST',
          path: '/api/rememes/things/missing',
          body: { name: 'a' }
        }
      ]
    );
  });

  it('E, custom cache middleware after optional auth (anonymousWaveResponseCache on GET /waves/:id)', async () => {
    function waveOf(req: Request): ApiWave {
      return thingOf(req) as unknown as ApiWave;
    }
    function viewerOf(req: Request): string | null {
      return (req.user as { wallet?: string } | undefined)?.wallet ?? null;
    }
    const observed = await compare(
      (api) => {
        const router = asyncRouter();
        router.get(
          '/:id',
          maybeAuthenticatedUser(),
          anonymousWaveResponseCache(),
          async (req: Request, res: Response) => {
            const wave = waveOf(req);
            markShareableWaveResponse(res, viewerOf(req), wave);
            res.send(wave);
          }
        );
        api.use('/waves', router);
      },
      generatedRouter(
        documentOf('get', '/waves/{id}', {
          auth: 'optional',
          cache: {
            middleware: {
              import: '@/api/waves/wave-response-cache',
              name: 'anonymousWaveResponseCache',
              args: []
            }
          }
        }),
        {
          // A generated JSON handler gets only req; Express's req.res is the
          // response the hand-wired handler marks.
          things: {
            handle: async (req: Request) => {
              const wave = waveOf(req);
              markShareableWaveResponse(req.res!, viewerOf(req), wave);
              return wave;
            }
          },
          '@/api/waves/wave-response-cache': waveCacheModule
        }
      ),
      [
        { label: 'anonymous, cache miss', path: '/api/waves/w1' },
        { label: 'anonymous, cache hit', path: '/api/waves/w1' },
        {
          label: 'signed in, past the cache',
          path: '/api/waves/w1',
          auth: tokenOf(MEMBER)
        },
        {
          label: 'invalid token, past the cache',
          path: '/api/waves/w1',
          auth: 'Bearer not-a-token'
        },
        { label: 'handler error', path: '/api/waves/missing' }
      ]
    );
    expect(
      observed.map(({ status, headers }) => `${status} ${headers['x-cache']}`)
    ).toEqual([
      '200 MISS',
      '200 HIT',
      '200 undefined',
      '200 undefined',
      '404 MISS'
    ]);
  });
});
