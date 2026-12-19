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
  fetchDetailsForConsolidationKey: jest.fn(),
  fetchFinalSubscription: jest.fn(),
  fetchFinalSubscriptionsByPhase: jest.fn(),
  fetchLogsForConsolidationKey: jest.fn(),
  fetchRedeemedSubscriptionsForConsolidationKey: jest.fn(),
  fetchTopUpsForConsolidationKey: jest.fn(),
  fetchUpcomingMemeSubscriptions: jest.fn(),
  fetchUpcomingMemeSubscriptionStatusForConsolidationKey: jest.fn(),
  fetchMemeSubscriptionCount: jest.fn(),
  fetchPastMemeSubscriptionCounts: jest.fn(),
  fetchRedeemedMemeSubscriptionCountsDownload: jest.fn(),
  fetchSubscriptionUploads: jest.fn(),
  fetchUpcomingMemeSubscriptionCounts: jest.fn()
}));
jest.mock('@/db-api', () => ({
  ...jest.requireActual('@/db-api'),
  fetchEns: jest.fn()
}));
jest.mock('@/delegationsLoop/db.delegations', () => ({
  ...jest.requireActual('@/delegationsLoop/db.delegations'),
  fetchAirdropAddressForConsolidationKey: jest.fn()
}));
jest.mock('@/subscriptions-identity/identity/subscription-tables', () => ({
  ...jest.requireActual(
    '@/subscriptions-identity/identity/subscription-tables'
  ),
  subscriptionReadScope: jest.fn()
}));

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { fetchEns } from '@/db-api';
import { fetchAirdropAddressForConsolidationKey } from '@/delegationsLoop/db.delegations';
import { subscriptionReadScope } from '@/subscriptions-identity/identity/subscription-tables';
import {
  fetchDetailsForConsolidationKey,
  fetchFinalSubscription,
  fetchFinalSubscriptionsByPhase,
  fetchLogsForConsolidationKey,
  fetchMemeSubscriptionCount,
  fetchPastMemeSubscriptionCounts,
  fetchRedeemedMemeSubscriptionCountsDownload,
  fetchRedeemedSubscriptionsForConsolidationKey,
  fetchSubscriptionUploads,
  fetchTopUpsForConsolidationKey,
  fetchUpcomingMemeSubscriptionCounts,
  fetchUpcomingMemeSubscriptions,
  fetchUpcomingMemeSubscriptionStatusForConsolidationKey
} from '@/api/subscriptions/api.subscriptions.db';
import { BadRequestException } from '@/exceptions';
import type { NFTSubscription } from '@/api/generated/models/NFTSubscription';
import type { SubscriptionDetails } from '@/api/generated/models/SubscriptionDetails';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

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

  describe('text answers kept as they are', () => {
    const KEY = '0xabc-0xdef';
    const CONTRACT = '0x33fd426905f149f8376e227d0c9d3340aad17af1';

    it('reads a meme status for a lowercased key, cached', async () => {
      const status = { subscribed: true, eligibility: 1, count: 2 };
      jest
        .mocked(fetchUpcomingMemeSubscriptionStatusForConsolidationKey)
        .mockResolvedValue(status as never);

      const answer = await get(
        '/subscriptions/consolidation/upcoming-memes/400/0xABC-0xDEF'
      );

      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual(status);
      expect(answer.headers.get('x-test-request-cache')).toBe('yes');
      expect(
        fetchUpcomingMemeSubscriptionStatusForConsolidationKey
      ).toHaveBeenCalledWith(KEY, 400);
    });

    it.each(['0', 'abc'])(
      'answers meme %s with the plain text error',
      async (memeId) => {
        const answer = await get(
          `/subscriptions/consolidation/upcoming-memes/${memeId}/${KEY}`
        );

        expect(answer).toMatchObject({ status: 400, text: 'Invalid meme ID' });
        expect(answer.headers.get('content-type')).toBe(
          'text/html; charset=utf-8'
        );
        expect(
          fetchUpcomingMemeSubscriptionStatusForConsolidationKey
        ).not.toHaveBeenCalled();
      }
    );

    it('passes a dropped meme through as the JSON error', async () => {
      jest
        .mocked(fetchUpcomingMemeSubscriptionStatusForConsolidationKey)
        .mockRejectedValue(
          new BadRequestException('Meme #400 already dropped.')
        );

      await expect(
        get(`/subscriptions/consolidation/upcoming-memes/400/${KEY}`)
      ).resolves.toMatchObject({
        status: 400,
        text: JSON.stringify({ error: 'Meme #400 already dropped.' })
      });
    });

    it.each([
      ['phase 1', 'Phase 1'],
      ['PHASE0', 'Phase 0'],
      ['public phase', 'Public'],
      ['  Allowlist  ', 'Allowlist']
    ])('reads phase airdrops for %j as %j', async (phase, expected) => {
      const airdrops = [
        { wallet: '0x0000000000000000000000000000000000000abc', amount: 2 }
      ];
      jest.mocked(fetchFinalSubscriptionsByPhase).mockResolvedValue(airdrops);

      const answer = await get(
        `/subscriptions/final/${CONTRACT}/7/phases/${encodeURIComponent(phase)}`
      );

      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual(airdrops);
      expect(answer.headers.get('x-test-request-cache')).toBeNull();
      expect(fetchFinalSubscriptionsByPhase).toHaveBeenCalledWith(
        CONTRACT,
        7,
        expected
      );
    });

    it('answers a phase read for a bad token with plain text', async () => {
      const answer = await get(`/subscriptions/final/${CONTRACT}/x/phases/p1`);

      expect(answer).toMatchObject({ status: 400, text: 'Invalid token ID' });
      expect(answer.headers.get('content-type')).toBe(
        'text/html; charset=utf-8'
      );
      expect(fetchFinalSubscriptionsByPhase).not.toHaveBeenCalled();
    });

    it('reads a final subscription for a lowercased key', async () => {
      const subscription = {
        consolidation_key: KEY,
        contract: CONTRACT,
        token_id: 7,
        subscribed_count: 1,
        airdrop_address: '0x1',
        balance: 0
      };
      jest
        .mocked(fetchFinalSubscription)
        .mockResolvedValue(subscription as never);

      const answer = await get(
        `/subscriptions/consolidation/final/0xABC-0xDEF/${CONTRACT}/7`
      );

      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual(subscription);
      expect(answer.headers.get('x-test-request-cache')).toBeNull();
      expect(fetchFinalSubscription).toHaveBeenCalledWith(KEY, CONTRACT, 7);
    });

    it('answers a missing final subscription with plain text', async () => {
      jest.mocked(fetchFinalSubscription).mockResolvedValue(null as never);

      const answer = await get(
        `/subscriptions/consolidation/final/${KEY}/${CONTRACT}/7`
      );

      expect(answer).toMatchObject({ status: 404, text: 'Not found' });
      expect(answer.headers.get('content-type')).toBe(
        'text/html; charset=utf-8'
      );
    });

    it('answers a final read for a bad token with plain text', async () => {
      const answer = await get(
        `/subscriptions/consolidation/final/${KEY}/${CONTRACT}/x`
      );

      expect(answer).toMatchObject({ status: 400, text: 'Invalid token ID' });
      expect(fetchFinalSubscription).not.toHaveBeenCalled();
    });
  });

  describe('consolidation reads moved in wave 4 PR 3', () => {
    const KEY = '0xabc-0xdef';
    const TEXT = 'text/html; charset=utf-8';

    it('reads details for a lowercased key, cached', async () => {
      const details = {
        consolidation_key: KEY,
        last_update: 0,
        balance: 0.5,
        automatic: true,
        subscribe_all_editions: false,
        subscription_eligibility_count: 1
      };
      jest
        .mocked(fetchDetailsForConsolidationKey)
        .mockResolvedValue(details as never);

      const answer = await get(
        '/subscriptions/consolidation/details/0xABC-0xDEF'
      );

      expect(answer.status).toBe(200);
      expect(answer.text).toBe(JSON.stringify(details));
      expect(answer.headers.get('x-test-request-cache')).toBe('yes');
      expect(fetchDetailsForConsolidationKey).toHaveBeenCalledWith(KEY);
    });

    it.each([
      ['details', fetchDetailsForConsolidationKey],
      ['top-up', fetchTopUpsForConsolidationKey],
      ['logs', fetchLogsForConsolidationKey],
      ['redeemed', fetchRedeemedSubscriptionsForConsolidationKey]
    ])(
      'answers %s with plain text Not found when nothing comes back',
      async (read, fetcher) => {
        jest.mocked(fetcher).mockResolvedValue(null as never);

        const answer = await get(`/subscriptions/consolidation/${read}/${KEY}`);

        expect(answer).toMatchObject({ status: 404, text: 'Not found' });
        expect(answer.headers.get('content-type')).toBe(TEXT);
      }
    );

    it.each([
      ['top-up', fetchTopUpsForConsolidationKey, 'yes'],
      ['logs', fetchLogsForConsolidationKey, null],
      ['redeemed', fetchRedeemedSubscriptionsForConsolidationKey, null]
    ])('pages %s with the request values', async (read, fetcher, cached) => {
      jest.mocked(fetcher).mockResolvedValue(page as never);

      const answer = await get(
        `/subscriptions/consolidation/${read}/0xABC-0xDEF?page_size=5&page=2`
      );

      expect(answer.status).toBe(200);
      expect(answer.text).toBe(JSON.stringify(page));
      expect(answer.headers.get('x-test-request-cache')).toBe(cached);
      expect(fetcher).toHaveBeenCalledWith(KEY, 5, 2);
    });

    it.each([
      ['top-up', fetchTopUpsForConsolidationKey],
      ['logs', fetchLogsForConsolidationKey],
      ['redeemed', fetchRedeemedSubscriptionsForConsolidationKey]
    ])(
      'pages %s from the defaults on values it cannot read',
      async (read, fetcher) => {
        jest.mocked(fetcher).mockResolvedValue(page as never);

        const answer = await get(
          `/subscriptions/consolidation/${read}/${KEY}?page_size=abc&page=0`
        );

        expect(answer.status).toBe(200);
        expect(fetcher).toHaveBeenCalledWith(KEY, 20, 1);
      }
    );

    it.each([
      ['', 3],
      ['?card_count=abc', 3],
      ['?card_count=5', 5]
    ])(
      'reads upcoming memes for a lowercased key%s, cached',
      async (query, cardCount) => {
        const upcoming: NFTSubscription[] = [
          {
            consolidation_key: KEY,
            contract: '0x33',
            token_id: 401,
            subscribed: true,
            subscribed_count: 1
          }
        ];
        jest.mocked(fetchUpcomingMemeSubscriptions).mockResolvedValue(upcoming);

        const answer = await get(
          `/subscriptions/consolidation/upcoming-memes/0xABC-0xDEF${query}`
        );

        expect(answer.status).toBe(200);
        expect(answer.text).toBe(JSON.stringify(upcoming));
        expect(answer.headers.get('content-type')).toBe(
          'application/json; charset=utf-8'
        );
        expect(answer.headers.get('x-test-request-cache')).toBe('yes');
        expect(fetchUpcomingMemeSubscriptions).toHaveBeenCalledWith(
          KEY,
          cardCount
        );
      }
    );

    it('reads the airdrop address through the identity scope, uncached', async () => {
      jest
        .mocked(subscriptionReadScope)
        .mockResolvedValue({ consolidationKey: 'scope-key' } as never);
      jest.mocked(fetchAirdropAddressForConsolidationKey).mockResolvedValue({
        tdh_wallet: '0x1',
        airdrop_address: '0x2'
      } as never);
      jest
        .mocked(fetchEns)
        .mockResolvedValueOnce([{ display: 'one.eth' }] as never)
        .mockResolvedValueOnce([] as never);

      const answer = await get(
        '/subscriptions/consolidation/0xABC-0xDEF/airdrop-address'
      );

      expect(answer.status).toBe(200);
      expect(answer.text).toBe(
        '{"tdh_wallet":{"address":"0x1","ens":"one.eth"},' +
          '"airdrop_address":{"address":"0x2","ens":""}}'
      );
      expect(answer.headers.get('x-test-request-cache')).toBeNull();
      expect(subscriptionReadScope).toHaveBeenCalledWith(KEY);
      expect(fetchAirdropAddressForConsolidationKey).toHaveBeenCalledWith(
        'scope-key'
      );
      expect(fetchEns).toHaveBeenNthCalledWith(1, '0x1');
      expect(fetchEns).toHaveBeenNthCalledWith(2, '0x2');
    });

    describe('route order on the shared paths', () => {
      beforeEach(() => {
        jest
          .mocked(subscriptionReadScope)
          .mockResolvedValue({ consolidationKey: 'k' } as never);
        jest.mocked(fetchAirdropAddressForConsolidationKey).mockResolvedValue({
          tdh_wallet: '0x1',
          airdrop_address: '0x2'
        } as never);
        jest.mocked(fetchEns).mockResolvedValue([] as never);
      });

      it('gives coverage/airdrop-address to the airdrop read', async () => {
        const answer = await get(
          '/subscriptions/consolidation/coverage/airdrop-address'
        );

        expect(answer.status).toBe(200);
        expect(subscriptionReadScope).toHaveBeenCalledWith('coverage');
      });

      it('gives details/airdrop-address to the details read', async () => {
        const details: SubscriptionDetails = {
          consolidation_key: 'airdrop-address',
          last_update: 0,
          balance: 0,
          automatic: false,
          subscribe_all_editions: false,
          subscription_eligibility_count: 1
        };
        jest.mocked(fetchDetailsForConsolidationKey).mockResolvedValue(details);

        const answer = await get(
          '/subscriptions/consolidation/details/airdrop-address'
        );

        expect(answer.status).toBe(200);
        expect(fetchDetailsForConsolidationKey).toHaveBeenCalledWith(
          'airdrop-address'
        );
        expect(subscriptionReadScope).not.toHaveBeenCalled();
      });
    });
  });
});
