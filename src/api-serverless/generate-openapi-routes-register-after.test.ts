import type { Server } from 'node:http';
import express, { type Request, type Response, Router } from 'express';
import fc from 'fast-check';
import * as ts from 'typescript';
import * as asyncRouterModule from '@/api/async.router';
import {
  generateOpenApiRouteFiles,
  OpenApiDocument,
  orderGeneratedRoutes,
  RouteOrderEntry
} from './generate-openapi-routes';

// `x-6529-router.registerAfter` decides which generated route answers a
// request that two of them match. These tests generate routes from the API's
// real path shapes, load the generated router as Express code and send it
// requests: each route answers with its operationId, so the test sees the
// route Express picked, not the order of strings in a file.

type Method = 'get' | 'post' | 'patch' | 'head';
type Operation = {
  operationId: string;
  path: string;
  method?: Method;
  registerAfter?: unknown;
  enabled?: boolean;
};

const HANDLERS = '@/test/register-after-handlers';

function handlerName(operationId: string): string {
  return `handle${operationId[0].toUpperCase()}${operationId.slice(1)}`;
}

function documentOf(operations: Operation[]): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of operations) {
    const router: Record<string, unknown> = {
      enabled: operation.enabled ?? true,
      auth: 'none',
      handler: { import: HANDLERS, name: handlerName(operation.operationId) }
    };
    if (operation.registerAfter !== undefined) {
      router.registerAfter = operation.registerAfter;
    }
    paths[operation.path] = {
      ...paths[operation.path],
      [operation.method ?? 'get']: {
        operationId: operation.operationId,
        security: [],
        parameters: Array.from(operation.path.matchAll(/{([^}]+)}/g)).map(
          ([, name]) => ({
            name,
            in: 'path',
            required: true,
            schema: { type: 'string' }
          })
        ),
        responses: {
          '200': {
            description: 'OK',
            content: { 'application/json': { schema: { type: 'string' } } }
          }
        },
        'x-6529-router': router
      }
    };
  }
  return { paths } as OpenApiDocument;
}

/** Generates the routes file and loads it; every route answers its id. */
function generatedRouter(operations: Operation[]): Router {
  const file = generateOpenApiRouteFiles(documentOf(operations)).find(
    (candidate) => candidate.relativePath === 'openapi-generated.routes.ts'
  );
  if (!file) throw new Error('routes file not generated');
  const { outputText } = ts.transpileModule(file.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020
    }
  });
  const modules: Record<string, unknown> = {
    '@/api/async.router': asyncRouterModule,
    '@/api/openapi-validation/openapi-route-validation': {
      openApiOperation:
        (operationId: string) => (_req: Request, res: Response) => {
          res.json({ operationId });
        },
      runOpenApiOperation: jest.fn(),
      runOpenApiRawOperation: jest.fn()
    },
    [HANDLERS]: Object.fromEntries(
      operations.map(({ operationId }) => [handlerName(operationId), jest.fn()])
    )
  };
  const loaded = { exports: {} as { default?: Router } };
  new Function('module', 'exports', 'require', outputText)(
    loaded,
    loaded.exports,
    (id: string) => {
      if (!(id in modules)) throw new Error(`unexpected require ${id}`);
      return modules[id];
    }
  );
  if (!loaded.exports.default) throw new Error('no router exported');
  return loaded.exports.default;
}

