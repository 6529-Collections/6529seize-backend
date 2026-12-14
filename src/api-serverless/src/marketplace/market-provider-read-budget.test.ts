jest.mock('@/api/auth/auth', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('@/api/auth/access-token-wallet', () => ({
  getVerifiedAccessTokenWalletOrNull: (authorization: unknown) =>
    authorization === 'Bearer valid-token'
      ? '0xAbC0000000000000000000000000000000000001'
      : null
}));

import fc from 'fast-check';
import type { Request } from 'express';
import { InMemoryTokenBuckets } from '@/api/ws/ws-frame-budget';
import { Logger } from '@/logging';
import { RedisTokenBucket } from '@/redis';
import {
  MARKET_PROVIDER_BUSY_CODE,
  MARKET_PROVIDER_READ_ANONYMOUS_DEFAULT,
  MARKET_PROVIDER_READ_CALLER_DEFAULT,
  MarketProviderBusyException,
  MarketProviderReadBudget,
  MarketProviderReadCaller,
  MarketProviderReadLimits,
  marketProviderReadCaller,
  marketProviderReadLimits,
  MarketProviderReadRejectionReporter,
  takeMarketProviderRead
} from './market-provider-read-budget';

const DEFAULT_LIMITS: MarketProviderReadLimits = {
  enabled: true,
  caller: MARKET_PROVIDER_READ_CALLER_DEFAULT,
  anonymous: MARKET_PROVIDER_READ_ANONYMOUS_DEFAULT
};

const anon = (n: number): MarketProviderReadCaller => ({
  key: `ip:203.0.113.${n}`,
  anonymous: true
});

/**
 * Budgets for several API containers that share one store, as they share
 * Redis in production: the store is the same token buckets Redis runs.
 */
function containers(count: number, limits = DEFAULT_LIMITS) {
  const store = new InMemoryTokenBuckets();
  let now = 0;
  const shared = async (buckets: readonly RedisTokenBucket[], at: number) =>
    store.take(buckets, at);
  const budgets = Array.from(
    { length: count },
    () =>
      new MarketProviderReadBudget(
        shared,
        new InMemoryTokenBuckets(),
        () => now,
        () => limits,
        new MarketProviderReadRejectionReporter(60_000, () => now)
      )
  );
  return {
    budgets,
    setNow: (at: number) => {
      now = at;
    }
  };
}

interface Outcome {
  admitted: number;
  rejected: MarketProviderBusyException[];
  admittedAt: number[];
}

async function replay(
  requests: readonly { at: number; caller: MarketProviderReadCaller }[],
  limits = DEFAULT_LIMITS,
  containerCount = 4
): Promise<Outcome> {
  const { budgets, setNow } = containers(containerCount, limits);
  const sorted = [...requests].sort((a, b) => a.at - b.at);
  const outcome: Outcome = { admitted: 0, rejected: [], admittedAt: [] };
  for (let i = 0; i < sorted.length; i++) {
    setNow(sorted[i].at);
    try {
      await budgets[i % budgets.length].take(sorted[i].caller);
      outcome.admitted++;
      outcome.admittedAt.push(sorted[i].at);
    } catch (error) {
      if (!(error instanceof MarketProviderBusyException)) throw error;
      outcome.rejected.push(error);
    }
  }
  return outcome;
}

/** `count` requests from `caller`, evenly spaced from `start` over `spanMs`. */
function evenly(
  caller: MarketProviderReadCaller,
  start: number,
  spanMs: number,
  count: number
) {
  return Array.from({ length: count }, (_, i) => ({
    at: start + Math.floor((i * spanMs) / count),
    caller
  }));
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('market provider read budget', () => {
  it('answers a burst spread over several addresses with 429 and Retry-After', async () => {
    // The 14 December shape: 8 addresses, about 47 reads a minute each,
    // under one a second per address, for ten minutes.
    const requests = Array.from({ length: 8 }, (_, a) =>
      evenly(anon(a), a * 150, 10 * 60_000, 470)
    ).flat();
    const outcome = await replay(requests);

    expect(outcome.rejected.length).toBeGreaterThan(requests.length / 2);
    for (const rejection of outcome.rejected) {
      expect(rejection.getStatusCode()).toBe(429);
      expect(rejection.code).toBe(MARKET_PROVIDER_BUSY_CODE);
      expect(rejection.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }
    // At most the shared anonymous burst plus its refill reach the provider.
    expect(outcome.admitted).toBeLessThanOrEqual(40 + 2 * 600);
    const lastMinute = outcome.admittedAt.filter((at) => at >= 9 * 60_000);
    expect(lastMinute.length).toBeLessThanOrEqual(120 + 1);
  });

  it('needs the shared bucket: per-address limits alone let twice as much through', async () => {
    const requests = Array.from({ length: 8 }, (_, a) =>
      evenly(anon(a), a * 150, 10 * 60_000, 470)
    ).flat();
    const perAddressOnly = await replay(requests, {
      ...DEFAULT_LIMITS,
      anonymous: { burst: 1_000_000, perSecond: 1_000_000 }
    });
    const lastMinute = perAddressOnly.admittedAt.filter(
      (at) => at >= 9 * 60_000
    );
    // Eight addresses at 30 a minute each.
    expect(lastMinute.length).toBeGreaterThanOrEqual(8 * 30 - 8);
  });

  it('leaves the busiest address seen in prod alone: 40 reads in one minute', async () => {
    const outcome = await replay(evenly(anon(1), 0, 60_000, 40));
    expect(outcome.rejected).toHaveLength(0);
  });

  it('leaves a listings poller alone: 45 pages in 25 seconds every 5 minutes', async () => {
    const poller = anon(2);
    const requests = Array.from({ length: 12 }, (_, i) =>
      evenly(poller, i * 5 * 60_000, 25_000, 45)
    ).flat();
    const outcome = await replay(requests);
    expect(outcome.rejected).toHaveLength(0);
  });

  it('leaves the peak minute seen in prod alone: 78 anonymous reads from many addresses', async () => {
    const requests = [];
    for (let i = 0; i < 12; i++) {
      const start = i * 5 * 60_000;
      // The poller's pages, plus 33 people's reads in the same minute...
      requests.push(...evenly(anon(2), start, 25_000, 45));
      for (let p = 0; p < 33; p++)
        requests.push({ at: start + p * 1800, caller: anon(100 + p) });
      // ...and the median of five a minute for the rest of the five minutes.
      for (let m = 1; m < 5; m++)
        for (let p = 0; p < 5; p++)
          requests.push({
            at: start + m * 60_000 + p * 12_000,
            caller: anon(150 + p)
          });
    }
    const outcome = await replay(requests);
    expect(outcome.rejected).toHaveLength(0);
  });

  it('admits at most the configured rates for any request pattern', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            gap: fc.integer({ min: 0, max: 2_000 }),
            address: fc.integer({ min: 0, max: 19 })
          }),
          { minLength: 1, maxLength: 400 }
        ),
        async (pattern) => {
          let at = 0;
          const requests = pattern.map(({ gap, address }) => {
            at += gap;
            return { at, caller: anon(address) };
          });
          const outcome = await replay(requests);
          const seconds = at / 1000;
          expect(outcome.admitted).toBeLessThanOrEqual(
            Math.floor(40 + 2 * seconds)
          );
          const perAddress = new Map<string, number>();
          const { budgets, setNow } = containers(1);
          for (const request of requests) {
            setNow(request.at);
            try {
              await budgets[0].take(request.caller);
              perAddress.set(
                request.caller.key,
                (perAddress.get(request.caller.key) ?? 0) + 1
              );
            } catch {
              // Rejected reads take nothing.
            }
          }
          for (const admitted of Array.from(perAddress.values()))
            expect(admitted).toBeLessThanOrEqual(
              Math.floor(50 + 0.5 * seconds)
            );
        }
      ),
      { numRuns: 60 }
    );
  });

  it('keeps signed-in callers out of the shared anonymous bucket', async () => {
    const { budgets, setNow } = containers(1);
    setNow(0);
    for (let a = 0; a < 40; a++) await budgets[0].take(anon(a));
    await expect(budgets[0].take(anon(41))).rejects.toBeInstanceOf(
      MarketProviderBusyException
    );
    await expect(
      budgets[0].take({ key: 'wallet:0xabc', anonymous: false })
    ).resolves.toBeUndefined();
  });

  it('limits each signed-in wallet on its own budget', async () => {
    const wallet = { key: 'wallet:0xabc', anonymous: false };
    const outcome = await replay(
      evenly(wallet, 0, 1_000, 60),
      DEFAULT_LIMITS,
      1
    );
    expect(outcome.admitted).toBe(50);
    expect(outcome.rejected[0].retryAfterSeconds).toBe(2);
  });

  it('keeps limiting in this container while Redis is unreachable', async () => {
    const budget = new MarketProviderReadBudget(
      async () => {
        throw new Error('redis down');
      },
      new InMemoryTokenBuckets(),
      () => 0,
      () => DEFAULT_LIMITS
    );
    for (let i = 0; i < 40; i++) await budget.take(anon(1));
    await expect(budget.take(anon(1))).rejects.toBeInstanceOf(
      MarketProviderBusyException
    );
  });

  it('does nothing when turned off', async () => {
    const take = jest.fn();
    const budget = new MarketProviderReadBudget(
      take,
      new InMemoryTokenBuckets(),
      () => 0,
      () => ({ ...DEFAULT_LIMITS, enabled: false })
    );
    for (let i = 0; i < 200; i++) await budget.take(anon(1));
    expect(take).not.toHaveBeenCalled();
  });

  it('logs rejections at most once a minute per container', async () => {
    const warn = jest.mocked(Logger.prototype.warn);
    const requests = evenly(anon(1), 0, 30_000, 120);
    await replay(requests, DEFAULT_LIMITS, 1);
    const lines = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('[MARKET_PROVIDER_READ_BUDGET]'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0].split(' ').slice(1).join(' '))).toMatchObject({
      rejected: 1,
      anonymous: 1,
      authenticated: 0
    });
  });
});

