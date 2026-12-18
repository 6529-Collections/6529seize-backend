import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import * as yaml from 'js-yaml';
import type { Router } from 'express';

/**
 * Route coverage: registers the API's routes on a fresh router (no app, no
 * database, no Redis) and compares them with `openapi.yaml`.
 *
 * - Every route must be generated from an `x-6529-router` operation or be
 *   listed in `api-routes.hand-wired.json`. That list only shrinks: its size
 *   is pinned below, and an entry whose route is gone fails the test.
 * - Every spec operation must have a route, or be listed in
 *   `SPEC_ONLY_OPERATIONS`.
 * - No route registered before a generated route may catch its requests.
 *
 * It reads Express 4 router internals (`layer.regexp`, `layer.keys`,
 * `layer.match`, `route._handles_method`). An Express upgrade that changes
 * them breaks this test, not the API.
 */

// Under ts-jest, `import * as passport` drops the instance's methods.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

/**
 * The size of `api-routes.hand-wired.json`. Lower it when routes move to
 * `x-6529-router`; never raise it. A new endpoint goes in `openapi.yaml`
 * with `x-6529-router` instead.
 */
const HAND_WIRED_ROUTE_CEILING = 62;

/** Spec operations with no route here: `METHOD /path` as in `openapi.yaml`. */
const SPEC_ONLY_OPERATIONS: readonly { key: string; reason: string }[] = [
  {
    key: 'POST /alchemy-proxy/contracts',
    reason: 'Served outside /api (its path sets servers: /); app.ts wires it.'
  },
  {
    key: 'POST /e',
    reason:
      'The telemetry collector: app.ts mounts it at /api/e on the app, before the JSON parser.'
  },
  {
    key: 'POST /e/diag',
    reason:
      'The telemetry diagnostics store: app.ts mounts it at /api/e/diag on the app, before the JSON parser.'
  }
];

/**
 * Routes registered on the API router itself that only set something on the
 * response and call `next()`. They never answer a request, so they are not
 * hand-wired endpoints and cannot shadow one.
 */
const PASS_THROUGH_ROUTES: readonly string[] = [
  'GET /notifications',
  'GET /v2/notifications'
];

interface HandWiredRoute {
  readonly method: string;
  readonly path: string;
  readonly reason: string;
}

interface ExpressLayer {
  readonly route?: ExpressRoute;
  readonly handle: unknown;
  readonly regexp: RegExp & { fast_slash?: boolean };
  readonly keys: { name: string | number }[];
  readonly path?: string;
  match(path: string): boolean;
}

interface ExpressRoute {
  readonly path: unknown;
  readonly methods: Record<string, boolean>;
  _handles_method(method: string): boolean;
}

interface RegisteredRoute {
  readonly key: string;
  readonly method: string;
  readonly path: string;
  readonly route: ExpressRoute;
  readonly generated: boolean;
  /** Registered on the API router itself, not on a router mounted on it. */
  readonly direct: boolean;
}

interface SpecOperation {
  readonly key: string;
  readonly generated: boolean;
}

const MEMES = '0x33fd426905f149f8376e227d0c9d3340aad17af1';

/**
 * GET requests that two routes both match, and the route that answers each
 * today. Express answers from the first matching route; generated routes put
 * literal segments before parameters, so moving one of these routes to
 * `x-6529-router` can change the answer unless `registerAfter` keeps it.
 */
