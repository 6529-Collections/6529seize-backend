import { Alchemy, Nft, NftContract } from '@/alchemy-sdk';
import { ALCHEMY_SETTINGS } from '@/constants';
import { Logger } from '@/logging';
import { redisGet, redisSetJson } from '@/redis';
import { Time } from '@/time';

const logger = Logger.get('REMEME_PROVIDER_LOOKUPS');

/** Lookups made while answering a request retry little and time out early. */
export const REMEME_LOOKUP_MAX_RETRIES = 2;
export const REMEME_LOOKUP_TIMEOUT_MS = 4_000;
/** No new provider lookup starts once this much of the request has passed. */
export const REMEME_LOOKUP_START_BUDGET_MS = 10_000;
/**
 * Every provider lookup of the request is cancelled at this point, retry
 * waits included (a Retry-After header can ask for longer than a whole
 * request), so the request ends within the API's 30-second limit.
 */
export const REMEME_LOOKUP_TOTAL_BUDGET_MS = 24_000;
export const REMEME_LOOKUP_BUDGET_EXCEEDED = 'lookup budget exceeded';
/** Provider answers are reused briefly across requests. */
export const REMEME_LOOKUP_CACHE_TTL = Time.minutes(2);
const MAX_CACHED_VALUE_LENGTH = 256 * 1024;
const CACHE_KEY_PREFIX = 'rememe-lookup';

export function rememeContractCacheKey(contract: string): string {
  return `${CACHE_KEY_PREFIX}:contract:${contract.toLowerCase()}`;
}

export function rememeNftCacheKey(contract: string, tokenId: string): string {
  return `${CACHE_KEY_PREFIX}:nft:${contract.toLowerCase()}:${tokenId}`;
}

async function readCache<T>(key: string): Promise<T | null> {
  try {
    return await redisGet<T>(key);
  } catch (error) {
    logger.warn(`Rememe lookup cache read failed: ${String(error)}`);
    return null;
  }
}

async function writeCache(key: string, value: unknown): Promise<void> {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  try {
    if (JSON.stringify(value).length > MAX_CACHED_VALUE_LENGTH) {
      return;
    }
    await redisSetJson(key, value, REMEME_LOOKUP_CACHE_TTL);
  } catch (error) {
    logger.warn(`Rememe lookup cache write failed: ${String(error)}`);
  }
}

export interface RememeProviderLookupsOptions {
  now?: () => number;
  /** Cancels every provider call; defaults to the total budget. */
  signal?: AbortSignal;
}

/**
 * Contract and token metadata lookups for one rememe request. Answers come
 * from a short Redis cache when present (Redis errors count as misses) and
 * otherwise from the provider, with few retries, a short timeout, no forced
 * metadata refresh, no new provider call after the start budget, and every
 * provider call cancelled at the total budget.
 */
export class RememeProviderLookups {
  private readonly alchemy: Alchemy;
  private readonly now: () => number;
  private readonly deadline: number;
  private readonly signal: AbortSignal;

  constructor(options: RememeProviderLookupsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.deadline = this.now() + REMEME_LOOKUP_START_BUDGET_MS;
    this.signal =
      options.signal ?? AbortSignal.timeout(REMEME_LOOKUP_TOTAL_BUDGET_MS);
    this.alchemy = new Alchemy({
      ...ALCHEMY_SETTINGS,
      apiKey: process.env.ALCHEMY_API_KEY,
      maxRetries: REMEME_LOOKUP_MAX_RETRIES,
      timeoutMs: REMEME_LOOKUP_TIMEOUT_MS
    });
  }

  async contractMetadata(contract: string): Promise<NftContract> {
    return this.cached(rememeContractCacheKey(contract), () =>
      this.alchemy.nft.getContractMetadata(contract, { signal: this.signal })
    );
  }

  /** Token metadata without its repeated `contract` section. */
  async nftMetadata(contract: string, tokenId: string): Promise<Nft> {
    return this.cached(rememeNftCacheKey(contract, tokenId), async () => {
      const nft = await this.alchemy.nft.getNftMetadata(
        contract,
        tokenId,
        undefined,
        { signal: this.signal }
      );
      delete nft.contract;
      return nft;
    });
  }

  private async cached<T>(key: string, fetch: () => Promise<T>): Promise<T> {
    const hit = await readCache<T>(key);
    if (hit !== null) {
      return hit;
    }
    if (this.signal.aborted || this.now() > this.deadline) {
      throw new Error(REMEME_LOOKUP_BUDGET_EXCEEDED);
    }
    let value: T;
    try {
      value = await fetch();
    } catch (error) {
      if (this.signal.aborted) {
        throw new Error(REMEME_LOOKUP_BUDGET_EXCEEDED);
      }
      throw error;
    }
    await writeCache(key, value);
    return value;
  }
}