describe('market provider read limits', () => {
  it('defaults to the documented budgets', () => {
    expect(marketProviderReadLimits({})).toEqual(DEFAULT_LIMITS);
  });

  it('reads overrides and ignores invalid values', () => {
    expect(
      marketProviderReadLimits({
        MARKET_PROVIDER_READ_BUDGET_ENABLED: 'false',
        MARKET_PROVIDER_READ_CALLER_BURST: '80',
        MARKET_PROVIDER_READ_CALLER_PER_SECOND: 'fast',
        MARKET_PROVIDER_READ_ANONYMOUS_BURST: '-1',
        MARKET_PROVIDER_READ_ANONYMOUS_PER_SECOND: '3.5'
      })
    ).toEqual({
      enabled: false,
      caller: { burst: 80, perSecond: 0.5 },
      anonymous: { burst: 40, perSecond: 3.5 }
    });
  });
});

describe('market provider read caller', () => {
  const request = (sourceIp: string, authorization?: string) =>
    ({
      headers: authorization ? { authorization } : {},
      requestContext: { identity: { sourceIp } }
    }) as unknown as Request;

  it('charges a valid access token to its wallet', () => {
    expect(
      marketProviderReadCaller(request('198.51.100.7', 'Bearer valid-token'))
    ).toEqual({
      key: 'wallet:0xabc0000000000000000000000000000000000001',
      anonymous: false
    });
  });

  it('charges other requests to the source address, IPv6 by /64', () => {
    expect(
      marketProviderReadCaller(request('198.51.100.7', 'Bearer expired'))
    ).toEqual({ key: 'ip:198.51.100.7', anonymous: true });
    expect(marketProviderReadCaller(request('2001:db8:1:2:aaaa::1'))).toEqual(
      marketProviderReadCaller(request('2001:db8:1:2:bbbb::9'))
    );
  });

  it('spends the read of the request caller', async () => {
    const take = jest.fn().mockResolvedValue(undefined);
    await takeMarketProviderRead(request('198.51.100.7'), {
      take
    } as unknown as MarketProviderReadBudget);
    expect(take).toHaveBeenCalledWith({
      key: 'ip:198.51.100.7',
      anonymous: true
    });
  });
});
