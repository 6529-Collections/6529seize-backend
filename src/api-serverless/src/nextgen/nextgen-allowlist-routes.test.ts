import express, { type ErrorRequestHandler } from 'express';
import type { Server } from 'node:http';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import * as db from './nextgen.db-api';
import router from './nextgen.routes';

jest.mock('./nextgen.db-api');
// The generated router builds its auth middleware on import.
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

const ROOT = '0x' + 'ab'.repeat(32);
const ADDRESS = '0x0000000000000000000000000000000000000001';
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  // As in production: the hand-wired NextGen router, then the generated
  // one, which serves proofs and burn_proofs.
  app.use('/nextgen', router);
  app.use(generatedOpenApiRoutes);
  const errors: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.status(500).json({ error: 'failed' });
  };
  app.use(errors);
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected TCP listener');
  baseUrl = `http://127.0.0.1:${address.port}/nextgen`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
});

beforeEach(() => {
  jest.resetAllMocks();
});

const routes: Array<{
  name: string;
  path: string;
  fetchMock: () => jest.Mock;
}> = [
  {
    name: 'merkle_roots',
    path: `/merkle_roots/${ROOT}`,
    fetchMock: () => jest.mocked(db.fetchNextGenAllowlistCollection)
  },
  {
    name: 'allowlist_merkle',
    path: `/1/allowlist_merkle/${ROOT}`,
    fetchMock: () => jest.mocked(db.fetchNextGenAllowlistByPhase)
  },
  {
    name: 'proofs',
    path: `/proofs/${ROOT}/${ADDRESS}`,
    fetchMock: () => jest.mocked(db.fetchNextGenAllowlist)
  },
  {
    name: 'burn_proofs',
    path: `/burn_proofs/${ROOT}/7`,
    fetchMock: () => jest.mocked(db.fetchNextGenBurnAllowlist)
  }
];

describe('NextGen allowlist routes', () => {
  it.each(routes)(
    '$name passes a failed lookup to the error handler instead of hanging',
    async ({ path, fetchMock }) => {
      fetchMock().mockRejectedValue(new Error('db down'));
      const response = await fetch(`${baseUrl}${path}`, {
        signal: AbortSignal.timeout(5_000)
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'failed' });
    }
  );

  it('merkle_roots answers the collection with its parsed tree', async () => {
    jest.mocked(db.fetchNextGenAllowlistCollection).mockResolvedValue({
      merkle_root: ROOT,
      merkle_tree: '{"leaves":[]}'
    });
    const response = await fetch(`${baseUrl}/merkle_roots/${ROOT}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      merkle_root: ROOT,
      merkle_tree: { leaves: [] }
    });
    expect(db.fetchNextGenAllowlistCollection).toHaveBeenCalledWith(ROOT);
  });

  it('merkle_roots answers null for an unknown root', async () => {
    jest
      .mocked(db.fetchNextGenAllowlistCollection)
      .mockResolvedValue(undefined);
    const response = await fetch(`${baseUrl}/merkle_roots/${ROOT}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('null');
  });

  it('proofs answers the lookup result unchanged', async () => {
    const proofs = [{ merkle_root: ROOT, proof: ['0x01'], spots: 2 }];
    jest.mocked(db.fetchNextGenAllowlist).mockResolvedValue(proofs as never);
    const response = await fetch(`${baseUrl}/proofs/${ROOT}/${ADDRESS}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(proofs);
    expect(db.fetchNextGenAllowlist).toHaveBeenCalledWith(ROOT, ADDRESS);
  });

  it('burn_proofs answers the lookup result unchanged', async () => {
    const proof = { keccak: null, data: null, proof: [] };
    jest.mocked(db.fetchNextGenBurnAllowlist).mockResolvedValue(proof as never);
    const response = await fetch(`${baseUrl}/burn_proofs/${ROOT}/7`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(proof);
    expect(db.fetchNextGenBurnAllowlist).toHaveBeenCalledWith(ROOT, 7);
  });

  it('allowlist_merkle answers the page unchanged', async () => {
    const page = { count: 0, page: 1, next: false, data: [] };
    jest
      .mocked(db.fetchNextGenAllowlistByPhase)
      .mockResolvedValue(page as never);
    const response = await fetch(`${baseUrl}/1/allowlist_merkle/${ROOT}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
  });
});
