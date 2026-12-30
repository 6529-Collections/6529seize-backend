import { Server } from 'node:http';

// Generated routes build their auth middleware on import; no auth runs here.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));
jest.mock('@/redis', () => ({
  redisGet: jest.fn().mockResolvedValue(null),
  redisSetJson: jest.fn().mockResolvedValue(undefined)
}));
import express, { NextFunction, Request, Response } from 'express';
import { sendApiError } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import * as db from '@/api/nextgen/nextgen.db-api';
import nextgenRoutes from '@/api/nextgen/nextgen.routes';
import { ApiCompliantException } from '@/exceptions';

jest.mock('@/api/nextgen/nextgen.db-api', () => ({
  ...jest.requireActual('@/api/nextgen/nextgen.db-api'),
  fetchNextGenCollectionById: jest.fn(),
  fetchNextGenCollectionByName: jest.fn(),
  fetchNextGenToken: jest.fn(),
  fetchNextGenTokenTraits: jest.fn()
}));

// Mounted as in production: the hand-wired NextGen router first.
function createTestApp() {
  const app = express();
  app.use('/api/nextgen', nextgenRoutes);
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

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const server = await new Promise<Server>((resolve) => {
    const listening = createTestApp().listen(0, '127.0.0.1', () =>
      resolve(listening)
    );
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : text };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const EMPTY_PAGE = { count: 0, page: 1, next: null, data: [] };

describe('NextGen item reads on the generated router', () => {
  beforeEach(() => jest.clearAllMocks());

  it('finds a collection by numeric id', async () => {
    jest
      .mocked(db.fetchNextGenCollectionById)
      .mockResolvedValue({ id: 1, name: 'Pebbles' } as never);
    expect(await get('/api/nextgen/collections/1')).toEqual({
      status: 200,
      body: { id: 1, name: 'Pebbles' }
    });
    expect(db.fetchNextGenCollectionById).toHaveBeenCalledWith(1);
    expect(db.fetchNextGenCollectionByName).not.toHaveBeenCalled();
  });

  it('finds a collection by name, hyphens read as spaces', async () => {
    jest
      .mocked(db.fetchNextGenCollectionByName)
      .mockResolvedValue({ id: 2, name: 'Some Name' } as never);
    expect((await get('/api/nextgen/collections/some-name')).status).toBe(200);
    expect(db.fetchNextGenCollectionByName).toHaveBeenCalledWith('some name');
  });

  it('answers an unknown collection with the old 404 {}', async () => {
    jest
      .mocked(db.fetchNextGenCollectionById)
      .mockResolvedValue(EMPTY_PAGE as never);
    expect(await get('/api/nextgen/collections/999')).toEqual({
      status: 404,
      body: {}
    });
  });

  it('answers a token, and an unknown token with 404 {}', async () => {
    jest
      .mocked(db.fetchNextGenToken)
      .mockResolvedValueOnce({ id: 10000000001, name: 'Pebble #1' } as never)
      .mockResolvedValueOnce(EMPTY_PAGE as never);
    expect(await get('/api/nextgen/tokens/10000000001')).toEqual({
      status: 200,
      body: { id: 10000000001, name: 'Pebble #1' }
    });
    expect(db.fetchNextGenToken).toHaveBeenCalledWith(10000000001);
    expect(await get('/api/nextgen/tokens/10000000002')).toEqual({
      status: 404,
      body: {}
    });
  });

  it.each(['/api/nextgen/tokens/abc', '/api/nextgen/tokens/abc/traits'])(
    'refuses a token id that is not a number (%s)',
    async (path) => {
      expect(await get(path)).toEqual({
        status: 400,
        body: { error: 'Token ID must be a number.' }
      });
      expect(db.fetchNextGenToken).not.toHaveBeenCalled();
      expect(db.fetchNextGenTokenTraits).not.toHaveBeenCalled();
    }
  );

  // The hand-wired /:collection_id/allowlist_merkle route answers these
  // first, with 404 {} for a collection id that is not a number. The
  // generated reads would have answered 400 or looked up a name.
  it.each([
    '/api/nextgen/tokens/allowlist_merkle',
    '/api/nextgen/collections/allowlist_merkle'
  ])('leaves %s to the hand-wired allowlist route', async (path) => {
    expect(await get(path)).toEqual({ status: 404, body: {} });
    expect(db.fetchNextGenToken).not.toHaveBeenCalled();
    expect(db.fetchNextGenCollectionByName).not.toHaveBeenCalled();
  });

  it('answers token traits as an array', async () => {
    jest
      .mocked(db.fetchNextGenTokenTraits)
      .mockResolvedValue([{ trait: 'Palette', value: 'Blueprint' }] as never);
    expect(await get('/api/nextgen/tokens/10000000001/traits')).toEqual({
      status: 200,
      body: [{ trait: 'Palette', value: 'Blueprint' }]
    });
    expect(db.fetchNextGenTokenTraits).toHaveBeenCalledWith(10000000001);
  });
});
