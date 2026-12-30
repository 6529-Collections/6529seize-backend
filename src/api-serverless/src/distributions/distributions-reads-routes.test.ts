import { Server } from 'node:http';

// Generated routes build their auth middleware on import; no auth runs here.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

jest.mock('@/redis', () => ({
  redisGet: jest.fn(async () => null),
  redisSetJson: jest.fn(async () => undefined)
}));

import express, { NextFunction, Request, Response } from 'express';
import { sendApiError } from '@/api/api-error-middleware';
import * as distributionsDb from '@/api/distributions/api.distributions.db';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { ApiCompliantException } from '@/exceptions';

function createTestApp() {
  const app = express();
  app.use('/api', generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      sendApiError(err, res);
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
    const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const CONTRACT = '0x33fd426905f149f8376e227d0c9d3340aad17af1';

describe('distribution reads on the generated router', () => {
  afterEach(() => jest.restoreAllMocks());

  it('passes the card id on as the path string', async () => {
    const phases = jest
      .spyOn(distributionsDb, 'fetchDistributionPhases')
      .mockResolvedValue({ count: 1, page: 1, next: null, data: ['Phase 0'] });

    await expect(get(`/distribution_phases/${CONTRACT}/7`)).resolves.toEqual({
      status: 200,
      body: { count: 1, page: 1, next: null, data: ['Phase 0'] }
    });
    expect(phases).toHaveBeenCalledWith(CONTRACT, '7');
  });

  it('reads the distribution filters and links the next page', async () => {
    const distributions = jest
      .spyOn(distributionsDb, 'fetchDistributions')
      .mockResolvedValue({
        count: 1,
        page: 1,
        next: 'true',
        data: []
      } as never);

    const response = await get(
      `/distributions?card_id=7&contract=${CONTRACT}&minted=1&page_size=10`
    );

    expect(response.status).toBe(200);
    expect(response.body.next).toContain('page=2');
    expect(distributions).toHaveBeenCalledWith(
      {
        search: undefined,
        cards: '7',
        contracts: CONTRACT,
        wallets: undefined,
        phases: undefined,
        minted: true
      },
      10,
      1
    );
  });

  it('refuses a query parameter it does not take', async () => {
    const distributions = jest.spyOn(distributionsDb, 'fetchDistributions');
    await expect(get('/distributions?card=7')).resolves.toMatchObject({
      status: 400
    });
    expect(distributions).not.toHaveBeenCalled();
  });
});