const OVERLAP_WINNERS: readonly { path: string; route: string }[] = [
  {
    path: '/subscriptions/consolidation/coverage/airdrop-address',
    route: '/subscriptions/consolidation/{}/airdrop-address'
  },
  {
    path: '/subscriptions/consolidation/coverage/0xabc',
    route: '/subscriptions/consolidation/coverage/{}'
  },
  ...['details', 'top-up', 'upcoming-memes', 'logs', 'redeemed'].map(
    (read) => ({
      path: `/subscriptions/consolidation/${read}/airdrop-address`,
      route: `/subscriptions/consolidation/${read}/{}`
    })
  ),
  {
    path: '/subscriptions/consolidation/0xabc/airdrop-address',
    route: '/subscriptions/consolidation/{}/airdrop-address'
  },
  {
    path: `/minting-claims/actions/${MEMES}/types`,
    route: '/minting-claims/actions/{}/types'
  },
  {
    path: `/minting-claims/actions/${MEMES}/1`,
    route: '/minting-claims/actions/{}/{}'
  },
  ...['roots', 'airdrops', 'allowlists'].flatMap((read) => [
    {
      path: `/minting-claims/actions/p2/${read}`,
      route: `/minting-claims/{}/{}/${read}`
    },
    {
      path: `/minting-claims/${MEMES}/claims/${read}`,
      route: `/minting-claims/{}/{}/${read}`
    }
  ]),
  {
    path: '/minting-claims/actions/claims/5',
    route: '/minting-claims/{}/claims/{}'
  },
  {
    path: '/minting-claims/actions/claims/types',
    route: '/minting-claims/{}/claims/{}'
  },
  {
    path: '/minting-claims/actions/claims/roots',
    route: '/minting-claims/{}/{}/roots'
  },
  {
    path: '/minting-claims/actions/claims',
    route: '/minting-claims/{}/claims'
  },
  {
    path: `/minting-claims/${MEMES}/claims/5`,
    route: '/minting-claims/{}/claims/{}'
  },
  {
    path: `/minting-claims/${MEMES}/claims`,
    route: '/minting-claims/{}/claims'
  },
  {
    path: `/minting-claims/${MEMES}/584/roots`,
    route: '/minting-claims/{}/{}/roots'
  },
  {
    path: `/minting-claims/${MEMES}/584/0xabc/proofs/0xdef`,
    route: '/minting-claims/{}/{}/{}/proofs/{}'
  },
  // The allowlist reads were one hand-wired route, mounted before the
  // generated NextGen reads; the neighbours below still reach it (404 {}).
  {
    path: '/nextgen/merkle_roots/allowlist_merkle',
    route: '/nextgen/merkle_roots/{}'
  },
  ...['collections', 'tokens', 'allowlist_phases'].map((read) => ({
    path: `/nextgen/${read}/allowlist_merkle`,
    route: '/nextgen/{}/allowlist_merkle'
  })),
  ...[
    'collections/allowlist_merkle/logs',
    'collections/allowlist_merkle/tokens',
    'collections/allowlist_merkle/traits',
    'collections/allowlist_merkle/ultimate_trait_set',
    'tokens/allowlist_merkle/traits',
    'proofs/allowlist_merkle/0xabc',
    'burn_proofs/allowlist_merkle/1'
  ].map((read) => ({
    path: `/nextgen/${read}`,
    route: '/nextgen/{}/allowlist_merkle/{}'
  })),
  { path: '/nextgen/collections/1', route: '/nextgen/collections/{}' },
  { path: '/nextgen/collections/1/logs', route: '/nextgen/collections/{}/logs' }
];

const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'patch',
  'options',
  'head'
];

function routerStack(handle: unknown): ExpressLayer[] | null {
  const stack = (handle as { stack?: unknown } | null)?.stack;
  return typeof handle === 'function' && Array.isArray(stack) ? stack : null;
}

