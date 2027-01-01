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
  fetchNextGenAllowlistCollection: jest.fn(),
  fetchNextGenAllowlistByPhase: jest.fn()
}));

import express from 'express';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import * as db from '@/api/nextgen/nextgen.db-api';
import nextgenRoutes from '@/api/nextgen/nextgen.routes';

// Mounted as in production: the hand-wired NextGen router (now only its two
// writes) first, then the generated routes.
function createTestApp() {
  const app = express();
  app.use('/api/nextgen', nextgenRoutes);
  app.use('/api', generatedOpenApiRoutes);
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

function expectEndedAsJson(response: {
  status: number;
  headers: Headers;
}): void {
  expect(response.status).toBe(200);
  // Set by hand and ended with res.end: no charset, no ETag.
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('access-control-allow-origin')).toBe('*');
  expect(response.headers.get('etag')).toBeNull();
}

const ROOT = '0x' + 'ab'.repeat(32);
const PAGE = {
  count: 1,
  page: 1,
  next: null,
  data: [{ address: '0xaa' }]
} as never;

describe('NextGen merkle root and allowlist reads on the generated router', () => {
  beforeEach(() => jest.clearAllMocks());

  it('ends the merkle root with its tree parsed', async () => {
    jest.mocked(db.fetchNextGenAllowlistCollection).mockResolvedValue({
      merkle_root: ROOT,
      merkle_tree: '{"leaves":[]}'
    });

    const response = await get(`/merkle_roots/${ROOT}`);

    expectEndedAsJson(response);
    expect(response.text).toBe(
      JSON.stringify({ merkle_root: ROOT, merkle_tree: { leaves: [] } })
    );
    expect(db.fetchNextGenAllowlistCollection).toHaveBeenCalledWith(ROOT);
  });

  it('ends an unknown merkle root as JSON null', async () => {
    jest
      .mocked(db.fetchNextGenAllowlistCollection)
      .mockResolvedValue(undefined);

    const response = await get(`/merkle_roots/${ROOT}`);

    expectEndedAsJson(response);
    expect(response.text).toBe('null');
  });

  it.each([
    ['/1/allowlist_merkle', [1, undefined, undefined, 250, 1]],
    ['/1/allowlist_merkle/', [1, undefined, undefined, 250, 1]],
    [
      `/1/allowlist_merkle/${ROOT}?address=0xAA&page=3&page_size=10`,
      [1, '0xAA', ROOT, 10, 3]
    ],
    [
      '/1/allowlist_merkle?page_size=1000&page=0',
      [1, undefined, undefined, 250, 1]
    ]
  ])('ends the allowlist page for %s', async (path, args) => {
    jest.mocked(db.fetchNextGenAllowlistByPhase).mockResolvedValue(PAGE);

    const response = await get(path);

    expectEndedAsJson(response);
    expect(response.text).toBe(JSON.stringify(PAGE));
    expect(db.fetchNextGenAllowlistByPhase).toHaveBeenCalledWith(...args);
  });

  // The neighbours keep reaching the allowlist route, which answers 404 {}
  // for a collection id that is not an integer, as it did when hand-wired.
  it.each([
    '/abc/allowlist_merkle',
    `/abc/allowlist_merkle/${ROOT}`,
    '/1.5/allowlist_merkle',
    '/collections/allowlist_merkle',
    '/tokens/allowlist_merkle',
    '/allowlist_phases/allowlist_merkle',
    '/collections/allowlist_merkle/logs',
    '/tokens/allowlist_merkle/traits',
    '/proofs/allowlist_merkle/0xaa',
    '/burn_proofs/allowlist_merkle/1'
  ])('answers 404 {} for %s', async (path) => {
    const response = await get(path);

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(response.text).toBe('{}');
    expect(db.fetchNextGenAllowlistByPhase).not.toHaveBeenCalled();
  });

  it('leaves /merkle_roots/allowlist_merkle to the merkle root read', async () => {
    jest
      .mocked(db.fetchNextGenAllowlistCollection)
      .mockResolvedValue(undefined);

    const response = await get('/merkle_roots/allowlist_merkle');

    expectEndedAsJson(response);
    expect(response.text).toBe('null');
    expect(db.fetchNextGenAllowlistCollection).toHaveBeenCalledWith(
      'allowlist_merkle'
    );
  });
});
