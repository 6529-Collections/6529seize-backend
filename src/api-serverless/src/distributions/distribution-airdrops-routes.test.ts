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
  evictRedisCacheForPathWithTimeout: jest.fn(async () => ({
    success: true,
    elapsed_ms: 0
  }))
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

// The uploads' writes: the service calls are mocked, the mint-log wrappers
// run the write they are given.
jest.mock('@/api/distributions/api.distributions.service', () => ({
  ...jest.requireActual('@/api/distributions/api.distributions.service'),
  insertAutomaticAirdropsForPhase: jest.fn(),
  replaceMemesTeamAirdrops: jest.fn()
}));

jest.mock('@/mint-log/mint-log-recorder', () => {
  const actual = jest.requireActual('@/mint-log/mint-log-recorder');
  return {
    ...actual,
    mintLogRecorder: {
      write: jest.fn((_spec: unknown, write: () => Promise<unknown>) => write())
    }
  };
});

jest.mock('@/mint-log/mint-log-preparation', () => ({
  ...jest.requireActual('@/mint-log/mint-log-preparation'),
  loggedPreparationWrite: jest.fn(
    ({ write }: { write: (ctx: unknown) => Promise<unknown> }) => write({})
  )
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
import {
  insertAutomaticAirdropsForPhase,
  replaceMemesTeamAirdrops
} from '@/api/distributions/api.distributions.service';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { ApiCompliantException } from '@/exceptions';
import { loggedPreparationWrite } from '@/mint-log/mint-log-preparation';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { evictRedisCacheForPathWithTimeout } from '@/redis';

const { json2csv } = require('json-2-csv');

const CONTRACT = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const WALLET = '0x00000000000000000000000000000000000000aa';

// Mounted as in production: the app's JSON body parser (app.ts), then the
// hand-wired distributions router, then the generated routes.
function createTestApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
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
  return request(path, { headers });
}

async function request(
  path: string,
  init: RequestInit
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
      init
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

/**
 * The upload as the admin page sends it: commonApiPost in the frontend's
 * services/api/common-api.ts sends `Content-Type: application/json` and
 * `JSON.stringify({ csv })`.
 */
function upload(
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

const CSV = [
  '0x00000000000000000000000000000000000000bb,2',
  '0x00000000000000000000000000000000000000cc,1'
].join('\n');
const PARSED = [
  { address: '0x00000000000000000000000000000000000000bb', count: 2 },
  { address: '0x00000000000000000000000000000000000000cc', count: 1 }
];

describe.each([
  ['artist-airdrops', 'artist airdrops'],
  ['team-airdrops', 'team airdrops']
])('POST /distributions/:contract/:id/%s', (route, label) => {
  const path = `/distributions/${CONTRACT}/7/${route}`;
  const signedIn = { 'x-test-wallet': WALLET };
  const write =
    route === 'team-airdrops'
      ? replaceMemesTeamAirdrops
      : insertAutomaticAirdropsForPhase;

  beforeAll(() => {
    process.env.REPLICA_CATCHUP_DELAY_AFTER_WRITE = '0';
  });

  afterAll(() => {
    delete process.env.REPLICA_CATCHUP_DELAY_AFTER_WRITE;
  });

  beforeEach(() => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReset();
    jest.mocked(insertAutomaticAirdropsForPhase).mockReset();
    jest.mocked(replaceMemesTeamAirdrops).mockReset();
    jest.mocked(mintLogRecorder.write).mockClear();
    jest.mocked(loggedPreparationWrite).mockClear();
    jest.mocked(evictRedisCacheForPathWithTimeout).mockClear();
  });

  it('answers 401 before the handler without a signed-in caller', async () => {
    const response = await upload(path, { csv: CSV });
    expect(response.status).toBe(401);
    expect(authenticateSubscriptionsAdmin).not.toHaveBeenCalled();
  });

  it('answers 403 to a caller who is not a Subscription Admin', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(false);
    const response = await upload(path, { csv: CSV }, signedIn);
    expect(response.status).toBe(403);
    expect(JSON.parse(response.text)).toEqual({
      error: 'Only Subscription Admins can perform this action'
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('answers 400 { success: false } for a card id that is not a number', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
    const response = await upload(
      `/distributions/${CONTRACT}/seven/${route}`,
      { csv: CSV },
      signedIn
    );
    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toEqual({
      success: false,
      error: 'Invalid id parameter'
    });
  });

  it('answers 400 without the csv field', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
    const response = await upload(path, {}, signedIn);
    expect(response.status).toBe(400);
    expect(JSON.parse(response.text)).toEqual({
      success: false,
      error: 'CSV data is required in request body'
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('writes the parsed airdrops and answers 200 { success: true }', async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
    jest.mocked(write).mockResolvedValue(undefined as never);

    const response = await upload(path, { csv: CSV }, signedIn);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(JSON.parse(response.text)).toEqual({
      success: true,
      message: `Successfully uploaded ${label}`
    });
    if (route === 'team-airdrops') {
      expect(loggedPreparationWrite).toHaveBeenCalledTimes(1);
      expect(replaceMemesTeamAirdrops).toHaveBeenCalledWith(
        CONTRACT,
        7,
        PARSED,
        {}
      );
    } else {
      expect(mintLogRecorder.write).toHaveBeenCalledTimes(1);
      expect(insertAutomaticAirdropsForPhase).toHaveBeenCalledWith(
        CONTRACT,
        7,
        DISTRIBUTION_PHASE_AIRDROP_ARTIST,
        PARSED
      );
    }
    expect(evictRedisCacheForPathWithTimeout).toHaveBeenCalledWith({
      path: `/api/distributions/${CONTRACT}/7/overview`,
      timeoutMs: 1_500
    });
  });

  it("answers 409 { success: false } when Drop Forge's launch safety refuses", async () => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
    jest
      .mocked(write)
      .mockRejectedValue(new LaunchSafetyError('The launch is running'));

    const response = await upload(path, { csv: CSV }, signedIn);

    expect(response.status).toBe(409);
    expect(JSON.parse(response.text)).toEqual({
      success: false,
      error: 'The launch is running'
    });
    expect(evictRedisCacheForPathWithTimeout).not.toHaveBeenCalled();
  });
});
