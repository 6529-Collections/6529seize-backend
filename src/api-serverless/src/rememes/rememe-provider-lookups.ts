import { Alchemy, Nft, NftContract } from '@/alchemy-sdk';
import { ALCHEMY_SETTINGS } from '@/constants';
import { Logger } from '@/logging';
import { redisGet, redisSetJson } from '@/redis';
import { Time } from '@/time';

const logger = Logger.get('REMEME_PROVIDER_LOOKUPS');

/** Lookups made while answering a request retry little and time out early. */
export const REMEME_LOOKUP_MAX_RETRIES = 2;
export const REMEME_LOOKUP_TIMEOUT_MS = 4_000;
/**
 * No new provider lookup starts once this much of the request has passed,
 * so the slowest started lookup (three attempts of REMEME_LOOKUP_TIMEOUT_MS)
 * still ends within the API's 30-second limit.
 */
export const REMEME_LOOKUP_START_BUDGET_MS = 10_000;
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

/**
 * Contract and token metadata lookups for one rememe request. Answers come
 * from a short Redis cache when present (Redis errors count as misses) and
 * otherwise from the provider, with few retries, a short timeout, no forced
 * metadata refresh, and no new provider call after the start budget.
 */
export class RememeProviderLookups {
  private readonly alchemy: Alchemy;
  private readonly deadline: number;

  constructor(private readonly now: () => number = Date.now) {
    this.deadline = now() + REMEME_LOOKUP_START_BUDGET_MS;
    this.alchemy = new Alchemy({
      ...ALCHEMY_SETTINGS,
      apiKey: process.env.ALCHEMY_API_KEY,
      maxRetries: REMEME_LOOKUP_MAX_RETRIES,
      timeoutMs: REMEME_LOOKUP_TIMEOUT_MS
    });
  }

  async contractMetadata(contract: string): Promise<NftContract> {
    return this.cached(rememeContractCacheKey(contract), () =>
      this.alchemy.nft.getContractMetadata(contract)
    );
  }

  /** Token metadata without its repeated `contract` section. */
  async nftMetadata(contract: string, tokenId: string): Promise<Nft> {
    return this.cached(rememeNftCacheKey(contract, tokenId), async () => {
      const nft = await this.alchemy.nft.getNftMetadata(contract, tokenId);
      delete nft.contract;
      return nft;
    });
  }

  private async cached<T>(key: string, fetch: () => Promise<T>): Promise<T> {
    const hit = await readCache<T>(key);
    if (hit !== null) {
      return hit;
    }
    if (this.now() > this.deadline) {
      throw new Error(REMEME_LOOKUP_BUDGET_EXCEEDED);
    }
    const value = await fetch();
    await writeCache(key, value);
    return value;
  }
}
