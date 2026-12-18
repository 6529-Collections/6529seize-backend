const mockCacheStore = new Map<string, string>();
const mockFetchDistributionOverview = jest.fn();

jest.mock('@/redis', () => ({
  redisGet: jest.fn(async (key: string) => {
    const stored = mockCacheStore.get(key);
    return stored ? JSON.parse(stored) : null;
  }),
  redisSetJson: jest.fn(async (key: string, value: unknown) => {
    mockCacheStore.set(key, JSON.stringify(value));
  }),
  evictRedisCacheForPathWithTimeout: jest.fn()
}));

jest.mock('@/api/auth/auth', () => {
  const { UnauthorisedException } = jest.requireActual('@/exceptions');
  return {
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
      },
    maybeAuthenticatedUser:
      () => (_req: unknown, _res: unknown, next: () => void) =>
        next(),
    getAuthenticationContext: jest.fn(),
    getAuthenticatedWalletOrNull: (req: { user?: { wallet: string } }) =>
      req.user?.wallet.toLowerCase() ?? null,
    getWalletOrThrow: jest.fn()
  };
});

jest.mock('@/api/distributions/api.distributions.db', () => ({
  fetchDistributionOverview: mockFetchDistributionOverview,
  fetchDistributionPhaseAirdrops: jest.fn(),
  fetchDistributionPhases: jest.fn(),
  fetchDistributions: jest.fn()
}));

jest.mock('@/api/distributions/api.distributions.service', () => ({
  insertAutomaticAirdropsForPhase: jest.fn(),
  populateDistributionNormalized: jest.fn(),
  replaceMemesTeamAirdrops: jest.fn()
}));

jest.mock('@/api/distributions/github-distribution.service', () => ({
  githubDistributionService: { uploadDistributionForCard: jest.fn() }
}));

jest.mock('@/mint-log/mint-log-recorder', () => ({
  mintLogRecorder: { write: jest.fn() }
}));

jest.mock('@/mint-log/mint-log-preparation', () => ({
  loggedPreparationWrite: jest.fn(),
  loggedPreparationReset: jest.fn()
}));

import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { sendApiError } from '@/api/api-error-middleware';
import { cacheKey } from '@/api/api-helpers';
import { ApiCompliantException } from '@/exceptions';
import { MEMES_CONTRACT } from '@/constants';
import { fetchDistributionPhaseAirdrops } from '@/api/distributions/api.distributions.db';
import { replaceMemesTeamAirdrops } from '@/api/distributions/api.distributions.service';
import { loggedPreparationWrite } from '@/mint-log/mint-log-preparation';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { evictRedisCacheForPathWithTimeout, redisGet } from '@/redis';
import { githubDistributionService } from '@/api/distributions/github-distribution.service';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import router from '@/api/distributions/api.distributions.routes';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';

const ADMIN_WALLET = '0x00000000000000000000000000000000000000aa';
const NON_ADMIN_WALLET = '0x00000000000000000000000000000000000000bb';
const CONTRACT = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const OVERVIEW_PATH = `/api/distributions/${CONTRACT}/7/overview`;
const ADMIN_OVERVIEW = { phases: [{ name: 'Phase 0', total: 123 }] };

// The overview is a generated route; the github-upload write that evicts its
// cache is still hand-wired. Both mount as in production: hand-wired first.
function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  app.use('/api', generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      sendApiError(err, res);
      return;
    }
    res.status(500).send({ error: 'Something went wrong...' });
  });
  return app;
}

async function withServer<T>(
  callback: (baseUrl: string) => Promise<T>
): Promise<T> {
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
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function getOverview(
  baseUrl: string,
  wallet?: string,
  path: string = OVERVIEW_PATH
) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: wallet ? { 'x-test-wallet': wallet } : {}
  });
  return {
    status: response.status,
    cache: response.headers.get('x-cache'),
    body: await response.json()
  };
}

