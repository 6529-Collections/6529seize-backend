import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import { Timer } from '@/time';

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  getAuthenticationContext: jest.fn()
}));
// Marks the routes that read through the request cache.
jest.mock('@/api/request-cache', () => ({
  cacheRequest: () => (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('x-test-request-cache', 'yes');
    next();
  }
}));
jest.mock('@/api/subscriptions/api.subscriptions.db', () => ({
  fetchMemeSubscriptionCount: jest.fn(),
  fetchPastMemeSubscriptionCounts: jest.fn(),
  fetchRedeemedMemeSubscriptionCountsDownload: jest.fn(),
  fetchSubscriptionUploads: jest.fn(),
  fetchUpcomingMemeSubscriptionCounts: jest.fn()
}));

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import {
  fetchMemeSubscriptionCount,
  fetchPastMemeSubscriptionCounts,
  fetchRedeemedMemeSubscriptionCountsDownload,
  fetchSubscriptionUploads,
  fetchUpcomingMemeSubscriptionCounts
} from '@/api/subscriptions/api.subscriptions.db';

type Answer = {
  status: number;
  headers: Headers;
  text: string;
};

async function get(path: string): Promise<Answer> {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text()
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const page = { count: 0, page: 1, next: '', data: [] };

describe('subscription reads on the generated router', () => {
  const validationEnv = {
    OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
    OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
      process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
  };
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
  });
  afterAll(() => {
    for (const [name, value] of Object.entries(validationEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  beforeEach(() => {
    jest.clearAllMocks();
    // The app's timer middleware is not part of this test app.
    jest
      .spyOn(Timer, 'getFromRequest')
      .mockReturnValue(new Timer('subscription-reads-test'));
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads upcoming counts with the default card count, cached', async () => {
    jest.mocked(fetchUpcomingMemeSubscriptionCounts).mockResolvedValue([]);

    const answer = await get('/subscriptions/upcoming-memes-counts');

    expect(answer).toMatchObject({ status: 200, text: '[]' });
    expect(answer.headers.get('x-test-request-cache')).toBe('yes');
    expect(fetchUpcomingMemeSubscriptionCounts).toHaveBeenCalledWith(3);
  });

  it('reads one card count, cached', async () => {
    const count = { contract: '0x33', token_id: 5, count: 7 };
    jest.mocked(fetchMemeSubscriptionCount).mockResolvedValue(count);

    const answer = await get('/subscriptions/memes/5/count');

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual(count);
    expect(answer.headers.get('x-test-request-cache')).toBe('yes');
    expect(fetchMemeSubscriptionCount).toHaveBeenCalledWith(5);
  });

  it.each(['0', 'abc'])('refuses card count for token %s', async (token) => {
    await expect(
      get(`/subscriptions/memes/${token}/count`)
    ).resolves.toMatchObject({
      status: 400,
      text: JSON.stringify({ error: 'Invalid token ID' })
    });
    expect(fetchMemeSubscriptionCount).not.toHaveBeenCalled();
  });

  it('pages redeemed counts, uncached', async () => {
    jest.mocked(fetchPastMemeSubscriptionCounts).mockResolvedValue(page);

    const answer = await get(
      '/subscriptions/redeemed-memes-counts?page_size=5&page=2'
    );

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual(page);
    expect(answer.headers.get('x-test-request-cache')).toBeNull();
    expect(fetchPastMemeSubscriptionCounts).toHaveBeenCalledWith(5, 2);
  });

  it('downloads redeemed counts for a season as CSV', async () => {
    jest
      .mocked(fetchRedeemedMemeSubscriptionCountsDownload)
      .mockResolvedValue([{ meme_id: 220, subscriptions_count: 4 }] as never);

    const answer = await get(
      '/subscriptions/redeemed-memes-counts/download?szn=12'
    );

    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(answer.headers.get('content-disposition')).toBe(
      'attachment; filename="redeemed-memes-counts-szn-12.csv"'
    );
    expect(answer.text).toContain('220');
    expect(fetchRedeemedMemeSubscriptionCountsDownload).toHaveBeenCalledWith(
      12
    );
  });

  it.each([
    ['szn=abc', 'Invalid szn: abc'],
    ['szn=0', '"szn" must be greater than or equal to 1']
  ])('refuses the download with %s', async (query, error) => {
    await expect(
      get(`/subscriptions/redeemed-memes-counts/download?${query}`)
    ).resolves.toMatchObject({ status: 400, text: JSON.stringify({ error }) });
    expect(fetchRedeemedMemeSubscriptionCountsDownload).not.toHaveBeenCalled();
  });

  it('pages uploads for a contract', async () => {
    jest.mocked(fetchSubscriptionUploads).mockResolvedValue(page);

    const answer = await get('/subscriptions/uploads?contract=0x33&page=3');

    expect(answer.status).toBe(200);
    expect(fetchSubscriptionUploads).toHaveBeenCalledWith('0x33', 20, 3);
  });

  it('refuses uploads without a contract', async () => {
    await expect(get('/subscriptions/uploads')).resolves.toMatchObject({
      status: 400,
      text: JSON.stringify({ error: 'Contract is required' })
    });
    expect(fetchSubscriptionUploads).not.toHaveBeenCalled();
  });
});
