import { Server } from 'node:http';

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

jest.mock('@/api/nextgen/nextgen.db-api', () => ({
  ...jest.requireActual('@/api/nextgen/nextgen.db-api'),
  fetchNextGenAllowlist: jest.fn(),
  fetchNextGenBurnAllowlist: jest.fn(),
  fetchNextGenAllowlistByPhase: jest.fn()
}));

import express, { NextFunction, Request, Response } from 'express';
import { sendApiError } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import * as db from '@/api/nextgen/nextgen.db-api';
import nextgenRoutes from '@/api/nextgen/nextgen.routes';
import { ApiCompliantException } from '@/exceptions';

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

async function get(
  path: string
): Promise<{ status: number; headers: Headers; text: string }> {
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
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/nextgen${path}`
    );
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text()
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ROOT = '0x' + 'ab'.repeat(32);

describe('NextGen proof reads on the generated router', () => {
  beforeEach(() => jest.clearAllMocks());

  it('ends the wallet proofs as JSON with the CORS origin set by hand', async () => {
    const proofs = [{ address: '0xaa', spots: 1, info: 'x', proof: ['0x1'] }];
    jest.mocked(db.fetchNextGenAllowlist).mockResolvedValue(proofs as never);

    const response = await get(`/proofs/${ROOT}/0xAA`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.text).toBe(JSON.stringify(proofs));
    expect(db.fetchNextGenAllowlist).toHaveBeenCalledWith(ROOT, '0xAA');
  });

  it('ends the burn proof as JSON for a numeric token id', async () => {
    const proof = { keccak: null, data: null, proof: [] };
    jest.mocked(db.fetchNextGenBurnAllowlist).mockResolvedValue(proof as never);

    const response = await get(`/burn_proofs/${ROOT}/12`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.text).toBe(JSON.stringify(proof));
    expect(db.fetchNextGenBurnAllowlist).toHaveBeenCalledWith(ROOT, 12);
  });

  it('answers 400 {} for a burn proof token id that is not a number', async () => {
    const response = await get(`/burn_proofs/${ROOT}/abc`);

    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toEqual({});
    expect(db.fetchNextGenBurnAllowlist).not.toHaveBeenCalled();
  });

  // The allowlist read answers these, as it did when it was hand-wired and
  // mounted first: the proof reads register after it (registerAfter).
  it.each(['/proofs/allowlist_merkle/0xaa', '/burn_proofs/allowlist_merkle/1'])(
    'leaves %s to the hand-wired allowlist route',
    async (path) => {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(JSON.parse(response.text)).toEqual({});
      expect(db.fetchNextGenAllowlist).not.toHaveBeenCalled();
      expect(db.fetchNextGenBurnAllowlist).not.toHaveBeenCalled();
    }
  );
});
