import type { Request } from 'express';
import { getVerifiedAccessTokenWalletOrNull } from '@/api/auth/access-token-wallet';
import { getJwtSecret } from '@/api/auth/auth';
import { getIp } from '@/api/policies/policies';
import {
  rateLimitAddressKey,
  sanitizeIdentifier
} from '@/api/rate-limiting/rate-limiting.utils';
import { InMemoryTokenBuckets } from '@/api/ws/ws-frame-budget';
import { CustomApiCompliantException } from '@/exceptions';
import { Logger } from '@/logging';
import { redisTakeTokens, RedisTokenBucket } from '@/redis';

const logger = Logger.get('MARKET_PROVIDER_READ_BUDGET');

/**
 * The read routes that call the marketplace provider (OpenSea) on every
 * request: GET /api/market/orders, GET /api/market/orders/:order_hash and
 * GET /api/market/listings. The provider's API key is shared with trading,
 * so these reads spend a budget before they reach it, and a caller over it
 * gets 429 with Retry-After instead of using up the key.
 *
 * Every request takes one token from each of its buckets in one Redis
 * script; a rejected request takes nothing:
 * - address: one per source address (IPv6 by /64, as the API's limiter
 *   keys it), for every request, signed in or not. Default 50 at once,
 *   refilled at 0.25 a second (15 a minute).
 * - wallet: one per wallet, for a request with a valid access token.
 *   Default 50 at once, refilled at 0.5 a second.
 * - anonymous or authenticated: one pool shared by every request without,
 *   or with, a valid access token, so a caller spread over many addresses
 *   or wallets cannot multiply its share. Default 120 at once, refilled at
 *   2 a second, each.
 *
 * One address can take at most 50 of a pool's 120 at once and 0.25 of its 2
 * a second, so a few hostile addresses cannot lock everyone else out; eight
 * at their full rate hold a pool empty, and its callers then get 429 until
 * the burst ends. For the authenticated pool each of those addresses needs
 * a signed-in wallet. That is the price of the pools: without them the same
 * burst uses up the provider key for every caller, and the separate pools
 * keep an anonymous burst away from signed-in traders.
 *
 * In prod from 11 to 14 December 2026, before the burst, these routes peaked
 * at 78 anonymous requests a minute and 34 from one address in ten seconds,
 * and a listings poller sent 45 pages in 25 seconds every five minutes; no
 * bucket would have rejected any of them. Tune them with
 * MARKET_PROVIDER_READ_{ADDRESS,WALLET,ANONYMOUS,AUTHENTICATED}_{BURST,PER_SECOND},
 * read on use; MARKET_PROVIDER_READ_BUDGET_ENABLED=false turns the budget
 * off.
 */
export interface MarketProviderReadLimits {
  readonly enabled: boolean;
  readonly address: TokenBucketLimits;
  readonly wallet: TokenBucketLimits;
  readonly anonymous: TokenBucketLimits;
  readonly authenticated: TokenBucketLimits;
}

export interface TokenBucketLimits {
  readonly burst: number;
  readonly perSecond: number;
}

export const MARKET_PROVIDER_READ_DEFAULTS: Omit<
  MarketProviderReadLimits,
  'enabled'
> = {
  address: { burst: 50, perSecond: 0.25 },
  wallet: { burst: 50, perSecond: 0.5 },
  anonymous: { burst: 120, perSecond: 2 },
  authenticated: { burst: 120, perSecond: 2 }
};

export const MARKET_PROVIDER_BUSY_CODE = 'MARKET_PROVIDER_BUSY';

const REPORT_INTERVAL_MS = 60_000;
const warnedValues = new Set<string>();

function positiveNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0) return value;
  if (!warnedValues.has(`${name}=${raw}`)) {
    warnedValues.add(`${name}=${raw}`);
    logger.warn(`Invalid ${name}=${JSON.stringify(raw)}; using ${fallback}`);
  }
  return fallback;
}

function bucketLimits(
  env: NodeJS.ProcessEnv,
  bucket: keyof typeof MARKET_PROVIDER_READ_DEFAULTS
): TokenBucketLimits {
  const prefix = `MARKET_PROVIDER_READ_${bucket.toUpperCase()}`;
  const defaults = MARKET_PROVIDER_READ_DEFAULTS[bucket];
  return {
    burst: positiveNumber(env, `${prefix}_BURST`, defaults.burst),
    perSecond: positiveNumber(env, `${prefix}_PER_SECOND`, defaults.perSecond)
  };
}

export function marketProviderReadLimits(
  env: NodeJS.ProcessEnv = process.env
): MarketProviderReadLimits {
  return {
    enabled:
      env.MARKET_PROVIDER_READ_BUDGET_ENABLED?.trim().toLowerCase() !== 'false',
    address: bucketLimits(env, 'address'),
    wallet: bucketLimits(env, 'wallet'),
    anonymous: bucketLimits(env, 'anonymous'),
    authenticated: bucketLimits(env, 'authenticated')
  };
}

/** Who a provider read is charged to. */
export interface MarketProviderReadCaller {
  /** `ip:<address key>` of the source address, or `ip:unknown`. */
  readonly address: string;
  /** `wallet:<address>` for a valid access token, else null (anonymous). */
  readonly wallet: string | null;
}

