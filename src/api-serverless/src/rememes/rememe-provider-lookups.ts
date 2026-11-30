import { Alchemy, Nft, NftContract } from '@/alchemy-sdk';
import { ETH_ADDRESS_PATTERN } from '@/api/nft-identifiers';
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
 * Every lookup of the request (provider calls with their retries and
 * Retry-After waits, and cache reads) is cut off at this point, so the
 * request ends within the API's 30-second limit.
 */
export const REMEME_LOOKUP_TOTAL_BUDGET_MS = 24_000;
export const REMEME_LOOKUP_BUDGET_EXCEEDED = 'lookup budget exceeded';
/** Provider answers are reused briefly across requests. */
export const REMEME_LOOKUP_CACHE_TTL = Time.minutes(2);
const MAX_CACHED_VALUE_LENGTH = 256 * 1024;
const CACHE_KEY_PREFIX = 'rememe-lookup';
const CANONICAL_TOKEN_ID = /^(0|[1-9]\d*)$/;

function validatedContract(contract: string): string {
  if (!ETH_ADDRESS_PATTERN.test(contract)) {
    throw new Error('Rememe lookups take a validated contract address');
  }
  return contract.toLowerCase();
}

/** Keyed by the validated address in lowercase. */
export function rememeContractCacheKey(contract: string): string {
  return `${CACHE_KEY_PREFIX}:contract:${validatedContract(contract)}`;
}

/**
 * Keyed by the validated address in lowercase and the canonical decimal
 * token id; neither can contain the ':' separator.
 */
export function rememeNftCacheKey(contract: string, tokenId: string): string {
  if (!CANONICAL_TOKEN_ID.test(tokenId)) {
    throw new Error('Rememe lookups take a canonical decimal token id');
  }
  return `${CACHE_KEY_PREFIX}:nft:${validatedContract(contract)}:${tokenId}`;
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

function budgetExceeded(): Error {
  return new Error(REMEME_LOOKUP_BUDGET_EXCEEDED);
}

/** Settles (never rejects) once the signal aborts. */
function whenAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true })
  );
}

export interface RememeProviderLookupsOptions {
  now?: () => number;
  /** When the request arrived; the budgets count from here. */
  startedAt?: number;
  /** Cuts every lookup off; defaults to the total budget. */
  signal?: AbortSignal;
}

export interface NftLookupOptions {
  /**
   * Ask the provider to refresh its metadata, skipping the cached answer.
   * The fresh answer replaces the cached one.
   */
  refresh?: boolean;
}

/**
 * Contract and token metadata lookups for one rememe request, taking a
 * validated contract address and canonical decimal token ids. Answers come
 * from a short Redis cache when present (Redis errors count as misses) and
 * otherwise from the provider, with few retries, a short timeout, a forced
 * metadata refresh only when asked, no new provider call after the start
 * budget, and every lookup cut off at the total budget.
 */
export class RememeProviderLookups {
  private readonly alchemy: Alchemy;
  private readonly now: () => number;
  private readonly deadline: number;
  private readonly signal: AbortSignal;
  private abortWait: Promise<void> | null = null;

  constructor(options: RememeProviderLookupsOptions = {}) {
    this.now = options.now ?? Date.now;
    const startedAt = options.startedAt ?? this.now();
    this.deadline = startedAt + REMEME_LOOKUP_START_BUDGET_MS;
    this.signal =
      options.signal ??
      AbortSignal.timeout(
        Math.max(0, startedAt + REMEME_LOOKUP_TOTAL_BUDGET_MS - this.now())
      );
    this.alchemy = new Alchemy({
      ...ALCHEMY_SETTINGS,
      apiKey: process.env.ALCHEMY_API_KEY,
      maxRetries: REMEME_LOOKUP_MAX_RETRIES,
      timeoutMs: REMEME_LOOKUP_TIMEOUT_MS
    });
  }

  async contractMetadata(contract: string): Promise<NftContract> {
    return this.cached(rememeContractCacheKey(contract), true, () =>
      this.alchemy.nft.getContractMetadata(contract, { signal: this.signal })
    );
  }

  /** Token metadata without its repeated `contract` section. */
  async nftMetadata(
    contract: string,
    tokenId: string,
    { refresh = false }: NftLookupOptions = {}
  ): Promise<Nft> {
    return this.cached(
      rememeNftCacheKey(contract, tokenId),
      !refresh,
      async () => {
        const nft = await this.alchemy.nft.getNftMetadata(
          contract,
          tokenId,
          refresh ? { refreshCache: true } : undefined,
          { signal: this.signal }
        );
        delete nft.contract;
        return nft;
      }
    );
  }

  private async cached<T>(
    key: string,
    readCachedAnswer: boolean,
    fetch: () => Promise<T>
  ): Promise<T> {
    if (this.signal.aborted) {
      throw budgetExceeded();
    }
    if (readCachedAnswer) {
      const read = await Promise.race([
        readCache<T>(key).then((hit) => ({ aborted: false, hit })),
        this.abortReached().then(() => ({ aborted: true, hit: null }))
      ]);
      if (read.aborted) {
        throw budgetExceeded();
      }
      if (read.hit !== null) {
        return read.hit;
      }
    }
    if (this.signal.aborted || this.now() > this.deadline) {
      throw budgetExceeded();
    }
    let value: T;
    try {
      value = await fetch();
    } catch (error) {
      if (this.signal.aborted) {
        throw budgetExceeded();
      }
      throw error;
    }
    // The answer stands even if the cache write outlasts the budget.
    await Promise.race([writeCache(key, value), this.abortReached()]);
    return value;
  }

  private abortReached(): Promise<void> {
    this.abortWait ??= whenAborted(this.signal);
    return this.abortWait;
  }
}
