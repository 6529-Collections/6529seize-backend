import express, {
  ErrorRequestHandler,
  Express,
  RequestHandler,
  Router
} from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import * as fc from 'fast-check';
import { asyncRouter } from '@/api/async.router';
import {
  listRouteTemplates,
  routeLabelOf,
  routeTemplateOf,
  trackRouter
} from '@/api/route-templates';

interface Served {
  /** Sends one request; resolves with its status and the label of its route at close. */
  readonly send: (
    path: string,
    init?: RequestInit
  ) => Promise<{ status: number; label: string | null }>;
  readonly close: () => Promise<void>;
}

const noContent: RequestHandler = (_req, res) => {
  res.status(204).end();
};

/**
 * An app wired like the API: tracked routers under one root router mounted
 * at the root of the app, and the label read when the response closes.
 */
async function serve(
  build: (root: Router, app: Express) => void
): Promise<Served> {
  const app = express();
  const labels: (string | null)[] = [];
  app.use((req, res, next) => {
    res.on('close', () => labels.push(routeLabelOf(req.route, req.method)));
    next();
  });
  const root = asyncRouter();
  build(root, app);
  app.use(root);
  const fail: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.status(500).end();
  };
  app.use(fail);
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const { port } = server.address() as AddressInfo;
  return {
    async send(path, init) {
      const before = labels.length;
      const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
      await response.arrayBuffer();
      for (
        let attempt = 0;
        attempt < 200 && labels.length === before;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(labels.length).toBe(before + 1);
      return { status: response.status, label: labels[before] };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function withServed(
  build: (root: Router, app: Express) => void,
  run: (served: Served) => Promise<void>
) {
  const served = await serve(build);
  try {
    await run(served);
  } finally {
    await served.close();
  }
}

describe('route labels', () => {
  it('joins every mount path from the root router down with the route path', async () => {
    await withServed(
      (root) => {
        const api = asyncRouter();
        const identities = asyncRouter();
        identities.get('/:identity', noContent);
        api.use('/identities', identities);
        root.use('/api', api);
      },
      async ({ send }) => {
        expect(await send('/api/identities/gelato?foo=1')).toEqual({
          status: 204,
          label: 'GET /api/identities/:identity'
        });
      }
    );
  });

  it('keeps parameter mounts as parameters, whatever the request holds', async () => {
    await withServed(
      (root) => {
        const api = asyncRouter();
        const profiles = asyncRouter();
        const cic = asyncRouter();
        cic.get('/overview', noContent);
        cic.post('/statements/:statementId', noContent);
        profiles.use('/:identity/cic', cic);
        api.use('/profiles', profiles);
        root.use('/api', api);
      },
      async ({ send }) => {
        await fc.assert(
          fc.asyncProperty(
            fc
              .array(fc.constantFrom(...'abcxyz0189-_.~'.split('')), {
                minLength: 1,
                maxLength: 24
              })
              .map((chars) => chars.join(''))
              // The client resolves `.` and `..` segments before sending, so
              // those never reach the router as an identity.
              .filter((identity) => identity !== '.' && identity !== '..'),
            async (identity) => {
              const value = encodeURIComponent(identity);
              expect(await send(`/api/profiles/${value}/cic/overview`)).toEqual(
                {
                  status: 204,
                  label: 'GET /api/profiles/:identity/cic/overview'
                }
              );
              expect(
                await send(`/api/profiles/${value}/cic/statements/${value}`, {
                  method: 'POST'
                })
              ).toEqual({
                status: 204,
                label:
                  'POST /api/profiles/:identity/cic/statements/:statementId'
              });
            }
          ),
          { numRuns: 25 }
        );
      }
    );
  });

  it('follows nested mounts and keeps parameter modifiers', async () => {
    await withServed(
      (root) => {
        const oracle = asyncRouter();
        const nfts = asyncRouter();
        const deep = asyncRouter();
        nfts.get('/:contract?/:id?', noContent);
        deep.put('/leaf/:id', noContent);
        nfts.use('/deep/:level', deep);
        oracle.use('/nfts', nfts);
        root.use('/oracle', oracle);
      },
      async ({ send }) => {
        expect((await send('/oracle/nfts/0xabc/7')).label).toBe(
          'GET /oracle/nfts/:contract?/:id?'
        );
        expect((await send('/oracle/nfts')).label).toBe(
          'GET /oracle/nfts/:contract?/:id?'
        );
        expect(
          (await send('/oracle/nfts/deep/3/leaf/9', { method: 'PUT' })).label
        ).toBe('PUT /oracle/nfts/deep/:level/leaf/:id');
      }
    );
  });

  it('writes empty and slash paths the way the contract does', async () => {
    await withServed(
      (root) => {
        const api = asyncRouter();
        const delegations = asyncRouter();
        const unprefixed = asyncRouter();
        root.get('', noContent);
        api.get('', noContent);
        delegations.get('/', noContent);
        unprefixed.get('/collections', noContent);
        api.use('/delegations', delegations);
        api.use(unprefixed);
        root.use('/api', api);
      },
      async ({ send }) => {
        expect((await send('/')).label).toBe('GET /');
        expect((await send('/api')).label).toBe('GET /api');
        expect((await send('/api/delegations/')).label).toBe(
          'GET /api/delegations'
        );
        expect((await send('/api/collections')).label).toBe(
          'GET /api/collections'
        );
      }
    );
  });

  it('labels a HEAD request served by a GET route as GET', async () => {
    await withServed(
      (root) => root.get('/health', noContent),
      async ({ send }) => {
        expect(await send('/health', { method: 'HEAD' })).toEqual({
          status: 204,
          label: 'GET /health'
        });
      }
    );
  });

  it('keeps the label of a route whose handler throws', async () => {
    await withServed(
      (root) => {
        root.post('/async-boom/:id', async () => {
          await Promise.resolve();
          throw new Error('boom');
        });
        root.get('/sync-boom', () => {
          throw new Error('boom');
        });
      },
      async ({ send }) => {
        expect(await send('/async-boom/1', { method: 'POST' })).toEqual({
          status: 500,
          label: 'POST /async-boom/:id'
        });
        expect(await send('/sync-boom')).toEqual({
          status: 500,
          label: 'GET /sync-boom'
        });
      }
    );
  });

  it('gives no label where no route template applies', async () => {
    await withServed(
      (root, app) => {
        const api = asyncRouter();
        const shared = asyncRouter();
        const sharedChild = asyncRouter();
        api.get(['/notifications', '/v2/notifications'], noContent);
        api.get(/^\/regexp$/, noContent);
        api.post('/post-only', noContent);
        shared.get('/thing', noContent);
        sharedChild.get('/leaf', noContent);
        shared.use('/child', sharedChild);
        api.use('/one', shared);
        api.use('/two', shared);
        root.use('/api', api);
        app.get('/app-level', noContent);
      },
      async ({ send }) => {
        for (const path of [
          '/api/notifications',
          '/api/v2/notifications',
          '/api/regexp',
          '/api/one/thing',
          '/api/two/thing',
          '/api/one/child/leaf',
          '/app-level'
        ]) {
          expect(await send(path)).toEqual({ status: 204, label: null });
        }
        expect(await send('/api/missing')).toEqual({
          status: 404,
          label: null
        });
        // The POST route matched the path but does not serve HEAD.
        expect(await send('/api/post-only', { method: 'HEAD' })).toEqual({
          status: 404,
          label: null
        });
      }
    );
  });

  it('labels a route registered with all as ALL', () => {
    const router = asyncRouter();
    const route = router.route('/any');
    route.all(noContent);
    expect(routeLabelOf(route, 'PATCH')).toBe('ALL /any');
  });
});

describe('routeTemplateOf', () => {
  it('rebuilds a template when its router is mounted later', () => {
    const parent = asyncRouter();
    const child = asyncRouter();
    const route = child.route('/leaf');
    route.get(noContent);
    expect(routeTemplateOf(route)).toBe('/leaf');
    parent.use('/parent', child);
    expect(routeTemplateOf(route)).toBe('/parent/leaf');
    asyncRouter().use('/elsewhere', child);
    expect(routeTemplateOf(route)).toBeNull();
  });

  it('never throws and is null for anything but a tracked route', () => {
    const throwing = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        }
      }
    );
    const untracked = express.Router().route('/untracked');
    for (const value of [
      undefined,
      null,
      'GET /x',
      42,
      {},
      throwing,
      untracked
    ]) {
      expect(routeTemplateOf(value)).toBeNull();
      expect(routeLabelOf(value, 'GET')).toBeNull();
    }
  });

  it('collapses slashes and drops a trailing one without losing a character', () => {
    const segment = fc.constantFrom(
      '',
      '/',
      '//',
      '/a',
      '/:id',
      '/:id?',
      'b',
      '/c/'
    );
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 4 }),
        segment,
        (mountPaths, routePath) => {
          const routers = [
            asyncRouter(),
            ...mountPaths.map(() => asyncRouter())
          ];
          mountPaths.forEach((path, index) =>
            routers[index].use(path, routers[index + 1])
          );
          const route = routers[routers.length - 1].route(routePath);
          route.get(noContent);
          const template = routeTemplateOf(route) ?? '';
          const joined = [...mountPaths, routePath].join('');
          expect(template).not.toContain('//');
          expect(template === '/' || !template.endsWith('/')).toBe(true);
          expect(template.replace(/\//g, '')).toBe(joined.replace(/\//g, ''));
        }
      )
    );
  });
});

describe('trackRouter', () => {
  it('tracks a router once and leaves Express to do the registering', async () => {
    const router = trackRouter(asyncRouter());
    expect(trackRouter(router)).toBe(router);
    router.get('/tracked-once', noContent);
    expect(
      listRouteTemplates().filter((label) => label === 'GET /tracked-once')
    ).toEqual(['GET /tracked-once']);
    await withServed(
      (root) => root.use(router),
      async ({ send }) => {
        expect(await send('/tracked-once')).toEqual({
          status: 204,
          label: 'GET /tracked-once'
        });
      }
    );
  });

  it('lists labels sorted by code point', () => {
    const router = asyncRouter();
    router.get('/sorted/B', noContent);
    router.get('/sorted/a', noContent);
    router.delete('/sorted/a', noContent);
    const labels = listRouteTemplates();
    expect(labels).toEqual(
      expect.arrayContaining([
        'DELETE /sorted/a',
        'GET /sorted/B',
        'GET /sorted/a'
      ])
    );
    expect(labels).toEqual(
      labels.slice().sort((left, right) => (left < right ? -1 : 1))
    );
  });
});