/** The operationId of the route that answers each GET path, or `none`. */
async function winners(
  operations: Operation[],
  requestPaths: string[]
): Promise<Record<string, string>> {
  const app = express();
  app.use('/api', generatedRouter(operations));
  const server = await new Promise<Server>((ready) => {
    const listener = app.listen(0, '127.0.0.1', () => ready(listener));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const answered: Record<string, string> = {};
    for (const requestPath of requestPaths) {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api${requestPath}`
      );
      answered[requestPath] =
        response.status === 200
          ? ((await response.json()) as { operationId: string }).operationId
          : 'none';
    }
    return answered;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((closed, fail) => {
      server.close((error) => (error ? fail(error) : closed()));
    });
  }
}

function withRegisterAfter(
  operations: Operation[],
  registerAfter: Record<string, string[]>
): Operation[] {
  return operations.map((operation) =>
    registerAfter[operation.operationId]
      ? { ...operation, registerAfter: registerAfter[operation.operationId] }
      : operation
  );
}

// The subscriptions reads under /subscriptions/consolidation, as in openapi.yaml.
const SUBSCRIPTIONS: Operation[] = [
  {
    operationId: 'getSubscriptionCoverage',
    path: '/subscriptions/consolidation/coverage/{consolidation_key}'
  },
  {
    operationId: 'getSubscriptionDetails',
    path: '/subscriptions/consolidation/details/{consolidation_key}'
  },
  {
    operationId: 'getSubscriptionTopUps',
    path: '/subscriptions/consolidation/top-up/{consolidation_key}'
  },
  {
    operationId: 'getUpcomingMemeSubscriptions',
    path: '/subscriptions/consolidation/upcoming-memes/{consolidation_key}'
  },
  {
    operationId: 'getSubscriptionLogs',
    path: '/subscriptions/consolidation/logs/{consolidation_key}'
  },
  {
    operationId: 'getRedeemedSubscriptions',
    path: '/subscriptions/consolidation/redeemed/{consolidation_key}'
  },
  {
    operationId: 'getAirdropAddress',
    path: '/subscriptions/consolidation/{consolidation_key}/airdrop-address'
  }
];

// The route that answers each path today, from the hand-wired subscriptions
// router (airdrop-address after the literal reads) and coverage on the
// generated router, which is mounted after it.
const SUBSCRIPTIONS_TODAY: Record<string, string> = {
  '/subscriptions/consolidation/coverage/airdrop-address': 'getAirdropAddress',
  '/subscriptions/consolidation/coverage/0xabc': 'getSubscriptionCoverage',
  '/subscriptions/consolidation/details/airdrop-address':
    'getSubscriptionDetails',
  '/subscriptions/consolidation/top-up/airdrop-address':
    'getSubscriptionTopUps',
  '/subscriptions/consolidation/upcoming-memes/airdrop-address':
    'getUpcomingMemeSubscriptions',
  '/subscriptions/consolidation/logs/airdrop-address': 'getSubscriptionLogs',
  '/subscriptions/consolidation/redeemed/airdrop-address':
    'getRedeemedSubscriptions',
  '/subscriptions/consolidation/0xabc/airdrop-address': 'getAirdropAddress'
};

// The minting-claims reads, as in openapi.yaml.
const MINTING_CLAIMS: Operation[] = [
  {
    operationId: 'getMintingClaimsRoots',
    path: '/minting-claims/{contract}/{card_id}/roots'
  },
  {
    operationId: 'getMintingClaimsAirdrops',
    path: '/minting-claims/{contract}/{card_id}/airdrops'
  },
  {
    operationId: 'getMintingClaimsAllowlists',
    path: '/minting-claims/{contract}/{card_id}/allowlists'
  },
  {
    operationId: 'getMintingClaims',
    path: '/minting-claims/{contract}/claims'
  },
  {
    operationId: 'getMintingClaimById',
    path: '/minting-claims/{contract}/claims/{claim_id}'
  },
  {
    operationId: 'getMintingClaimActionTypes',
    path: '/minting-claims/actions/{contract}/types'
  },
  {
    operationId: 'getMintingClaimActions',
    path: '/minting-claims/actions/{contract}/{claim_id}'
  },
  {
    operationId: 'getMintingClaimsProofs',
    path: '/minting-claims/{contract}/{card_id}/{merkle_root}/proofs/{address}'
  }
];

const MEMES = '0x33fd426905f149f8376e227d0c9d3340aad17af1';

// The route that answers each path today, from the hand-wired minting-claims
// router: roots, airdrops, allowlists, the claim list, the claim read, then the
// actions router.
const MINTING_CLAIMS_TODAY: Record<string, string> = {
  [`/minting-claims/actions/${MEMES}/types`]: 'getMintingClaimActionTypes',
  [`/minting-claims/actions/${MEMES}/1`]: 'getMintingClaimActions',
  '/minting-claims/actions/p2/roots': 'getMintingClaimsRoots',
  '/minting-claims/actions/p2/airdrops': 'getMintingClaimsAirdrops',
  '/minting-claims/actions/p2/allowlists': 'getMintingClaimsAllowlists',
  '/minting-claims/actions/claims/5': 'getMintingClaimById',
  '/minting-claims/actions/claims/types': 'getMintingClaimById',
  '/minting-claims/actions/claims/roots': 'getMintingClaimsRoots',
  '/minting-claims/actions/claims': 'getMintingClaims',
  [`/minting-claims/${MEMES}/claims/roots`]: 'getMintingClaimsRoots',
  [`/minting-claims/${MEMES}/claims/airdrops`]: 'getMintingClaimsAirdrops',
  [`/minting-claims/${MEMES}/claims/allowlists`]: 'getMintingClaimsAllowlists',
  [`/minting-claims/${MEMES}/claims/5`]: 'getMintingClaimById',
  [`/minting-claims/${MEMES}/claims`]: 'getMintingClaims',
  [`/minting-claims/${MEMES}/584/roots`]: 'getMintingClaimsRoots',
  [`/minting-claims/${MEMES}/584/0xabc/proofs/0xdef`]: 'getMintingClaimsProofs'
};

const MINTING_CLAIMS_ORDER = {
  getMintingClaimById: [
    'getMintingClaimsRoots',
    'getMintingClaimsAirdrops',
    'getMintingClaimsAllowlists'
  ],
  getMintingClaimActionTypes: ['getMintingClaimById'],
  getMintingClaimActions: ['getMintingClaimById']
};

describe('x-6529-router.registerAfter', () => {
  describe('subscriptions coverage and airdrop address', () => {
    it('without it, coverage catches coverage/airdrop-address', async () => {
      const answered = await winners(
        SUBSCRIPTIONS,
        Object.keys(SUBSCRIPTIONS_TODAY)
      );
      expect(
        answered['/subscriptions/consolidation/coverage/airdrop-address']
      ).toBe('getSubscriptionCoverage');
    });

    it('with coverage after the airdrop address, every path keeps its route', async () => {
      const operations = withRegisterAfter(SUBSCRIPTIONS, {
        getSubscriptionCoverage: ['getAirdropAddress']
      });
      expect(
        await winners(operations, Object.keys(SUBSCRIPTIONS_TODAY))
      ).toEqual(SUBSCRIPTIONS_TODAY);
    });
  });

  describe('minting-claims reads and actions', () => {
    it('without it, the actions routes and the claim read catch card paths', async () => {
      const answered = await winners(
        MINTING_CLAIMS,
        Object.keys(MINTING_CLAIMS_TODAY)
      );
      expect(answered['/minting-claims/actions/p2/roots']).toBe(
        'getMintingClaimActions'
      );
      expect(answered['/minting-claims/actions/claims/5']).toBe(
        'getMintingClaimActions'
      );
      expect(answered[`/minting-claims/${MEMES}/claims/roots`]).toBe(
        'getMintingClaimById'
      );
    });

    it('with three declarations, every path keeps its route', async () => {
      const operations = withRegisterAfter(
        MINTING_CLAIMS,
        MINTING_CLAIMS_ORDER
      );
      expect(
        await winners(operations, Object.keys(MINTING_CLAIMS_TODAY))
      ).toEqual(MINTING_CLAIMS_TODAY);
    });
  });

  describe('generation fails', () => {
    function generate(operations: Operation[]): void {
      generateOpenApiRouteFiles(documentOf(operations));
    }

    it.each([
      ['a string', 'getAirdropAddress'],
      ['an empty list', []],
      ['a blank id', [' ']]
    ])('when it is %s', (_label, registerAfter) => {
      expect(() =>
        generate([
          { ...SUBSCRIPTIONS[0], registerAfter },
          SUBSCRIPTIONS[SUBSCRIPTIONS.length - 1]
        ])
      ).toThrow(
        'getSubscriptionCoverage: registerAfter must be a non-empty list of operationIds'
      );
    });

    it('when it names an operation twice', () => {
      expect(() =>
        generate(
          withRegisterAfter(SUBSCRIPTIONS, {
            getSubscriptionCoverage: ['getAirdropAddress', 'getAirdropAddress']
          })
        )
      ).toThrow('registerAfter names an operation twice');
    });

    it('when it names the operation itself', () => {
      expect(() =>
        generate(
          withRegisterAfter(SUBSCRIPTIONS, {
            getSubscriptionCoverage: ['getSubscriptionCoverage']
          })
        )
      ).toThrow('registerAfter names the operation itself');
    });

    it('when it names an operation the spec does not have', () => {
      expect(() =>
        generate(
          withRegisterAfter(SUBSCRIPTIONS, {
            getSubscriptionCoverage: ['getAirdropAddresses']
          })
        )
      ).toThrow(
        'getSubscriptionCoverage: getAirdropAddresses is not an operationId in the spec'
      );
    });

    it('when it names a hand-wired operation', () => {
      const operations = withRegisterAfter(SUBSCRIPTIONS, {
        getSubscriptionCoverage: ['getAirdropAddress']
      }).map((operation) =>
        operation.operationId === 'getAirdropAddress'
          ? { ...operation, enabled: false }
          : operation
      );
      expect(() => generate(operations)).toThrow(
        'getSubscriptionCoverage: getAirdropAddress is not on the generated router, and registerAfter orders generated routes only'
      );
    });

    it('when no request matches both routes', () => {
      expect(() =>
        generate(
          withRegisterAfter(SUBSCRIPTIONS, {
            getSubscriptionCoverage: ['getSubscriptionDetails']
          })
        )
      ).toThrow(
        'getSubscriptionCoverage: no request matches both GET /subscriptions/consolidation/coverage/:consolidation_key and GET /subscriptions/consolidation/details/:consolidation_key, so registering it after getSubscriptionDetails changes nothing'
      );
    });

    it('when the two routes have different methods', () => {
      expect(() =>
        generate([
          {
            ...SUBSCRIPTIONS[0],
            registerAfter: ['setAirdropAddress']
          },
          {
            operationId: 'setAirdropAddress',
            method: 'post',
            path: '/subscriptions/consolidation/{consolidation_key}/airdrop-address'
          }
        ])
      ).toThrow('so registering it after setAirdropAddress changes nothing');
    });

    it('when the declarations form a cycle', () => {
      expect(() =>
        generate(
          withRegisterAfter(SUBSCRIPTIONS, {
            getSubscriptionCoverage: ['getAirdropAddress'],
            getAirdropAddress: ['getSubscriptionCoverage']
          })
        )
      ).toThrow(
        [
          'x-6529-router.registerAfter forms a cycle, so no order satisfies it:',
          '- getSubscriptionCoverage after getAirdropAddress',
          '- getAirdropAddress after getSubscriptionCoverage'
        ].join('\n')
      );
    });
  });

  describe('generation fails off the generated router', () => {
    it('when a hand-wired operation declares it', () => {
      const operations = withRegisterAfter(SUBSCRIPTIONS, {
        getAirdropAddress: ['getSubscriptionCoverage']
      }).map((operation) =>
        operation.operationId === 'getAirdropAddress'
          ? { ...operation, enabled: false }
          : operation
      );
      expect(() => generateOpenApiRouteFiles(documentOf(operations))).toThrow(
        'getAirdropAddress: declares registerAfter but is not on the generated router; add it when the route moves'
      );
    });
  });

  describe('requests both routes match', () => {
    it('counts a HEAD route as sharing requests with a GET route', () => {
      expect(() =>
        generateOpenApiRouteFiles(
          documentOf([
            SUBSCRIPTIONS[SUBSCRIPTIONS.length - 1],
            {
              operationId: 'headSubscriptionCoverage',
              method: 'head',
              path: '/subscriptions/consolidation/coverage/{consolidation_key}',
              registerAfter: ['getAirdropAddress']
            }
          ])
        )
      ).not.toThrow();
    });

    it('compares literal segments without case, as Express does', async () => {
      const upperItems: Operation = {
        operationId: 'getUpperItems',
        path: '/things/Items/{id}'
      };
      const items: Operation = {
        operationId: 'getItems',
        path: '/things/items/{id}'
      };
      expect(await winners([upperItems, items], ['/things/ITEMS/1'])).toEqual({
        '/things/ITEMS/1': 'getItems'
      });
      expect(
        await winners(
          [upperItems, { ...items, registerAfter: ['getUpperItems'] }],
          ['/things/ITEMS/1']
        )
      ).toEqual({ '/things/ITEMS/1': 'getUpperItems' });
    });
  });

  describe('orderGeneratedRoutes', () => {
    const SEGMENTS = ['a', 'b', ':x', ':y'];
    const METHODS: Method[] = ['get', 'post', 'patch'];
    const routesArbitrary = fc
      .uniqueArray(
        fc.record({
          segments: fc.array(fc.constantFrom(...SEGMENTS), {
            minLength: 1,
            maxLength: 3
          }),
          method: fc.constantFrom(...METHODS)
        }),
        {
          selector: ({ segments, method }) =>
            `${method} /${segments.join('/')}`,
          maxLength: 20
        }
      )
      .map((routes) =>
        routes.map(
          ({ segments, method }, index): RouteOrderEntry => ({
            operationId: `op${index}`,
            expressPath: `/${segments.join('/')}`,
            method,
            registerAfter: []
          })
        )
      );

    function compareSorted(entries: RouteOrderEntry[]): string[] {
      return orderGeneratedRoutes(entries).map(
        ({ operationId }) => operationId
      );
    }

    it('keeps the sorted order when nothing declares registerAfter', () => {
      fc.assert(
        fc.property(routesArbitrary, fc.boolean(), (entries, reversed) => {
          const input = reversed ? [...entries].reverse() : entries;
          expect(compareSorted(input)).toEqual(compareSorted(entries));
          const sortedOnce = orderGeneratedRoutes(entries);
          expect(orderGeneratedRoutes(sortedOnce)).toEqual(sortedOnce);
        })
      );
    });

    it('puts each route after the routes it names and keeps the others in order', () => {
      const withDeclarations = routesArbitrary.chain((entries) =>
        fc
          .array(
            fc.tuple(
              fc.nat({ max: Math.max(entries.length - 1, 0) }),
              fc.nat({ max: Math.max(entries.length - 1, 0) })
            ),
            { maxLength: 8 }
          )
          .map((pairs) => {
            // Only later entries name earlier ones, so there is no cycle.
            const declared = entries.map((entry) => ({
              ...entry,
              registerAfter: [] as string[]
            }));
            for (const [a, b] of pairs) {
              const [later, earlier] = a > b ? [a, b] : [b, a];
              const id = `op${earlier}`;
              if (
                later !== earlier &&
                !declared[later].registerAfter.includes(id)
              ) {
                declared[later].registerAfter.push(id);
              }
            }
            return { entries, declared };
          })
      );
      fc.assert(
        fc.property(withDeclarations, ({ entries, declared }) => {
          const ordered = compareSorted(declared);
          const position = new Map(ordered.map((id, index) => [id, index]));
          for (const entry of declared) {
            for (const id of entry.registerAfter) {
              expect(position.get(entry.operationId)!).toBeGreaterThan(
                position.get(id)!
              );
            }
          }
          const undeclared = new Set(
            declared
              .filter((entry) => !entry.registerAfter.length)
              .map(({ operationId }) => operationId)
          );
          expect(ordered.filter((id) => undeclared.has(id))).toEqual(
            compareSorted(entries).filter((id) => undeclared.has(id))
          );
        })
      );
    });
  });
});
