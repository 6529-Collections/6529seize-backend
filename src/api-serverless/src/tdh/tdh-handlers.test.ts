import { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { NextFunction, Request, Response } from 'express';
import fc from 'fast-check';

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

jest.mock('@/api/request-cache', () => ({
  cacheRequest: () => (_req: unknown, _res: unknown, next: () => void) => next()
}));

jest.mock('@/api/tdh/api.tdh.db', () => ({
  ...jest.requireActual('@/api/tdh/api.tdh.db'),
  fetchNftTdh: jest.fn(),
  fetchConsolidatedTdh: jest.fn()
}));

import { NFT_TDH_SORT } from '@/api/api-filters';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { fetchConsolidatedTdh, fetchNftTdh } from '@/api/tdh/api.tdh.db';
import {
  MAX_TDH_JSON_PAGE_SIZE,
  MAX_TDH_SEARCH_TERMS
} from '@/api/tdh/api.tdh.limits';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

function createTestApp() {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  return app;
}

async function get(path: string): Promise<{ status: number; body: any }> {
  const server = await new Promise<Server>((resolve) => {
    const listening = createTestApp().listen(0, '127.0.0.1', () =>
      resolve(listening)
    );
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const MEMES = '0x33fd426905f149f8376e227d0c9d3340aad17af1';

describe('TDH reads on the generated router', () => {
  const validationEnv = process.env.OPENAPI_REQUEST_VALIDATION;
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  });
  afterAll(() => {
    if (validationEnv === undefined)
      delete process.env.OPENAPI_REQUEST_VALIDATION;
    else process.env.OPENAPI_REQUEST_VALIDATION = validationEnv;
  });
  afterEach(() => {
    jest.resetAllMocks();
    jest.restoreAllMocks();
  });

  describe('GET /tdh/nft/:contract/:nft_id', () => {
    beforeEach(() => {
      jest
        .mocked(fetchNftTdh)
        .mockResolvedValue({ count: 0, page: 1, next: null, data: [] } as any);
    });

    it('reads the first page by the default sort, with the id as sent', async () => {
      await expect(get(`/tdh/nft/${MEMES}/42`)).resolves.toEqual({
        status: 200,
        body: { count: 0, page: 1, next: null, data: [] }
      });
      expect(fetchNftTdh).toHaveBeenCalledWith(
        MEMES,
        '42',
        NFT_TDH_SORT[0],
        'DESC',
        1,
        DEFAULT_PAGE_SIZE,
        undefined
      );
    });

    it('takes a known sort in its listed spelling and clamps the page size', async () => {
      await get(
        `/tdh/nft/${MEMES}/42?sort=Boosted_TDH&sort_direction=asc&page=3&page_size=${MAX_TDH_JSON_PAGE_SIZE + 1}&search=0xabc,punk6529`
      );
      expect(fetchNftTdh).toHaveBeenCalledWith(
        MEMES,
        '42',
        // MySQL reads these without regard to case: the same rows, same order.
        'boosted_tdh',
        'ASC',
        3,
        MAX_TDH_JSON_PAGE_SIZE,
        '0xabc,punk6529'
      );
    });

    it('passes any casing of a listed sort and direction in the listed spelling', async () => {
      const casing = (text: string) =>
        fc
          .array(fc.boolean(), {
            minLength: text.length,
            maxLength: text.length
          })
          .map((upper) =>
            text
              .split('')
              .map((char, i) => (upper[i] ? char.toUpperCase() : char))
              .join('')
          );
      const sortAndDirection = fc
        .tuple(fc.constantFrom(...NFT_TDH_SORT), fc.constantFrom('asc', 'desc'))
        .chain(([sort, direction]) =>
          fc.tuple(
            fc.constant(sort),
            fc.constant(direction.toUpperCase()),
            casing(sort),
            casing(direction)
          )
        );
      // One server for every run.
      const server = await new Promise<Server>((resolve) => {
        const listening = createTestApp().listen(0, '127.0.0.1', () =>
          resolve(listening)
        );
      });
      const { port } = server.address() as AddressInfo;
      try {
        await fc.assert(
          fc.asyncProperty(
            sortAndDirection,
            async ([sort, direction, sentSort, sentDirection]) => {
              const response = await fetch(
                `http://127.0.0.1:${port}/tdh/nft/${MEMES}/42?sort=${sentSort}&sort_direction=${sentDirection}`
              );
              expect(response.status).toBe(200);
              expect(jest.mocked(fetchNftTdh).mock.lastCall).toEqual([
                MEMES,
                '42',
                sort,
                direction,
                1,
                DEFAULT_PAGE_SIZE,
                undefined
              ]);
            }
          ),
          { numRuns: 25 }
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('falls back to the default sort for an unknown one', async () => {
      await get(`/tdh/nft/${MEMES}/42?sort=nope&sort_direction=sideways`);
      expect(fetchNftTdh).toHaveBeenCalledWith(
        MEMES,
        '42',
        NFT_TDH_SORT[0],
        'DESC',
        1,
        DEFAULT_PAGE_SIZE,
        undefined
      );
    });

    it('links the next page when there is one', async () => {
      jest.mocked(fetchNftTdh).mockResolvedValue({
        count: 9,
        page: 1,
        next: 'true',
        data: []
      } as any);

      const { status, body } = await get(`/tdh/nft/${MEMES}/42?page_size=5`);

      expect(status).toBe(200);
      expect(body.next).toMatch(
        new RegExp(`/tdh/nft/${MEMES}/42\\?page_size=5&page=2$`)
      );
    });

    it('answers 400 for too many search terms, before any read', async () => {
      const terms = Array.from(
        { length: MAX_TDH_SEARCH_TERMS + 1 },
        (_, i) => `t${i}`
      ).join(',');

      await expect(
        get(`/tdh/nft/${MEMES}/42?search=${terms}`)
      ).resolves.toEqual({
        status: 400,
        body: {
          error: `search accepts at most ${MAX_TDH_SEARCH_TERMS} comma-separated terms`
        }
      });
      expect(fetchNftTdh).not.toHaveBeenCalled();
    });

    it('refuses any repeated sort_direction with 400 before the query', async () => {
      // It used to fail with a TypeError, a 500; rule 5 makes it a 400.
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.string({ maxLength: 8 }), { minLength: 2, maxLength: 3 }),
          async (values) => {
            jest.mocked(fetchNftTdh).mockClear();
            const query = values
              .map((value) => `sort_direction=${encodeURIComponent(value)}`)
              .join('&');
            await expect(get(`/tdh/nft/${MEMES}/42?${query}`)).resolves.toEqual(
              {
                status: 400,
                body: { error: 'sort_direction must be a single value' }
              }
            );
            expect(fetchNftTdh).not.toHaveBeenCalled();
          }
        ),
        { numRuns: 15 }
      );
    });
  });

  describe('GET /tdh/consolidation/:identity', () => {
    it('reads the identity’s consolidation and parses the stored JSON', async () => {
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue({ consolidation_key: '0xa-0xb' } as any);
      jest.mocked(fetchConsolidatedTdh).mockResolvedValue({
        consolidation_key: '0xa-0xb',
        memes: '[{"id":1}]'
      });

      await expect(get('/tdh/consolidation/punk6529')).resolves.toEqual({
        status: 200,
        body: expect.objectContaining({
          consolidation_key: '0xa-0xb',
          memes: [{ id: 1 }]
        })
      });
      expect(
        identityFetcher.getIdentityAndConsolidationsByIdentityKey
      ).toHaveBeenCalledWith({ identityKey: 'punk6529' }, expect.anything());
      expect(fetchConsolidatedTdh).toHaveBeenCalledWith('0xa-0xb');
    });

    it('uses the path value as the key when no identity is found', async () => {
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(null);
      jest
        .mocked(fetchConsolidatedTdh)
        .mockResolvedValue({ consolidation_key: '0xa-0xb' });

      await get('/tdh/consolidation/0xa-0xb');

      expect(fetchConsolidatedTdh).toHaveBeenCalledWith('0xa-0xb');
    });

    it('answers 404 with the old message when there is no row', async () => {
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(null);
      jest.mocked(fetchConsolidatedTdh).mockResolvedValue(null);

      await expect(get('/tdh/consolidation/nobody')).resolves.toEqual({
        status: 404,
        body: { error: 'Consolidated TDH for nobody not found' }
      });
    });
  });
});
