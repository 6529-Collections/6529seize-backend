import { Alchemy, Nft, NftContract } from '@/alchemy-sdk';
import { canonicalTokenId, ETH_ADDRESS_PATTERN } from '@/api/nft-identifiers';
import { ALCHEMY_SETTINGS } from '@/constants';
import { Logger } from '@/logging';
import { redisGet, redisSetJson } from '@/redis';
import { Time } from '@/time';

const logger = Logger.get('REMEME_PROVIDER_LOOKUPS');

/** Lookups made while answering a request retry little and time out early. */
export const REMEME_LOOKUP_MAX_RETRIES = 2;
export const REMEME_LOOKUP_TIMEOUT_MS = 4_000;
/** Tokens per batch metadata call: the provider's limit. */
export const REMEME_BATCH_MAX_TOKENS = 100;
/**
 * One attempt of a batch call, which does the work of up to 100 single
 * lookups, may take longer than a single lookup.
 */
export const REMEME_BATCH_TIMEOUT_MS = 10_000;
/** How long the provider waits for each token's metadata host in a batch. */
export const REMEME_BATCH_TOKEN_URI_TIMEOUT_MS = 5_000;
/** No new provider lookup starts once this much of the request has passed. */
export const REMEME_LOOKUP_START_BUDGET_MS = 10_000;
/**
 * Every lookup of the request (provider calls with their retries and
 * Retry-After waits, and cache reads) is cut off at this point, so the
 * request ends within the API's 30-second limit.
 */
export const REMEME_LOOKUP_TOTAL_BUDGET_MS = 24_000;
export const REMEME_LOOKUP_BUDGET_EXCEEDED = 'lookup budget exceeded';
export const REMEME_LOOKUP_MISSING_TOKEN = 'token missing from provider answer';
/** Successful provider answers are reused briefly across requests. */
export const REMEME_LOOKUP_CACHE_TTL = Time.minutes(2);
const MAX_CACHED_VALUE_LENGTH = 256 * 1024;
const CACHE_KEY_PREFIX = 'rememe-lookup';
const CANONICAL_TOKEN_ID = /^(0|[1-9]\d*)$/;
const NFT_CONTRACT_TOKEN_TYPES = new Set(['ERC721', 'ERC1155']);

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

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Token metadata the provider answered without an error. */
export function isCacheableNft(value: unknown): value is Nft {
  return isObject(value) && !value.raw?.error;
}

/** A contract the provider recognised as an NFT contract. */
export function isCacheableContract(value: unknown): value is NftContract {
  return isObject(value) && NFT_CONTRACT_TOKEN_TYPES.has(value.tokenType);
}

/** A cached answer, or null on a miss or a Redis error. */
async function readCache(key: string): Promise<unknown> {
  try {
    return await redisGet<unknown>(key);
  } catch (error) {
    logger.warn(`Rememe lookup cache read failed: ${String(error)}`);
    return null;
  }
}

async function writeCache(key: string, value: unknown): Promise<void> {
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

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('provider lookup failed');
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

function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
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
   * Ask the provider to refresh its metadata, skipping cached answers.
   * Fresh successful answers replace the cached ones.
   */
  refresh?: boolean;
}

/** Each requested token id's metadata, or why it could not be had. */
export type NftLookupResults = Map<string, Nft | Error>;

/**
 * Contract and token metadata lookups for one rememe request, taking a
 * validated contract address and canonical decimal token ids. Successful
 * answers come from a short Redis cache when present (Redis errors count
 * as misses; error answers are never cached or reused) and otherwise from
 * the provider: token metadata in batch calls of up to 100 tokens. Calls
 * retry little and time out early, force a metadata refresh only when
 * asked, start no later than the start budget, and are cut off at the
 * total budget.
 */
export class RememeProviderLookups {
  private readonly alchemy: Alchemy;
  private readonly batchAlchemy: Alchemy;
  private readonly now: () => number;
  private readonly deadline: number;
  private readonly signal: AbortSignal;
  private abortWait: Promise<void> | null = null;
  private readonly pendingCacheWrites: Promise<void>[] = [];

  constructor(options: RememeProviderLookupsOptions = {}) {
    this.now = options.now ?? Date.now;
    const startedAt = options.startedAt ?? this.now();
    this.deadline = startedAt + REMEME_LOOKUP_START_BUDGET_MS;
    this.signal =
      options.signal ??
      AbortSignal.timeout(
        Math.max(0, startedAt + REMEME_LOOKUP_TOTAL_BUDGET_MS - this.now())
      );
    const client = {
      ...ALCHEMY_SETTINGS,
      apiKey: process.env.ALCHEMY_API_KEY,
      maxRetries: REMEME_LOOKUP_MAX_RETRIES
    };
    this.alchemy = new Alchemy({
      ...client,
      timeoutMs: REMEME_LOOKUP_TIMEOUT_MS
    });
    this.batchAlchemy = new Alchemy({
      ...client,
      timeoutMs: REMEME_BATCH_TIMEOUT_MS
    });
  }

  async contractMetadata(contract: string): Promise<NftContract> {
    const key = rememeContractCacheKey(contract);
    this.assertNotAborted();
    const cached = await this.withinBudget(readCache(key));
    if (isCacheableContract(cached)) {
      return cached;
    }
    this.assertMayStartProviderCall();
    const value = await this.providerCall(() =>
      this.alchemy.nft.getContractMetadata(contract, { signal: this.signal })
    );
    if (isCacheableContract(value)) {
      this.pendingCacheWrites.push(writeCache(key, value));
    }
    return value;
  }