/**
 * The caller of a request, as the API's rate limiter identifies it: the API
 * Gateway source address (never X-Forwarded-For), and the wallet of a valid
 * Bearer access token. An invalid token counts as anonymous.
 */
export function marketProviderReadCaller(
  req: Pick<Request, 'headers'>
): MarketProviderReadCaller {
  const wallet = getVerifiedAccessTokenWalletOrNull(
    req.headers?.authorization,
    getJwtSecret
  );
  const ip = getIp(req as Request);
  return {
    address: `ip:${ip ? rateLimitAddressKey(ip) : 'unknown'}`,
    wallet: wallet ? `wallet:${wallet.toLowerCase()}` : null
  };
}

/** 429 for a provider read over budget; Retry-After comes from the field. */
export class MarketProviderBusyException extends CustomApiCompliantException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      429,
      'Too many marketplace requests. Please try again shortly.',
      MARKET_PROVIDER_BUSY_CODE
    );
  }
}

/**
 * Rejections are counted per container and logged at most once a minute:
 * `[MARKET_PROVIDER_READ_BUDGET] {"rejected":12,"anonymous":11,...}`. The
 * request record has each 429 by route.
 */
export class MarketProviderReadRejectionReporter {
  private anonymous = 0;
  private authenticated = 0;
  private lastReportAt: number | null = null;

  constructor(
    private readonly intervalMs = REPORT_INTERVAL_MS,
    private readonly now: () => number = Date.now
  ) {}

  record(caller: MarketProviderReadCaller): void {
    if (caller.wallet === null) this.anonymous++;
    else this.authenticated++;
    const now = this.now();
    if (this.lastReportAt !== null && now - this.lastReportAt < this.intervalMs)
      return;
    this.lastReportAt = now;
    const counts = {
      rejected: this.anonymous + this.authenticated,
      anonymous: this.anonymous,
      authenticated: this.authenticated,
      interval_ms: this.intervalMs
    };
    this.anonymous = 0;
    this.authenticated = 0;
    logger.warn(`[MARKET_PROVIDER_READ_BUDGET] ${JSON.stringify(counts)}`);
  }
}

// One hash tag keeps every bucket in one Redis Cluster slot, as the script
// that takes them together requires.
const KEY_TAG = '{market_provider_reads}';

function bucket(name: string, limits: TokenBucketLimits): RedisTokenBucket {
  return {
    key: `${KEY_TAG}:${name}`,
    capacity: limits.burst,
    refillPerSecond: limits.perSecond
  };
}

export class MarketProviderReadBudget {
  private lastFallbackWarningAt: number | null = null;

  constructor(
    private readonly takeShared: typeof redisTakeTokens = redisTakeTokens,
    private readonly local = new InMemoryTokenBuckets(),
    private readonly now: () => number = Date.now,
    private readonly limits: () => MarketProviderReadLimits = marketProviderReadLimits,
    private readonly reporter = new MarketProviderReadRejectionReporter()
  ) {}

  /**
   * Takes one read for the caller, or throws MarketProviderBusyException.
   * While Redis is unreachable the same buckets are kept in this container.
   */
  async take(caller: MarketProviderReadCaller): Promise<void> {
    const limits = this.limits();
    if (!limits.enabled) return;
    const buckets: RedisTokenBucket[] = [
      bucket(`address:${sanitizeIdentifier(caller.address)}`, limits.address)
    ];
    if (caller.wallet === null) {
      buckets.push(bucket('anonymous', limits.anonymous));
    } else {
      buckets.push(
        bucket(`wallet:${sanitizeIdentifier(caller.wallet)}`, limits.wallet),
        bucket('authenticated', limits.authenticated)
      );
    }
    const now = this.now();
    // Long enough for the slowest bucket to refill completely.
    const ttlMillis = Math.max(
      ...buckets.map(
        (bucket) => (bucket.capacity / bucket.refillPerSecond) * 1000
      )
    );
    let shared: boolean | null = null;
    try {
      shared = await this.takeShared(buckets, now, ttlMillis);
    } catch {
      this.warnFallback(now);
    }
    if (shared ?? this.local.take(buckets, now)) return;
    this.reporter.record(caller);
    // The time the slowest bucket needs for one token; the faster ones have
    // refilled by then too.
    throw new MarketProviderBusyException(
      Math.max(
        1,
        Math.ceil(
          1 / Math.min(...buckets.map((bucket) => bucket.refillPerSecond))
        )
      )
    );
  }

  private warnFallback(now: number) {
    if (
      this.lastFallbackWarningAt !== null &&
      now - this.lastFallbackWarningAt < REPORT_INTERVAL_MS
    )
      return;
    this.lastFallbackWarningAt = now;
    logger.warn('market_provider_read_budget_local_fallback');
  }
}

export const marketProviderReadBudget = new MarketProviderReadBudget();

/** Spends one provider read for this request's caller, or throws 429. */
export function takeMarketProviderRead(
  req: Pick<Request, 'headers'>,
  budget: MarketProviderReadBudget = marketProviderReadBudget
): Promise<void> {
  return budget.take(marketProviderReadCaller(req));
}
