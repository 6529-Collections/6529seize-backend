import { Server } from 'node:http';

// Generated routes build their auth middleware on import; no auth runs here.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));
import express, { NextFunction, Request, Response } from 'express';
import { sendApiError } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import * as db from '@/db-api';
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

const row = () => ({
  contract: '0xabc',
  id: '1',
  metadata: '{"name":"r"}',
  media: '{}',
  contract_opensea_data: '{}',
  meme_references: '[7]',
  replicas: '1,2',
  s3_image_processing_error: 'internal'
});

describe('GET /rememes on the generated router', () => {
  afterEach(() => jest.restoreAllMocks());

  // The direction reaches ORDER BY as its keyword, ASC or DESC, which sorts
  // as the caller's own spelling of it did.
  it('reads the filters and sort as before and makes the rows public', async () => {
    const rememes = jest.spyOn(db, 'fetchRememes').mockResolvedValue({
      count: 1,
      page: 1,
      next: 'true',
      data: [row()]
    } as never);

    const response = await get(
      '/rememes?meme_id=007,8&sort=created_at&sort_direction=asc&page_size=5'
    );

    expect(response.status).toBe(200);
    expect(response.body.next).toContain('page=2');
    expect(response.body.data).toEqual([
      {
        contract: '0xabc',
        id: '1',
        metadata: { name: 'r' },
        media: {},
        contract_opensea_data: {},
        meme_references: [7],
        replicas: ['1', '2']
      }
    ]);
    expect(rememes).toHaveBeenCalledWith(
      '7,8',
      5,
      1,
      undefined,
      undefined,
      undefined,
      'created_at',
      'ASC'
    );
  });

  it('falls back to the default sort for values it does not know', async () => {
    const rememes = jest
      .spyOn(db, 'fetchRememes')
      .mockResolvedValue({ count: 0, page: 1, next: null, data: [] } as never);
    await get('/rememes?sort=price&sort_direction=sideways');
    expect(rememes).toHaveBeenCalledWith(
      undefined,
      250,
      1,
      undefined,
      undefined,
      undefined,
      undefined,
      'desc'
    );
  });

  it('refuses a repeated sort_direction with 400 before the query', async () => {
    // It used to fail with a TypeError, a 500; rule 5 makes it a 400.
    const rememes = jest.spyOn(db, 'fetchRememes');
    await expect(
      get('/rememes?sort_direction=asc&sort_direction=desc')
    ).resolves.toEqual({
      status: 400,
      body: { error: 'sort_direction must be a single value' }
    });
    expect(rememes).not.toHaveBeenCalled();
  });

  it('answers 400 for a meme id list it cannot read', async () => {
    const rememes = jest.spyOn(db, 'fetchRememes');
    await expect(get('/rememes?meme_id=abc')).resolves.toMatchObject({
      status: 400
    });
    expect(rememes).not.toHaveBeenCalled();
  });
});
