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
  MARKET_PROVIDER_READ_DEFAULTS,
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
  ...MARKET_PROVIDER_READ_DEFAULTS
};

const address = (n: number) => `ip:203.0.${Math.floor(n / 256)}.${n % 256}`;

const anon = (n: number): MarketProviderReadCaller => ({
  address: address(n),
  wallet: null
});

const signedIn = (n: number, wallet: number): MarketProviderReadCaller => ({
  address: address(n),
  wallet: `wallet:0x${wallet.toString(16).padStart(40, '0')}`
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

interface ReplayRequest {
  at: number;
  caller: MarketProviderReadCaller;
}

interface Outcome {
  admitted: number;
  rejected: MarketProviderBusyException[];
  admittedAt: number[];
  rejectedRequests: ReplayRequest[];
}

async function replay(
  requests: readonly ReplayRequest[],
  limits = DEFAULT_LIMITS,
  containerCount = 4
): Promise<Outcome> {
  const { budgets, setNow } = containers(containerCount, limits);
  const sorted = [...requests].sort((a, b) => a.at - b.at);
  const outcome: Outcome = {
    admitted: 0,
    rejected: [],
    admittedAt: [],
    rejectedRequests: []
  };
  for (let i = 0; i < sorted.length; i++) {
    setNow(sorted[i].at);
    try {
      await budgets[i % budgets.length].take(sorted[i].caller);
      outcome.admitted++;
      outcome.admittedAt.push(sorted[i].at);
    } catch (error) {
      if (!(error instanceof MarketProviderBusyException)) throw error;
      outcome.rejected.push(error);
      outcome.rejectedRequests.push(sorted[i]);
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
    // At most the anonymous pool's burst plus its refill reach the provider.
    expect(outcome.admitted).toBeLessThanOrEqual(120 + 2 * 600);
    const lastMinute = outcome.admittedAt.filter((at) => at >= 9 * 60_000);
    expect(lastMinute.length).toBeLessThanOrEqual(120 + 1);
  });

  it('needs the anonymous pool: per-address limits alone grow with the addresses', async () => {
    const requests = Array.from({ length: 32 }, (_, a) =>
      evenly(anon(a), a * 40, 10 * 60_000, 470)
    ).flat();
    const lastMinute = (outcome: Outcome) =>
      outcome.admittedAt.filter((at) => at >= 9 * 60_000).length;

    const perAddressOnly = await replay(requests, {
      ...DEFAULT_LIMITS,
      anonymous: { burst: 1_000_000, perSecond: 1_000_000 }
    });
    // 32 addresses at 15 a minute each.
    expect(lastMinute(perAddressOnly)).toBeGreaterThanOrEqual(32 * 15 - 32);
    expect(lastMinute(await replay(requests))).toBeLessThanOrEqual(120 + 1);
  });

  it('keeps one hostile address from locking other anonymous callers out', async () => {
    // One address asks ten times a second for ten minutes; 40 others read
    // once every 40 seconds each.
    const hostile = anon(1);
    const others = Array.from({ length: 40 }, (_, a) =>
      evenly(anon(100 + a), a * 1_000, 10 * 60_000, 15)
    ).flat();
    const outcome = await replay([
      ...evenly(hostile, 0, 10 * 60_000, 6_000),
      ...others
    ]);
    expect(
      outcome.rejectedRequests.filter((r) => r.caller !== hostile)
    ).toEqual([]);
    // The hostile address gets 50 at once, then 0.25 a second.
    expect(outcome.admitted - others.length).toBeLessThanOrEqual(
      50 + 0.25 * 600 + 1
    );
  });

  it('lets other anonymous callers back in once a few hostile addresses spent their burst', async () => {
    const hostile = [anon(1), anon(2), anon(3)];
    const others = Array.from({ length: 40 }, (_, a) =>
      evenly(anon(100 + a), a * 1_000, 10 * 60_000, 15)
    ).flat();
    const outcome = await replay([
      ...hostile.flatMap((caller, a) => evenly(caller, a, 10 * 60_000, 6_000)),
      ...others
    ]);
    // Three addresses at their full rate take 0.75 of the pool's 2 a second.
    const othersRejected = outcome.rejectedRequests.filter(
      (r) => !hostile.includes(r.caller)
    );
    expect(othersRejected.filter((r) => r.at >= 2 * 60_000)).toEqual([]);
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
            Math.floor(120 + 2 * seconds)
          );
          const perAddress = new Map<string, number>();
          const { budgets, setNow } = containers(1);
          for (const request of requests) {
            setNow(request.at);
            try {
              await budgets[0].take(request.caller);
              perAddress.set(
                request.caller.address,
                (perAddress.get(request.caller.address) ?? 0) + 1
              );
            } catch {
              // Rejected reads take nothing.
            }
          }
          for (const admitted of Array.from(perAddress.values()))
            expect(admitted).toBeLessThanOrEqual(
              Math.floor(50 + 0.25 * seconds)
            );
        }
      ),
      { numRuns: 60 }
    );
  });

  it('keeps signed-in callers out of the anonymous pool', async () => {
    const { budgets, setNow } = containers(1);
    setNow(0);
    for (let a = 0; a < 120; a++) await budgets[0].take(anon(a));
    await expect(budgets[0].take(anon(500))).rejects.toBeInstanceOf(
      MarketProviderBusyException
    );
    await expect(budgets[0].take(signedIn(501, 1))).resolves.toBeUndefined();
  });

  it('limits throwaway wallets from one address by that address', async () => {
    const requests = Array.from({ length: 100 }, (_, w) => ({
      at: w * 10,
      caller: signedIn(1, w)
    }));
    const outcome = await replay(requests);
    expect(outcome.admitted).toBe(50);
  });

  it('caps throwaway wallets spread over many addresses with the authenticated pool', async () => {
    const requests = Array.from({ length: 60 }, (_, a) =>
      Array.from({ length: 10 }, (_, w) => ({
        at: 0,
        caller: signedIn(a, a * 10 + w)
      }))
    ).flat();
    const outcome = await replay(requests);
    expect(outcome.admitted).toBe(120);
    // The anonymous pool is untouched.
    const { budgets, setNow } = containers(1);
    setNow(0);
    for (const request of requests)
      await budgets[0].take(request.caller).catch(() => undefined);
    await expect(budgets[0].take(anon(999))).resolves.toBeUndefined();
  });

  it('limits each signed-in wallet on its own budget, wherever it calls from', async () => {
    const requests = Array.from({ length: 60 }, (_, i) => ({
      at: i * 10,
      caller: signedIn(i, 7)
    }));
    const outcome = await replay(requests, DEFAULT_LIMITS, 1);
    expect(outcome.admitted).toBe(50);
    expect(outcome.rejected[0].retryAfterSeconds).toBe(4);
  });

  it('keeps every bucket of a read in one Redis Cluster slot', async () => {
    const take = jest.fn().mockResolvedValue(true);
    const budget = new MarketProviderReadBudget(
      take,
      new InMemoryTokenBuckets(),
      () => 0,
      () => DEFAULT_LIMITS
    );
    await budget.take(anon(1));
    await budget.take(signedIn(2, 3));
    const keys = take.mock.calls.flatMap(([buckets]) =>
      (buckets as RedisTokenBucket[]).map((bucket) => bucket.key)
    );
    expect(keys).toHaveLength(5);
    for (const key of keys) expect(key).toMatch(/^\{market_provider_reads\}:/);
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
    for (let i = 0; i < 50; i++) await budget.take(anon(1));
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
        MARKET_PROVIDER_READ_ADDRESS_BURST: '80',
        MARKET_PROVIDER_READ_ADDRESS_PER_SECOND: 'fast',
        MARKET_PROVIDER_READ_WALLET_PER_SECOND: '1',
        MARKET_PROVIDER_READ_ANONYMOUS_BURST: '-1',
        MARKET_PROVIDER_READ_ANONYMOUS_PER_SECOND: '3.5',
        MARKET_PROVIDER_READ_AUTHENTICATED_BURST: '200'
      })
    ).toEqual({
      enabled: false,
      address: { burst: 80, perSecond: 0.25 },
      wallet: { burst: 50, perSecond: 1 },
      anonymous: { burst: 120, perSecond: 3.5 },
      authenticated: { burst: 200, perSecond: 2 }
    });
  });
});

describe('market provider read caller', () => {
  const request = (sourceIp: string, authorization?: string) =>
    ({
      headers: authorization ? { authorization } : {},
      requestContext: { identity: { sourceIp } }
    }) as unknown as Request;

  it('charges a valid access token to its wallet and its address', () => {
    expect(
      marketProviderReadCaller(request('198.51.100.7', 'Bearer valid-token'))
    ).toEqual({
      address: 'ip:198.51.100.7',
      wallet: 'wallet:0xabc0000000000000000000000000000000000001'
    });
  });

  it('charges other requests to the source address, IPv6 by /64', () => {
    expect(
      marketProviderReadCaller(request('198.51.100.7', 'Bearer expired'))
    ).toEqual({ address: 'ip:198.51.100.7', wallet: null });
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
      address: 'ip:198.51.100.7',
      wallet: null
    });
  });
});
