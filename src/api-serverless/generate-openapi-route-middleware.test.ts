import * as fc from 'fast-check';
import { getRouteMiddleware } from './generate-openapi-route-middleware';
import {
  generateOpenApiRouteFiles,
  OpenApiDocument
} from './generate-openapi-routes';

type RouterConfig = Record<string, unknown>;

const JSON_200 = {
  '200': {
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/ApiThing' }
      }
    }
  }
};

const CSV_200 = {
  '200': {
    content: { 'text/csv': { schema: { type: 'string', format: 'binary' } } }
  }
};

const SECURITY_OF_AUTH: Record<string, unknown[]> = {
  required: [{ bearerAuth: [] }],
  optional: [{ bearerAuth: [] }, {}],
  none: []
};

/** One opted-in GET /things/{id} with the given router keys added. */
function documentWith(
  router: RouterConfig,
  responses: Record<string, unknown> = JSON_200
): OpenApiDocument {
  const auth = (router.auth as string | undefined) ?? 'none';
  return {
    paths: {
      '/things/{id}': {
        get: {
          operationId: 'getThing',
          security: SECURITY_OF_AUTH[auth],
          'x-6529-router': {
            enabled: true,
            handler: {
              import: '@/api/things/things.handlers',
              name: 'handleGetThing'
            },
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
          responses
        }
      }
    }
  } as OpenApiDocument;
}

function routesOf(document: OpenApiDocument): string {
  const file = generateOpenApiRouteFiles(document).find(
    (candidate) => candidate.relativePath === 'openapi-generated.routes.ts'
  );
  if (!file) {
    throw new Error('routes file not generated');
  }
  return file.content;
}

function routeOf(router: RouterConfig, responses?: Record<string, unknown>) {
  return routesOf(documentWith(router, responses));
}

/** The middleware lines of the generated GET /things/:id, up to the handler. */
function chainOf(routes: string): string {
  const start = routes.indexOf("router.get(\n  '/things/:id',");
  const end = routes.indexOf('  async (', start);
  return routes.slice(start, end);
}

const HEADER_MIDDLEWARE = [
  '  ((_req, res, next) => {',
  "    res.setHeader('Cache-Control', 'private, no-store');",
  '    next();',
  '  }) as RouteMiddleware,'
].join('\n');

describe('x-6529-router headers, middleware and cache.middleware', () => {
  it('generates the same route as before when none of the keys is set', () => {
    const plain = routeOf({ auth: 'required', cache: true });
    expect(chainOf(plain)).toBe(
      [
        "router.get(\n  '/things/:id',",
        "  openApiOperation('getThing'),",
        '  needsAuthenticatedUser(),',
        '  cacheRequest(),',
        ''
      ].join('\n')
    );
    expect(plain).not.toContain('RouteMiddleware');
    expect(plain).not.toContain('RequestHandler');
    expect(getRouteMiddleware({}, 'getThing')).toEqual({
      beforeAuth: [],
      afterAuth: [],
      imports: []
    });
  });

  it('sets fixed headers before auth, so the 401 carries them too', () => {
    const routes = routeOf({
      auth: 'required',
      headers: { beforeAuth: { 'Cache-Control': 'private, no-store' } }
    });
    expect(chainOf(routes)).toBe(
      [
        "router.get(\n  '/things/:id',",
        "  openApiOperation('getThing'),",
        HEADER_MIDDLEWARE,
        '  needsAuthenticatedUser(),',
        ''
      ].join('\n')
    );
  });

  it('sets fixed headers after auth and before the cache', () => {
    const routes = routeOf({
      auth: 'optional',
      cache: { ttlSeconds: 60 },
      headers: {
        afterAuth: {
          'Cache-Control': 'private, no-store',
          'X-Robots-Tag': 'noindex'
        }
      }
    });
    expect(chainOf(routes)).toBe(
      [
        "router.get(\n  '/things/:id',",
        "  openApiOperation('getThing'),",
        '  maybeAuthenticatedUser(),',
        '  ((_req, res, next) => {',
        "    res.setHeader('Cache-Control', 'private, no-store');",
        "    res.setHeader('X-Robots-Tag', 'noindex');",
        '    next();',
        '  }) as RouteMiddleware,',
        '  cacheRequest({ ttl: Time.seconds(60) }),',
        ''
      ].join('\n')
    );
  });

  it('runs middleware at its stage, headers first, entries in order', () => {
    const routes = routeOf({
      auth: 'required',
      cache: true,
      headers: { afterAuth: { 'Cache-Control': 'private, no-store' } },
      middleware: {
        beforeAuth: [
          {
            import: '@/api/auth/legacy-auth-metrics',
            name: 'recordLegacyAuthUseOnFinish',
            args: ['legacy_desktop_link']
          }
        ],
        afterAuth: [
          {
            import: '@/api/subscriptions/require-subscriptions-admin',
            name: 'requireSubscriptionsAdmin',
            args: ["Only Subscription Admins can fetch Bob's overview"]
          },
          { import: '@/api/things/things.middleware', name: 'validateThingId' },
          {
            import: '@/api/things/things.middleware',
            name: 'limitThings',
            args: []
          }
        ]
      }
    });
    expect(chainOf(routes)).toBe(
      [
        "router.get(\n  '/things/:id',",
        "  openApiOperation('getThing'),",
        "  recordLegacyAuthUseOnFinish('legacy_desktop_link') as RouteMiddleware,",
        '  needsAuthenticatedUser(),',
        HEADER_MIDDLEWARE,
        String.raw`  requireSubscriptionsAdmin('Only Subscription Admins can fetch Bob\'s overview') as RouteMiddleware,`,
        '  validateThingId as RouteMiddleware,',
        '  limitThings() as RouteMiddleware,',
        '  cacheRequest(),',
        ''
      ].join('\n')
    );
    expect(routes).toContain(
      [
        "import type { RequestHandler } from 'express';",
        'type RouteMiddleware = RequestHandler<any, any, any, any, any>;',
        'const router = asyncRouter();'
      ].join('\n')
    );
    expect(routes.match(/type RouteMiddleware/g)).toHaveLength(1);
    expect(routes).toContain(
      "import { recordLegacyAuthUseOnFinish } from '@/api/auth/legacy-auth-metrics';"
    );
    expect(routes).toContain(
      "import { requireSubscriptionsAdmin } from '@/api/subscriptions/require-subscriptions-admin';"
    );
    expect(routes).toContain(
      "import { limitThings, validateThingId } from '@/api/things/things.middleware';"
    );
  });

  it('imports middleware and handler from the same module in one line', () => {
    const routes = routeOf({
      middleware: {
        afterAuth: [
          { import: '@/api/things/things.handlers', name: 'validateThingId' }
        ]
      }
    });
    expect(routes).toContain(
      "import { handleGetThing, validateThingId } from '@/api/things/things.handlers';"
    );
    expect(routes.match(/things\.handlers/g)).toHaveLength(1);
  });

  it('renders JSON constant args as literals', () => {
    const routes = routeOf({
      middleware: {
        afterAuth: [
          {
            import: '@/api/things/things.middleware',
            name: 'configured',
            args: [1.5, true, null, ['a', 2], { limit: 3, 'x-key': 'v' }, {}]
          }
        ]
      }
    });
    expect(routes).toContain(
      "  configured(1.5, true, null, ['a', 2], { limit: 3, 'x-key': 'v' }, {}) as RouteMiddleware,"
    );
  });

  it('renders any JSON value so that it evaluates to the same value', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        fc.pre(!JSON.stringify(value).includes('"__proto__"'));
        const { afterAuth } = getRouteMiddleware(
          {
            middleware: {
              afterAuth: [{ import: 'm', name: 'f', args: [value] }]
            }
          },
          'getThing'
        );
        const literal = afterAuth[0].slice(
          'f('.length,
          -') as RouteMiddleware'.length
        );
        const evaluated = new Function(`return ${literal};`)();
        expect(JSON.stringify(evaluated)).toBe(JSON.stringify(value));
      })
    );
  });

  it('puts a custom cache middleware in the cache slot instead of cacheRequest', () => {
    const routes = routeOf({
      auth: 'optional',
      cache: {
        middleware: {
          import: '@/api/waves/wave-response-cache',
          name: 'anonymousWaveResponseCache',
          args: []
        }
      }
    });
    expect(chainOf(routes)).toBe(
      [
        "router.get(\n  '/things/:id',",
        "  openApiOperation('getThing'),",
        '  maybeAuthenticatedUser(),',
        '  anonymousWaveResponseCache() as RouteMiddleware,',
        ''
      ].join('\n')
    );
    expect(routes).toContain(
      "import { anonymousWaveResponseCache } from '@/api/waves/wave-response-cache';"
    );
    expect(routes).not.toContain('cacheRequest');
    expect(routes).not.toContain("from '@/time'");
  });

  it('accepts cache.enabled: true next to cache.middleware', () => {
    const routes = routeOf({
      cache: {
        enabled: true,
        middleware: { import: '@/api/things/cache', name: 'thingCache' }
      }
    });
    expect(chainOf(routes)).toContain('  thingCache as RouteMiddleware,\n');
  });

  it('adds the same middleware to a raw text/csv route', () => {
    const routes = routeOf(
      {
        auth: 'required',
        headers: { beforeAuth: { 'Cache-Control': 'private, no-store' } },
        middleware: {
          afterAuth: [
            { import: '@/api/things/things.middleware', name: 'check' }
          ]
        }
      },
      CSV_200
    );
    expect(chainOf(routes)).toBe(
      [
        "router.get(\n  '/things/:id',",
        "  openApiOperation('getThing'),",
        HEADER_MIDDLEWARE,
        '  needsAuthenticatedUser(),',
        '  check as RouteMiddleware,',
        ''
      ].join('\n')
    );
    expect(routes).toContain('await runOpenApiRawOperation(req, res, () =>');
  });

  describe('refuses', () => {
    const refusals: [string, RouterConfig, string][] = [
      [
        'headers that are not a map',
        { headers: ['Cache-Control'] },
        'headers must be an object keyed by beforeAuth/afterAuth'
      ],
      [
        'an unknown headers stage',
        { headers: { afterCache: { A: 'b' } } },
        'headers must have beforeAuth and/or afterAuth, not afterCache'
      ],
      [
        'empty headers',
        { headers: {} },
        'headers must have beforeAuth and/or afterAuth, not nothing'
      ],
      [
        'an empty header map',
        { headers: { beforeAuth: {} } },
        'headers.beforeAuth must be a non-empty map'
      ],
      [
        'an invalid header name',
        { headers: { beforeAuth: { 'Cache Control': 'x' } } },
        'invalid header name "Cache Control"'
      ],
      [
        'Set-Cookie',
        { headers: { beforeAuth: { 'set-cookie': 'a=b' } } },
        'header set-cookie is set per response'
      ],
      [
        'Content-Length',
        { headers: { beforeAuth: { 'Content-Length': '0' } } },
        'header Content-Length is set per response'
      ],
      [
        'Content-Type',
        { headers: { afterAuth: { 'Content-Type': 'text/plain' } } },
        'header Content-Type is set per response'
      ],
      [
        'Vary',
        { headers: { afterAuth: { Vary: 'Accept' } } },
        'header Vary is set per response'
      ],
      [
        'a CORS header',
        { headers: { afterAuth: { 'Access-Control-Allow-Origin': '*' } } },
        'header Access-Control-Allow-Origin is set per response'
      ],
      [
        'a number value',
        { headers: { beforeAuth: { 'Max-Forwards': 3 } } },
        'headers.beforeAuth.Max-Forwards must be a constant string'
      ],
      [
        'a value with a line break',
        { headers: { beforeAuth: { A: 'b\r\nSet-Cookie: c' } } },
        'headers.beforeAuth.A must be a constant string'
      ],
      [
        'a value with a leading space',
        { headers: { beforeAuth: { A: ' b' } } },
        'headers.beforeAuth.A must be a constant string'
      ],
      [
        'an empty value',
        { headers: { beforeAuth: { A: '' } } },
        'headers.beforeAuth.A must be a constant string'
      ],
      [
        'a header in both stages',
        {
          headers: {
            beforeAuth: { 'Cache-Control': 'a' },
            afterAuth: { 'cache-control': 'b' }
          }
        },
        'header cache-control is listed more than once'
      ],
      [
        'middleware that is a list',
        { middleware: [{ import: 'm', name: 'f' }] },
        'middleware must be an object keyed by beforeAuth/afterAuth'
      ],
      [
        'an unknown middleware stage',
        { middleware: { afterCache: [{ import: 'm', name: 'f' }] } },
        'middleware must have beforeAuth and/or afterAuth, not afterCache'
      ],
      [
        'an empty middleware list',
        { middleware: { afterAuth: [] } },
        'middleware.afterAuth must be a non-empty list'
      ],
      [
        'a middleware entry that is a string',
        { middleware: { afterAuth: ['validateThingId'] } },
        'middleware.afterAuth[0] must be an object'
      ],
      [
        'an unknown middleware key',
        {
          middleware: { afterAuth: [{ import: 'm', name: 'f', position: 1 }] }
        },
        'middleware.afterAuth[0] has unsupported keys position'
      ],
      [
        'a missing import',
        { middleware: { afterAuth: [{ name: 'f' }] } },
        'middleware.afterAuth[0].import must be a module path'
      ],
      [
        'an import with a quote',
        { middleware: { afterAuth: [{ import: "m'; evil('", name: 'f' }] } },
        'middleware.afterAuth[0].import must be a module path'
      ],
      [
        'an import from a routes module',
        {
          middleware: {
            afterAuth: [
              { import: '@/api/nextgen/nextgen.routes', name: 'validate' }
            ]
          }
        },
        'middleware.afterAuth[0].import @/api/nextgen/nextgen.routes is a routes module'
      ],
      [
        'a custom cache from a routes module',
        {
          cache: {
            middleware: { import: '@/api/waves/waves.routes.ts', name: 'c' }
          }
        },
        'cache.middleware.import @/api/waves/waves.routes.ts is a routes module'
      ],
      [
        'a name that is not an identifier',
        { middleware: { afterAuth: [{ import: 'm', name: 'f()' }] } },
        'middleware.afterAuth[0].name must be an identifier'
      ],
      [
        'a name the routes file already has',
        {
          middleware: {
            afterAuth: [
              { import: '@/api/auth/auth', name: 'needsAuthenticatedUser' }
            ]
          }
        },
        'needsAuthenticatedUser is already a name in the generated routes file'
      ],
      [
        'args that are not a list',
        { middleware: { afterAuth: [{ import: 'm', name: 'f', args: 'x' }] } },
        'middleware.afterAuth[0].args must be an array'
      ],
      [
        'a date arg (an unquoted YAML timestamp)',
        {
          middleware: {
            afterAuth: [{ import: 'm', name: 'f', args: [new Date(0)] }]
          }
        },
        'middleware.afterAuth[0].args[0] must be a JSON constant'
      ],
      [
        'a non-finite arg',
        {
          middleware: {
            afterAuth: [{ import: 'm', name: 'f', args: [Number.NaN] }]
          }
        },
        'middleware.afterAuth[0].args[0] must be a finite number'
      ],
      [
        'an undefined arg',
        {
          middleware: {
            afterAuth: [{ import: 'm', name: 'f', args: [{ a: undefined }] }]
          }
        },
        'middleware.afterAuth[0].args[0].a must be a JSON constant'
      ],
      [
        'a __proto__ key in an arg',
        {
          middleware: {
            afterAuth: [
              {
                import: 'm',
                name: 'f',
                args: [JSON.parse('{"__proto__": {}}')]
              }
            ]
          }
        },
        'must not have a __proto__ key'
      ],
      [
        'cache.middleware with ttlSeconds',
        { cache: { ttlSeconds: 60, middleware: { import: 'm', name: 'c' } } },
        'cache.middleware replaces the ttl cache, so it cannot be combined with cache.ttlSeconds'
      ],
      [
        'cache.middleware with authDependent and methods',
        {
          cache: {
            authDependent: true,
            methods: ['GET'],
            middleware: { import: 'm', name: 'c' }
          }
        },
        'cannot be combined with cache.authDependent, cache.methods'
      ],
      [
        'cache.middleware with enabled: false',
        { cache: { enabled: false, middleware: { import: 'm', name: 'c' } } },
        'cannot be combined with cache.enabled: false'
      ],
      [
        'a malformed cache.middleware',
        { cache: { middleware: { import: 'm' } } },
        'cache.middleware.name must be an identifier'
      ]
    ];

    it.each(refusals)('%s', (_label, router, message) => {
      let error: Error | undefined;
      try {
        routeOf(router);
      } catch (thrown) {
        error = thrown as Error;
      }
      expect(error?.message).toMatch(/^Cannot generate route for getThing: /);
      expect(error?.message).toContain(message);
    });

    it('one name imported from two modules', () => {
      expect(() =>
        routeOf({
          middleware: {
            afterAuth: [
              { import: '@/api/other/handlers', name: 'handleGetThing' }
            ]
          }
        })
      ).toThrow(
        'Cannot generate routes: handleGetThing is imported from both @/api/things/things.handlers and @/api/other/handlers'
      );
    });

    it('a name that an operation type already has', () => {
      expect(() =>
        routeOf({
          middleware: {
            afterAuth: [
              {
                import: '@/api/things/things.middleware',
                name: 'GetThingRequest'
              }
            ]
          }
        })
      ).toThrow(
        'Cannot generate routes: GetThingRequest from @/api/things/things.middleware has the name of an operation type the routes file imports'
      );
    });
  });
});
