import { Server } from 'node:http';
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

jest.mock('@/api/aggregated-activity/api.aggregated-activity.db', () => ({
  ...jest.requireActual('@/api/aggregated-activity/api.aggregated-activity.db'),
  fetchAggregatedActivityForConsolidationKey: jest.fn(),
  fetchMemesAggregatedActivityForConsolidationKey: jest.fn(),
  fetchAggregatedActivityForWallet: jest.fn(),
  fetchMemesAggregatedActivityForWallet: jest.fn()
}));

import {
  fetchAggregatedActivityForConsolidationKey,
  fetchAggregatedActivityForWallet,
  fetchMemesAggregatedActivityForConsolidationKey,
  fetchMemesAggregatedActivityForWallet
} from '@/api/aggregated-activity/api.aggregated-activity.db';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';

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

async function get(path: string): Promise<{ status: number; body: unknown }> {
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

const consolidated = {
  consolidation_key: '0xa-0xb',
  primary_purchases_count: 3
};
const memesRows = [{ season: 1, primary_purchases_count: 2 }];

describe('aggregated activity reads on the generated router', () => {
  const validationEnv = process.env.OPENAPI_REQUEST_VALIDATION;
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  });
  afterAll(() => {
    if (validationEnv === undefined)
      delete process.env.OPENAPI_REQUEST_VALIDATION;
    else process.env.OPENAPI_REQUEST_VALIDATION = validationEnv;
  });
  afterEach(() => jest.resetAllMocks());

  describe('GET /aggregated-activity/consolidation/:consolidation_key', () => {
    it('returns the row for the key as given', async () => {
      jest
        .mocked(fetchAggregatedActivityForConsolidationKey)
        .mockResolvedValue(consolidated as any);

      await expect(
        get('/aggregated-activity/consolidation/0xA-0xb')
      ).resolves.toEqual({ status: 200, body: consolidated });
      expect(fetchAggregatedActivityForConsolidationKey).toHaveBeenCalledWith(
        '0xA-0xb'
      );
    });

    it('answers 404 with the old message when there is no row', async () => {
      jest
        .mocked(fetchAggregatedActivityForConsolidationKey)
        .mockResolvedValue(null as any);

      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb')
      ).resolves.toEqual({
        status: 404,
        body: {
          error: 'Consolidated Aggregated activity for 0xa-0xb not found'
        }
      });
    });

    it('passes any key through unchanged', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.stringMatching(/^[0-9a-zA-Z-]{1,40}$/),
          async (key) => {
            jest
              .mocked(fetchAggregatedActivityForConsolidationKey)
              .mockReset()
              .mockResolvedValue(consolidated as any);
            const { status } = await get(
              `/aggregated-activity/consolidation/${key}`
            );
            expect(status).toBe(200);
            expect(
              fetchAggregatedActivityForConsolidationKey
            ).toHaveBeenCalledWith(key);
          }
        ),
        { numRuns: 15 }
      );
    });
  });

  describe('GET /aggregated-activity/consolidation/:consolidation_key/memes', () => {
    it('returns the season rows, also when there are none', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForConsolidationKey)
        .mockResolvedValueOnce(memesRows as any)
        .mockResolvedValueOnce([]);

      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb/memes')
      ).resolves.toEqual({ status: 200, body: memesRows });
      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb/memes')
      ).resolves.toEqual({ status: 200, body: [] });
      expect(
        fetchMemesAggregatedActivityForConsolidationKey
      ).toHaveBeenCalledWith('0xa-0xb');
    });

    it('answers 404 with the old message when the read returns nothing', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForConsolidationKey)
        .mockResolvedValue(null as any);

      await expect(
        get('/aggregated-activity/consolidation/0xa-0xb/memes')
      ).resolves.toEqual({
        status: 404,
        body: {
          error: 'Consolidated Memes Aggregated activity for 0xa-0xb not found'
        }
      });
    });
  });

  describe('GET /aggregated-activity/wallet/:wallet', () => {
    it('returns the row for the wallet in the case it was sent', async () => {
      const row = { wallet: '0xabc', airdrops: 1 };
      jest
        .mocked(fetchAggregatedActivityForWallet)
        .mockResolvedValue(row as any);

      await expect(get('/aggregated-activity/wallet/0xABC')).resolves.toEqual({
        status: 200,
        body: row
      });
      expect(fetchAggregatedActivityForWallet).toHaveBeenCalledWith('0xABC');
    });

    it('answers 404 with the old message when there is no row', async () => {
      jest
        .mocked(fetchAggregatedActivityForWallet)
        .mockResolvedValue(null as any);

      await expect(get('/aggregated-activity/wallet/0xabc')).resolves.toEqual({
        status: 404,
        body: { error: 'Wallet Aggregated activity for 0xabc not found' }
      });
    });
  });

  describe('GET /aggregated-activity/wallet/:wallet/memes', () => {
    it('returns the season rows', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForWallet)
        .mockResolvedValue(memesRows as any);

      await expect(
        get('/aggregated-activity/wallet/0xabc/memes')
      ).resolves.toEqual({ status: 200, body: memesRows });
      expect(fetchMemesAggregatedActivityForWallet).toHaveBeenCalledWith(
        '0xabc'
      );
    });

    it('answers 404 with the old message when the read returns nothing', async () => {
      jest
        .mocked(fetchMemesAggregatedActivityForWallet)
        .mockResolvedValue(null as any);

      await expect(
        get('/aggregated-activity/wallet/0xabc/memes')
      ).resolves.toEqual({
        status: 404,
        body: { error: 'Wallet Memes Aggregated activity for 0xabc not found' }
      });
    });
  });
});
