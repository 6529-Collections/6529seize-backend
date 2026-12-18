import { Server } from 'node:http';

jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));

jest.mock('@/redis', () => ({
  redisGet: jest.fn(async () => null),
  redisSetJson: jest.fn(async () => undefined),
  evictRedisCacheForPathWithTimeout: jest.fn()
}));

// Signed in when the request names a wallet; 401 otherwise, as
// needsAuthenticatedUser answers.
jest.mock('@/api/auth/auth', () => {
  const { UnauthorisedException } = jest.requireActual('@/exceptions');
  return {
    ...jest.requireActual('@/api/auth/auth'),
    needsAuthenticatedUser:
      () =>
      (
        req: { headers: Record<string, string>; user?: unknown },
        _res: unknown,
        next: (err?: unknown) => void
      ) => {
        const wallet = req.headers['x-test-wallet'];
        if (!wallet) {
          next(new UnauthorisedException('Needs authentication'));
          return;
        }
        req.user = { wallet };
        next();
      }
  };
});

jest.mock('@/api/subscriptions/api.subscriptions.allowlist', () => ({
  ...jest.requireActual('@/api/subscriptions/api.subscriptions.allowlist'),
  authenticateSubscriptionsAdmin: jest.fn()
}));

jest.mock('@/api/distributions/api.distributions.db', () => ({
  ...jest.requireActual('@/api/distributions/api.distributions.db'),
  fetchDistributionPhaseAirdrops: jest.fn()
}));

import express, { NextFunction, Request, Response } from 'express';
import {
  DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import { sendApiError } from '@/api/api-error-middleware';
import { fetchDistributionPhaseAirdrops } from '@/api/distributions/api.distributions.db';
import distributionsRoutes from '@/api/distributions/api.distributions.routes';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { ApiCompliantException } from '@/exceptions';

const { json2csv } = require('json-2-csv');

const CONTRACT = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const WALLET = '0x00000000000000000000000000000000000000aa';

// Mounted as in production: the hand-wired distributions router first.
function createTestApp() {
  const app = express();
  app.use('/api', distributionsRoutes);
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
  path: string,
  headers: Record<string, string> = {}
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
      `http://127.0.0.1:${address.port}/api${path}`,
      { headers }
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

const AIRDROPS = [
  { wallet: '0xbb', amount: 1 },
  { wallet: '0xaa', amount: 1 },
  { wallet: '0xcc', amount: 5 }
];
const SORTED = [
  { wallet: '0xcc', amount: 5 },
  { wallet: '0xaa', amount: 1 },
  { wallet: '0xbb', amount: 1 }
];

describe.each([
  ['artist-airdrops', DISTRIBUTION_PHASE_AIRDROP_ARTIST, 'artist_airdrops'],
  ['team-airdrops', DISTRIBUTION_PHASE_AIRDROP_TEAM, 'team_airdrops']
])('GET /distributions/:contract/:id/%s', (route, phase, filePrefix) => {
  const path = `/distributions/${CONTRACT}/7/${route}`;
  const signedIn = { 'x-test-wallet': WALLET };

  beforeEach(() => {
    jest.mocked(fetchDistributionPhaseAirdrops).mockReset();
    jest.mocked(authenticateSubscriptionsAdmin).mockReset();
  });

  it('answers 401 before the handler without a signed-in caller', async () => {
    const response = await get(path);
    expect(response.status).toBe(401);
    expect(authenticateSubscriptionsAdmin).not.toHaveBeenCalled();
    expect(fetchDistributionPhaseAirdrops).not.toHaveBeenCalled();
  });

  it('answers 403 to a caller who is not a Subscription Admin', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(false);
    const response = await get(path, signedIn);
    expect(response.status).toBe(403);
    expect(JSON.parse(response.text)).toEqual({
      error: 'Only Subscription Admins can perform this action'
    });
    expect(fetchDistributionPhaseAirdrops).not.toHaveBeenCalled();
  });

  it('answers 400 { success: false } for a card id that is not a number', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
    const response = await get(
      `/distributions/${CONTRACT}/seven/${route}`,
      signedIn
    );
    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toEqual({
      success: false,
      error: 'Invalid id parameter'
    });
    expect(fetchDistributionPhaseAirdrops).not.toHaveBeenCalled();
  });

  it('sends the sorted airdrops as JSON to an admin', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
    jest
      .mocked(fetchDistributionPhaseAirdrops)
      .mockResolvedValue(AIRDROPS as never);

    const response = await get(path, signedIn);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(response.headers.get('vary')).toBe('Accept');
    expect(JSON.parse(response.text)).toEqual(SORTED);
    expect(fetchDistributionPhaseAirdrops).toHaveBeenCalledWith(
      CONTRACT,
      7,
      phase
    );
  });

  it('sends the sorted airdrops as a CSV file when asked for text/csv', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
    jest
      .mocked(fetchDistributionPhaseAirdrops)
      .mockResolvedValue(AIRDROPS as never);

    const response = await get(path, { ...signedIn, accept: 'text/csv' });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/csv; charset=utf-8'
    );
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="${filePrefix}_7.csv"`
    );
    expect(response.headers.get('vary')).toBe('Accept');
    expect(response.text).toBe(
      json2csv(SORTED.map((a) => ({ address: a.wallet, count: a.amount })))
    );
    expect(response.text.split('\n')[0]).toBe('address,count');
    expect(fetchDistributionPhaseAirdrops).toHaveBeenCalledWith(
      CONTRACT,
      7,
      phase
    );
  });
});