async function waitForCachedOverview() {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (mockCacheStore.size > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for the overview cache entry');
}

describe('Network Museum recipient lookup', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(fetchDistributionPhaseAirdrops).mockReset();
  });

  it.each([
    { contract: MEMES_CONTRACT, wallet: undefined, status: 401 },
    { contract: NON_ADMIN_WALLET, wallet: ADMIN_WALLET, status: 403 },
    { contract: MEMES_CONTRACT, wallet: ADMIN_WALLET, status: 400 }
  ])(
    'returns $status for a claim with no allocation',
    async ({ contract, wallet, status }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        DROP_FORGE_STAGE: 'prod',
        CLAIMS_ADMIN_WALLETS: ADMIN_WALLET
      });
      jest.mocked(fetchDistributionPhaseAirdrops).mockResolvedValue([]);
      await withServer(async (baseUrl) => {
        const response = await fetch(
          `${baseUrl}/api/drop-forge/launches/${contract}/595/network-museum-airdrop`,
          { headers: wallet ? { 'x-test-wallet': wallet } : {} }
        );
        expect(response.status).toBe(status);
        expect(fetchDistributionPhaseAirdrops).toHaveBeenCalledTimes(
          status === 400 ? 1 : 0
        );
      });
    }
  );
});

describe('GET /distributions/:contract/:id/overview authorization', () => {
  const originalAdminWallets = process.env.DISTRIBUTION_ADMIN_WALLETS;

  beforeAll(() => {
    process.env.DISTRIBUTION_ADMIN_WALLETS = ADMIN_WALLET;
  });

  afterAll(() => {
    if (originalAdminWallets === undefined) {
      delete process.env.DISTRIBUTION_ADMIN_WALLETS;
    } else {
      process.env.DISTRIBUTION_ADMIN_WALLETS = originalAdminWallets;
    }
  });

  beforeEach(() => {
    mockCacheStore.clear();
    mockFetchDistributionOverview.mockReset();
    mockFetchDistributionOverview.mockResolvedValue(ADMIN_OVERVIEW);
    jest.mocked(redisGet).mockClear();
  });

  it('returns a conflict when an admin uploads a Team CSV for a Network Museum claim', async () => {
    jest
      .mocked(loggedPreparationWrite)
      .mockImplementationOnce((args) => args.write({}));
    jest
      .mocked(replaceMemesTeamAirdrops)
      .mockRejectedValueOnce(
        new LaunchSafetyError(
          'Team airdrops are unavailable under the Network Museum policy'
        )
      );
    await withServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/distributions/${MEMES_CONTRACT}/595/team-airdrops`,
        {
          method: 'POST',
          headers: {
            'x-test-wallet': ADMIN_WALLET,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ csv: `${ADMIN_WALLET},1` })
        }
      );
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error: 'Team airdrops are unavailable under the Network Museum policy'
      });
    });
  });

  it('serves the overview to admins and caches it', async () => {
    await withServer(async (baseUrl) => {
      const first = await getOverview(baseUrl, ADMIN_WALLET);
      expect(first).toMatchObject({
        status: 200,
        cache: 'MISS',
        body: ADMIN_OVERVIEW
      });
      await waitForCachedOverview();

      const second = await getOverview(baseUrl, ADMIN_WALLET);
      expect(second).toMatchObject({
        status: 200,
        cache: 'HIT',
        body: ADMIN_OVERVIEW
      });
      expect(mockFetchDistributionOverview).toHaveBeenCalledTimes(1);
      // The handler gets the same arguments as the hand-wired route gave it.
      expect(mockFetchDistributionOverview).toHaveBeenCalledWith(CONTRACT, 7);
    });
  });

  it('answers a card id that is not a number with the old 400 body', async () => {
    await withServer(async (baseUrl) => {
      const response = await getOverview(
        baseUrl,
        ADMIN_WALLET,
        `/api/distributions/${CONTRACT}/seven/overview`
      );
      expect(response).toMatchObject({
        status: 400,
        body: { success: false, error: 'Invalid id parameter' }
      });
      expect(mockFetchDistributionOverview).not.toHaveBeenCalled();
    });
  });

  it('refreshes the overview when publish succeeds and the mint log then throws', async () => {
    const publishedOverview = {
      ...ADMIN_OVERVIEW,
      github_publication: { folder: 'card7', photos_changed: false }
    };
    jest
      .mocked(githubDistributionService.uploadDistributionForCard)
      .mockImplementationOnce(async () => {
        mockFetchDistributionOverview.mockResolvedValue(publishedOverview);
        return {
          success: true,
          message: 'Distribution uploaded to GitHub',
          github_folder: 'card7',
          uploaded_files: ['card7/Meme_Card_7.pdf'],
          deleted_files: []
        };
      });
    jest
      .mocked(mintLogRecorder.write)
      .mockImplementationOnce(async (_spec, run) => {
        await run();
        throw new Error('Mint log unavailable after publish');
      });
    jest
      .mocked(evictRedisCacheForPathWithTimeout)
      .mockImplementationOnce(async ({ path }) => {
        mockCacheStore.delete(cacheKey({ originalUrl: path } as Request));
        return { success: true, elapsed_ms: 0 };
      });

    await withServer(async (baseUrl) => {
      await getOverview(baseUrl, ADMIN_WALLET);
      await waitForCachedOverview();
      const publish = await fetch(
        `${baseUrl}/api/distributions/${CONTRACT}/7/github-upload`,
        { method: 'POST', headers: { 'x-test-wallet': ADMIN_WALLET } }
      );

      expect(publish.status).toBe(500);
      expect(evictRedisCacheForPathWithTimeout).toHaveBeenCalledWith(
        expect.objectContaining({ path: OVERVIEW_PATH })
      );
      expect(await getOverview(baseUrl, ADMIN_WALLET)).toMatchObject({
        status: 200,
        cache: 'MISS',
        body: publishedOverview
      });
    });
  });

  it('rejects non-admins even when an admin response is already cached', async () => {
    await withServer(async (baseUrl) => {
      await getOverview(baseUrl, ADMIN_WALLET);
      await waitForCachedOverview();
      mockFetchDistributionOverview.mockClear();
      jest.mocked(redisGet).mockClear();

      const response = await getOverview(baseUrl, NON_ADMIN_WALLET);

      expect(response.status).toBe(403);
      expect(response.cache).toBeNull();
      expect(response.body).toEqual({
        error: 'Only Subscription Admins can fetch distribution overview'
      });
      // Authorization runs before the cache is consulted.
      expect(redisGet).not.toHaveBeenCalled();
      expect(mockFetchDistributionOverview).not.toHaveBeenCalled();
    });
  });

  it('rejects non-admins for an entry seeded directly in the cache', async () => {
    mockCacheStore.set(
      cacheKey({ originalUrl: OVERVIEW_PATH } as Request),
      JSON.stringify({
        __requestCache: true,
        statusCode: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify(ADMIN_OVERVIEW)).toString('base64')
      })
    );

    await withServer(async (baseUrl) => {
      const nonAdmin = await getOverview(baseUrl, NON_ADMIN_WALLET);
      expect(nonAdmin.status).toBe(403);
      expect(nonAdmin.body).not.toMatchObject(ADMIN_OVERVIEW);

      const admin = await getOverview(baseUrl, ADMIN_WALLET);
      expect(admin).toMatchObject({
        status: 200,
        cache: 'HIT',
        body: ADMIN_OVERVIEW
      });
    });
  });

  it('rejects unauthenticated callers before touching the cache', async () => {
    await withServer(async (baseUrl) => {
      const response = await getOverview(baseUrl);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Needs authentication' });
      expect(redisGet).not.toHaveBeenCalled();
      expect(mockFetchDistributionOverview).not.toHaveBeenCalled();
    });
  });
});