/** The path a router was mounted at, rebuilt from the layer's RegExp. */
function mountPath(layer: ExpressLayer): string {
  if (layer.regexp.fast_slash) {
    return '';
  }
  let index = 0;
  const source = layer.regexp.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(
      /\(\?:\\\/\(\[\^\/\]\+\?\)\)|\(\?:\(\[\^\\\/\]\+\?\)\)/g,
      (group) =>
        `${group.startsWith(String.raw`(?:\/`) ? '/' : ''}:${layer.keys[index++]?.name}`
    )
    .replace(/\\\//g, '/');
  if (/[\\()[\]^$?*+|]/.test(source)) {
    throw new Error(`Cannot read the mount path of ${layer.regexp}`);
  }
  return source;
}

function methodsOf(route: ExpressRoute): string[] {
  return Object.keys(route.methods)
    .filter((method) => route.methods[method])
    .map((method) => (method === '_all' ? 'ALL' : method.toUpperCase()));
}

function withoutTrailingSlash(routePath: string): string {
  return routePath.length > 1 && routePath.endsWith('/')
    ? routePath.slice(0, -1)
    : routePath;
}

/** Every route of the stack, in registration order, with its full path. */
function listRoutes(
  stack: ExpressLayer[],
  generatedRouter: unknown,
  prefix = '',
  generated = false,
  direct = true
): RegisteredRoute[] {
  return stack.flatMap((layer): RegisteredRoute[] => {
    if (layer.route) {
      const route = layer.route;
      const paths = Array.isArray(route.path) ? route.path : [route.path];
      return paths.flatMap((routePath: unknown) => {
        if (typeof routePath !== 'string') {
          throw new Error(`Route with a non-string path: ${String(routePath)}`);
        }
        const fullPath = withoutTrailingSlash(`${prefix}${routePath}`) || '/';
        return methodsOf(route).map((method) => ({
          key: `${method} ${fullPath}`,
          method,
          path: fullPath,
          route,
          generated,
          direct
        }));
      });
    }
    const childStack = routerStack(layer.handle);
    return childStack
      ? listRoutes(
          childStack,
          generatedRouter,
          `${prefix}${mountPath(layer)}`,
          generated || layer.handle === generatedRouter,
          false
        )
      : [];
  });
}

/** `/a/:b/c/`, `/a/{b}/c/` and `/a/{b}/c` all become `/a/{}/c`. */
function template(routePath: string): string {
  return withoutTrailingSlash(
    routePath.replace(/:[^/]+/g, '{}').replace(/{[^}]+}/g, '{}')
  );
}

/** The templates a route path serves: `/a/:b?` serves `/a/{}` and `/a`. */
function templatesOf(routePath: string): string[] {
  const optional = routePath.match(/^(.*)\/:[^/]+\?$/);
  return optional
    ? [template(routePath.slice(0, -1)), ...templatesOf(optional[1] || '/')]
    : [template(routePath)];
}

/** The route Express would end a request in, ignoring plain middleware. */
function dispatch(
  stack: ExpressLayer[],
  method: string,
  requestPath: string,
  skip: (route: ExpressRoute, method: string) => boolean
): ExpressRoute | null {
  for (const layer of stack) {
    if (!layer.match(requestPath)) {
      continue;
    }
    if (layer.route) {
      if (layer.route._handles_method(method) && !skip(layer.route, method)) {
        return layer.route;
      }
      continue;
    }
    const childStack = routerStack(layer.handle);
    if (childStack) {
      const rest = requestPath.slice((layer.path ?? '').length);
      const found = dispatch(
        childStack,
        method,
        rest.startsWith('/') ? rest : `/${rest}`,
        skip
      );
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function readSpecOperations(): SpecOperation[] {
  const document = yaml.load(
    readFileSync(path.join(__dirname, '..', 'openapi.yaml'), 'utf8')
  ) as {
    paths: Record<
      string,
      Record<string, { 'x-6529-router'?: { enabled?: boolean } }>
    >;
  };
  return Object.entries(document.paths).flatMap(([specPath, item]) =>
    HTTP_METHODS.filter((method) => item[method]).map((method) => ({
      key: `${method.toUpperCase()} ${specPath}`,
      generated: item[method]['x-6529-router']?.enabled === true
    }))
  );
}

function readHandWiredRoutes(): HandWiredRoute[] {
  return JSON.parse(
    readFileSync(path.join(__dirname, 'api-routes.hand-wired.json'), 'utf8')
  );
}

function isPassThrough(route: RegisteredRoute): boolean {
  return (
    route.direct && !route.generated && PASS_THROUGH_ROUTES.includes(route.key)
  );
}

function duplicatesOf(values: string[]): string[] {
  return values.filter((value, index) => values.indexOf(value) !== index);
}

describe('API route coverage', () => {
  let routes: RegisteredRoute[];
  let stack: ExpressLayer[];
  let connect: jest.SpyInstance;

  beforeAll(() => {
    // Any database, Redis or HTTP client opens a socket.
    connect = jest.spyOn(net.Socket.prototype, 'connect');
    const { asyncRouter } = require('@/api/async.router');
    const { registerApiRoutes } = require('@/api/api-routes');
    const generatedRouter =
      require('@/api/generated/routes/openapi-generated.routes').default;
    const apiRouter: Router = asyncRouter();
    registerApiRoutes(apiRouter);
    stack = routerStack(apiRouter)!;
    routes = listRoutes(stack, generatedRouter);
  });

  afterAll(() => {
    connect.mockRestore();
  });

  it('registers the routes without opening a connection', () => {
    expect(routes.length).toBeGreaterThan(500);
    expect(connect).not.toHaveBeenCalled();
  });

  it('serves every generated operation from the generated router', () => {
    const generatedRoutes = routes
      .filter((route) => route.generated)
      .map((route) => `${route.method} ${template(route.path)}`)
      .sort();
    const generatedOperations = readSpecOperations()
      .filter((operation) => operation.generated)
      .map(({ key }) => `${key.split(' ')[0]} ${template(key.split(' ')[1])}`)
      .sort();
    expect(generatedRoutes).toEqual(generatedOperations);
  });

  it('lists every hand-wired route in api-routes.hand-wired.json', () => {
    const listed = readHandWiredRoutes();
    const listedKeys = listed.map(({ method, path }) => `${method} ${path}`);
    expect(duplicatesOf(listedKeys)).toEqual([]);
    expect(
      listed.filter(({ reason }) => typeof reason !== 'string' || !reason)
    ).toEqual([]);

    const handWired = Array.from(
      new Set(
        routes
          .filter((route) => !route.generated && !isPassThrough(route))
          .map(({ key }) => key)
      )
    );
    // A route that is neither generated nor listed: add it to openapi.yaml
    // with x-6529-router instead of wiring it by hand.
    expect(handWired.filter((key) => !listedKeys.includes(key))).toEqual([]);
    // A listed route that is gone (migrated or removed): delete its entry and
    // lower HAND_WIRED_ROUTE_CEILING.
    expect(listedKeys.filter((key) => !handWired.includes(key))).toEqual([]);
  });

  it('never lets the hand-wired list grow', () => {
    const count = readHandWiredRoutes().length;
    if (count < HAND_WIRED_ROUTE_CEILING) {
      throw new Error(
        `api-routes.hand-wired.json has ${count} entries: lower HAND_WIRED_ROUTE_CEILING to ${count}.`
      );
    }
    expect(count).toBeLessThanOrEqual(HAND_WIRED_ROUTE_CEILING);
  });

  it('has a route for every spec operation', () => {
    const routed = new Set(
      routes.flatMap(({ method, path: routePath }) =>
        templatesOf(routePath).map((served) => `${method} ${served}`)
      )
    );
    const specOnly = SPEC_ONLY_OPERATIONS.map(({ key }) => key);
    const missing = readSpecOperations()
      .map(({ key }) => key)
      .filter((key) => {
        const [method, specPath] = key.split(' ');
        return !routed.has(`${method} ${template(specPath)}`);
      });
    expect(missing.filter((key) => !specOnly.includes(key))).toEqual([]);
    // A spec-only operation that now has a route, or left the spec.
    expect(specOnly.filter((key) => !missing.includes(key))).toEqual([]);
  });

  it('registers every pass-through route it expects', () => {
    expect(
      PASS_THROUGH_ROUTES.filter(
        (key) =>
          !routes.some((route) => route.key === key && isPassThrough(route))
      )
    ).toEqual([]);
  });

  it('never registers a route that catches a generated route’s requests', () => {
    const passThrough = new Set(
      routes.filter(isPassThrough).map(({ route }) => route)
    );
    const shadowed = routes
      .filter(({ generated }) => generated)
      .flatMap(({ key, method, path: routePath, route }) => {
        const probe = routePath.replace(/:[^/]+/g, 'probe-value');
        const winner = dispatch(
          stack,
          method.toLowerCase(),
          probe,
          (candidate) => passThrough.has(candidate)
        );
        if (winner === route) {
          return [];
        }
        const by = routes.find((candidate) => candidate.route === winner);
        return [`${key} is caught by ${by ? by.key : 'nothing'}`];
      });
    expect(shadowed).toEqual([]);
  });

  it('answers each overlapping request from the route that answers it today', () => {
    const passThrough = new Set(
      routes.filter(isPassThrough).map(({ route }) => route)
    );
    const answered = OVERLAP_WINNERS.map(({ path: requestPath }) => {
      const winner = dispatch(stack, 'get', requestPath, (candidate) =>
        passThrough.has(candidate)
      );
      const by = routes.find((candidate) => candidate.route === winner);
      return { path: requestPath, route: by ? template(by.path) : 'nothing' };
    });
    expect(answered).toEqual(OVERLAP_WINNERS);
  });
});
