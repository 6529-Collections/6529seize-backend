import { Server } from 'node:http';
import express from 'express';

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

jest.mock('@/db-api', () => ({
  ...jest.requireActual('@/db-api'),
  fetchRoyaltiesUploads: jest.fn()
}));

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { fetchRoyaltiesUploads } from '@/db-api';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

async function get(path: string): Promise<{ status: number; body: any }> {
  const app = express();
  app.use(generatedOpenApiRoutes);
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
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

describe('GET /royalties/uploads on the generated router', () => {
  const validationEnv = process.env.OPENAPI_REQUEST_VALIDATION;
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  });
  afterAll(() => {
    if (validationEnv === undefined)
      delete process.env.OPENAPI_REQUEST_VALIDATION;
    else process.env.OPENAPI_REQUEST_VALIDATION = validationEnv;
  });
  beforeEach(() => {
    jest
      .mocked(fetchRoyaltiesUploads)
      .mockReset()
      .mockResolvedValue({ count: 0, page: 1, next: null, data: [] });
  });

  async function pagination(query: string) {
    await get(`/royalties/uploads${query}`);
    const [pageSize, page] = jest.mocked(fetchRoyaltiesUploads).mock.calls[0];
    return { pageSize, page };
  }

  it('uses the default page size and first page', async () => {
    expect(await pagination('')).toEqual({ pageSize: 50, page: 1 });
  });

  it.each(['0', '-1', '-50'])(
    'floors page_size and page of %p to 1',
    async (value) => {
      expect(await pagination(`?page_size=${value}&page=${value}`)).toEqual({
        pageSize: 1,
        page: 1
      });
    }
  );

  it('keeps valid values', async () => {
    expect(await pagination('?page_size=10&page=2')).toEqual({
      pageSize: 10,
      page: 2
    });
  });

  it('returns the page and links the next one', async () => {
    const row = { date: '2026-12-01', url: 'https://example.com/r.csv' };
    jest
      .mocked(fetchRoyaltiesUploads)
      .mockResolvedValue({ count: 3, page: 1, next: 'true', data: [row] });

    const { status, body } = await get('/royalties/uploads?page_size=1');

    expect(status).toBe(200);
    expect(body).toEqual({
      count: 3,
      page: 1,
      next: expect.stringMatching(/\/royalties\/uploads\?page_size=1&page=2$/),
      data: [row]
    });
  });

  it('returns no next link on the last page', async () => {
    const { body } = await get('/royalties/uploads?page=1');
    expect(body.next).toBeNull();
  });
});