  /**
   * Metadata for each token id (without the repeated `contract` section):
   * successful cached answers first, then the rest from the provider in
   * batch calls. Every id gets an answer or an error.
   */
  async nftMetadataBatch(
    contract: string,
    tokenIds: string[],
    { refresh = false }: NftLookupOptions = {}
  ): Promise<NftLookupResults> {
    const keys = new Map(
      tokenIds.map((tokenId) => [tokenId, rememeNftCacheKey(contract, tokenId)])
    );
    const results: NftLookupResults = new Map();
    const misses = refresh
      ? tokenIds
      : await this.readCachedNfts(tokenIds, keys, results);
    if (misses.length === 0) {
      return results;
    }
    if (this.signal.aborted || this.now() > this.deadline) {
      return this.failAll(misses, results, budgetExceeded());
    }
    // A request has at most 100 token ids, so this is a single call; any
    // further chunks run alongside it under the same budget.
    await Promise.all(
      chunked(misses, REMEME_BATCH_MAX_TOKENS).map((chunk) =>
        this.fetchBatch(contract, chunk, refresh, keys, results)
      )
    );
    return results;
  }

  /** Fills results from the cache; answers the ids still to fetch. */
  private async readCachedNfts(
    tokenIds: string[],
    keys: Map<string, string>,
    results: NftLookupResults
  ): Promise<string[]> {
    if (this.signal.aborted) {
      this.failAll(tokenIds, results, budgetExceeded());
      return [];
    }
    let cached: unknown[];
    try {
      cached = await this.withinBudget(
        Promise.all(
          tokenIds.map((tokenId) => readCache(keys.get(tokenId) as string))
        )
      );
    } catch (error) {
      this.failAll(tokenIds, results, asError(error));
      return [];
    }
    const misses: string[] = [];
    tokenIds.forEach((tokenId, index) => {
      const hit = cached[index];
      if (isCacheableNft(hit)) {
        results.set(tokenId, hit);
      } else {
        misses.push(tokenId);
      }
    });
    return misses;
  }

  private async fetchBatch(
    contract: string,
    tokenIds: string[],
    refresh: boolean,
    keys: Map<string, string>,
    results: NftLookupResults
  ): Promise<void> {
    if (this.signal.aborted) {
      this.failAll(tokenIds, results, budgetExceeded());
      return;
    }
    let answer: { nfts?: unknown };
    try {
      answer = await this.providerCall(() =>
        this.batchAlchemy.nft.getNftMetadataBatch(
          tokenIds.map((tokenId) => ({ contractAddress: contract, tokenId })),
          { signal: this.signal },
          {
            tokenUriTimeoutInMs: REMEME_BATCH_TOKEN_URI_TIMEOUT_MS,
            ...(refresh ? { refreshCache: true } : {})
          }
        )
      );
    } catch (error) {
      this.failAll(tokenIds, results, asError(error));
      return;
    }
    const answered = new Map<string, Nft>();
    for (const nft of Array.isArray(answer?.nfts) ? answer.nfts : []) {
      const tokenId = isObject(nft)
        ? canonicalTokenId(String(nft.tokenId))
        : null;
      if (tokenId !== null && !answered.has(tokenId)) {
        answered.set(tokenId, nft);
      }
    }
    for (const tokenId of tokenIds) {
      const nft = answered.get(tokenId);
      if (!nft) {
        results.set(tokenId, new Error(REMEME_LOOKUP_MISSING_TOKEN));
        continue;
      }
      delete nft.contract;
      results.set(tokenId, nft);
      if (isCacheableNft(nft)) {
        this.pendingCacheWrites.push(
          writeCache(keys.get(tokenId) as string, nft)
        );
      }
    }
  }

  /**
   * Waits for any started cache writes, bounded by the total request budget.
   * Writes are started without blocking intermediate lookups so a slow Redis
   * write does not consume the start budget for follow-up refresh calls.
   */
  async flushCacheWrites(): Promise<void> {
    if (this.pendingCacheWrites.length === 0) {
      return;
    }
    const writes = this.pendingCacheWrites.splice(0);
    await this.cacheWrites(writes);
  }

  private failAll(
    tokenIds: string[],
    results: NftLookupResults,
    error: Error
  ): NftLookupResults {
    for (const tokenId of tokenIds) {
      results.set(tokenId, error);
    }
    return results;
  }

  private assertNotAborted() {
    if (this.signal.aborted) {
      throw budgetExceeded();
    }
  }

  private assertMayStartProviderCall() {
    if (this.signal.aborted || this.now() > this.deadline) {
      throw budgetExceeded();
    }
  }

  /** A provider call; once the budget is spent, its failure says so. */
  private async providerCall<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (this.signal.aborted) {
        throw budgetExceeded();
      }
      throw error;
    }
  }

  /** Waits for an operation, but never past the total budget. */
  async withinBudget<T>(operation: Promise<T>): Promise<T> {
    const settled = await Promise.race([
      operation.then((value) => ({ aborted: false, value })),
      this.abortReached().then(() => ({ aborted: true, value: undefined }))
    ]);
    if (settled.aborted) {
      throw budgetExceeded();
    }
    return settled.value as T;
  }

  /** The answers stand even if cache writes outlast the budget. */
  private async cacheWrites(writes: Promise<void>[]): Promise<void> {
    if (writes.length > 0) {
      await Promise.race([Promise.all(writes), this.abortReached()]);
    }
  }

  private abortReached(): Promise<void> {
    this.abortWait ??= whenAborted(this.signal);
    return this.abortWait;
  }
}
