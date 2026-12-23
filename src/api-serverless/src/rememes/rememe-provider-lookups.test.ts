import { Alchemy } from '@/alchemy-sdk';
import { redisGet, redisSetJson } from '@/redis';
import {
  REMEME_BATCH_MAX_TOKENS,
  REMEME_BATCH_TIMEOUT_MS,
  REMEME_BATCH_TOKEN_URI_TIMEOUT_MS,
  REMEME_LOOKUP_BUDGET_EXCEEDED,
  REMEME_LOOKUP_CACHE_TTL,
  REMEME_LOOKUP_MAX_RETRIES,
  REMEME_LOOKUP_MISSING_TOKEN,
  REMEME_LOOKUP_START_BUDGET_MS,
  REMEME_LOOKUP_TIMEOUT_MS,
  REMEME_LOOKUP_TOTAL_BUDGET_MS,
  RememeProviderLookups,
  rememeContractCacheKey,
  rememeNftCacheKey
} from './rememe-provider-lookups';

const mockGetContractMetadata = jest.fn();
const mockGetNftMetadataBatch = jest.fn();

jest.mock('@/alchemy-sdk', () => ({
  Alchemy: jest.fn().mockImplementation(() => ({
    nft: {
      getContractMetadata: mockGetContractMetadata,
      getNftMetadataBatch: mockGetNftMetadataBatch
    }
  }))
}));

/** An in-memory Redis for the cache helpers. */
const mockCache = new Map<string, string>();
jest.mock('@/redis', () => ({
  redisGet: jest.fn(async (key: string) => {
    const stored = mockCache.get(key);
    return stored ? JSON.parse(stored) : null;
  }),
  redisSetJson: jest.fn(async (key: string, value: unknown) => {
    mockCache.set(key, JSON.stringify(value));
  })
}));

const CONTRACT = '0xAbC0000000000000000000000000000000000001';
const CONTRACT_RECORD = { name: 'Contract', tokenType: 'ERC721' };

function nftAnswer(tokenId: string, extra: Record<string, unknown> = {}) {
  return {
    tokenId,
    contract: { address: CONTRACT },
    raw: { metadata: {} },
    ...extra
  };
}

/** The provider answers every token it is asked about. */
async function answerEveryToken(tokens: { tokenId: string }[]) {
  return { nfts: tokens.map(({ tokenId }) => nftAnswer(tokenId)) };
}

const restoreRedisMocks = {
  get: jest.mocked(redisGet).getMockImplementation(),
  set: jest.mocked(redisSetJson).getMockImplementation()
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCache.clear();
  jest.mocked(redisGet).mockImplementation(restoreRedisMocks.get);
  jest.mocked(redisSetJson).mockImplementation(restoreRedisMocks.set);
  mockGetContractMetadata.mockResolvedValue(CONTRACT_RECORD);
  mockGetNftMetadataBatch.mockImplementation(answerEveryToken);
});

describe('RememeProviderLookups clients', () => {
  it('retry little, with short per-attempt timeouts', () => {
    new RememeProviderLookups();
    const configs = jest.mocked(Alchemy).mock.calls.map(([config]) => config);
    expect(configs).toHaveLength(2);
    for (const config of configs) {
      expect(config?.maxRetries).toBe(REMEME_LOOKUP_MAX_RETRIES);
    }
    expect(REMEME_LOOKUP_MAX_RETRIES).toBeLessThanOrEqual(2);
    expect(configs.map((config) => config?.timeoutMs)).toEqual([
      REMEME_LOOKUP_TIMEOUT_MS,
      REMEME_BATCH_TIMEOUT_MS
    ]);
    expect(REMEME_BATCH_TIMEOUT_MS).toBeLessThan(REMEME_LOOKUP_TOTAL_BUDGET_MS);
  });
});

describe('nftMetadataBatch', () => {
  it('asks for all tokens in one batch call, without a refresh', async () => {
    const tokenIds = Array.from({ length: REMEME_BATCH_MAX_TOKENS }, (_, i) =>
      String(i)
    );

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      tokenIds
    );

    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    const [tokens, request, options] = mockGetNftMetadataBatch.mock.calls[0];
    expect(tokens).toHaveLength(REMEME_BATCH_MAX_TOKENS);
    expect(tokens[7]).toEqual({ contractAddress: CONTRACT, tokenId: '7' });
    expect(request).toEqual({ signal: expect.any(AbortSignal) });
    expect(options).toEqual({
      tokenUriTimeoutInMs: REMEME_BATCH_TOKEN_URI_TIMEOUT_MS
    });
    expect(results.get('7')).toEqual({ tokenId: '7', raw: { metadata: {} } });
  });

  it('matches answers to tokens by token id, not position', async () => {
    mockGetNftMetadataBatch.mockResolvedValue({
      nfts: [nftAnswer('2'), nftAnswer('1')]
    });

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      ['1', '2', '3']
    );

    expect((results.get('1') as { tokenId: string }).tokenId).toBe('1');
    expect((results.get('2') as { tokenId: string }).tokenId).toBe('2');
    expect(results.get('3')).toEqual(new Error(REMEME_LOOKUP_MISSING_TOKEN));
  });

  it('splits more tokens than one call takes into several calls', async () => {
    const tokenIds = Array.from(
      { length: REMEME_BATCH_MAX_TOKENS + 1 },
      (_, i) => String(i)
    );

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      tokenIds
    );

    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(2);
    expect(results.size).toBe(REMEME_BATCH_MAX_TOKENS + 1);
  });

  it('caches successful answers per contract and token', async () => {
    await new RememeProviderLookups().nftMetadataBatch(CONTRACT, ['7']);

    expect(redisSetJson).toHaveBeenCalledWith(
      rememeNftCacheKey(CONTRACT, '7'),
      { tokenId: '7', raw: { metadata: {} } },
      REMEME_LOOKUP_CACHE_TTL
    );
  });

  it('answers cached tokens without asking the provider about them', async () => {
    await new RememeProviderLookups().nftMetadataBatch(CONTRACT, ['1']);
    mockGetNftMetadataBatch.mockClear();

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      ['1', '2']
    );

    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadataBatch.mock.calls[0][0]).toEqual([
      { contractAddress: CONTRACT, tokenId: '2' }
    ]);
    expect(results.get('1')).toEqual({ tokenId: '1', raw: { metadata: {} } });
  });

  it('never caches or reuses an error answer', async () => {
    mockGetNftMetadataBatch.mockResolvedValue({
      nfts: [nftAnswer('1', { raw: { error: 'Token uri timed out' } })]
    });
    const first = await new RememeProviderLookups().nftMetadataBatch(CONTRACT, [
      '1'
    ]);
    expect(first.get('1')).toMatchObject({
      raw: { error: 'Token uri timed out' }
    });
    expect(redisSetJson).not.toHaveBeenCalled();

    // A retried preview asks the provider again and gets the fresh answer.
    mockGetNftMetadataBatch.mockImplementation(answerEveryToken);
    const second = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      ['1']
    );
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(2);
    expect(second.get('1')).toEqual({ tokenId: '1', raw: { metadata: {} } });
  });

  it('ignores an error answer already in the cache', async () => {
    mockCache.set(
      rememeNftCacheKey(CONTRACT, '1'),
      JSON.stringify({ tokenId: '1', raw: { error: 'stale' } })
    );

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      ['1']
    );

    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    expect(results.get('1')).toEqual({ tokenId: '1', raw: { metadata: {} } });
  });

  it('refreshes on request: skips cached answers and replaces them', async () => {
    mockCache.set(
      rememeNftCacheKey(CONTRACT, '7'),
      JSON.stringify({ tokenId: '7', stale: true })
    );

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      ['7'],
      { refresh: true }
    );

    expect(redisGet).not.toHaveBeenCalled();
    expect(mockGetNftMetadataBatch.mock.calls[0][2]).toEqual({
      tokenUriTimeoutInMs: REMEME_BATCH_TOKEN_URI_TIMEOUT_MS,
      refreshCache: true
    });
    expect(results.get('7')).toEqual({ tokenId: '7', raw: { metadata: {} } });
    expect(
      JSON.parse(mockCache.get(rememeNftCacheKey(CONTRACT, '7'))!)
    ).toEqual({ tokenId: '7', raw: { metadata: {} } });
  });

  it('treats Redis failures as misses and still answers', async () => {
    jest.mocked(redisGet).mockRejectedValue(new Error('redis down'));
    jest.mocked(redisSetJson).mockRejectedValue(new Error('redis down'));

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      ['7']
    );

    expect(results.get('7')).toEqual({ tokenId: '7', raw: { metadata: {} } });
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
  });

  it('reports a failed batch call for every token in it', async () => {
    mockGetNftMetadataBatch.mockRejectedValue(new Error('unavailable'));

    const results = await new RememeProviderLookups().nftMetadataBatch(
      CONTRACT,
      ['1', '2']
    );

    expect(results.get('1')).toEqual(new Error('unavailable'));
    expect(results.get('2')).toEqual(new Error('unavailable'));
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('skips caching oversized answers', async () => {
    mockGetNftMetadataBatch.mockResolvedValue({
      nfts: [
        nftAnswer('7', {
          raw: { metadata: { image: 'x'.repeat(300 * 1024) } }
        })
      ]
    });

    await new RememeProviderLookups().nftMetadataBatch(CONTRACT, ['7']);

    expect(redisSetJson).not.toHaveBeenCalled();
  });
});

describe('budgets', () => {
  it('start no provider call after the start budget, but still serve cached answers', async () => {
    let now = 1_000;
    const lookups = new RememeProviderLookups({ now: () => now });
    now += REMEME_LOOKUP_START_BUDGET_MS;
    await lookups.nftMetadataBatch(CONTRACT, ['1']);
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);

    now += 1;
    const late = await lookups.nftMetadataBatch(CONTRACT, ['1', '2']);
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    expect(late.get('1')).toEqual({ tokenId: '1', raw: { metadata: {} } });
    expect(late.get('2')).toEqual(new Error(REMEME_LOOKUP_BUDGET_EXCEEDED));
    await expect(lookups.contractMetadata(CONTRACT)).rejects.toThrow(
      REMEME_LOOKUP_BUDGET_EXCEEDED
    );
  });

  it('cut every pending provider call off at the total budget', async () => {
    expect(REMEME_LOOKUP_TOTAL_BUDGET_MS).toBeLessThan(30_000);
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const pending = (request: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signals.push(request.signal);
        request.signal.addEventListener('abort', () =>
          reject(new Error('canceled'))
        );
      });
    mockGetContractMetadata.mockImplementation((_address, request) =>
      pending(request)
    );
    mockGetNftMetadataBatch.mockImplementation((_tokens, request) =>
      pending(request)
    );
    const lookups = new RememeProviderLookups({ signal: controller.signal });

    const contract = lookups.contractMetadata(CONTRACT);
    const nfts = lookups.nftMetadataBatch(CONTRACT, ['7', '8']);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();

    await expect(contract).rejects.toThrow(REMEME_LOOKUP_BUDGET_EXCEEDED);
    const results = await nfts;
    expect(results.get('7')).toEqual(new Error(REMEME_LOOKUP_BUDGET_EXCEEDED));
    expect(results.get('8')).toEqual(new Error(REMEME_LOOKUP_BUDGET_EXCEEDED));
    expect(signals).toEqual([controller.signal, controller.signal]);

    // Nothing new reaches Redis or the provider once the budget is spent.
    jest.mocked(redisGet).mockClear();
    const after = await lookups.nftMetadataBatch(CONTRACT, ['9']);
    expect(after.get('9')).toEqual(new Error(REMEME_LOOKUP_BUDGET_EXCEEDED));
    expect(redisGet).not.toHaveBeenCalled();
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('cut a hung cache read off at the total budget', async () => {
    const controller = new AbortController();
    jest.mocked(redisGet).mockReturnValue(new Promise(() => undefined));
    const lookups = new RememeProviderLookups({ signal: controller.signal });

    const nfts = lookups.nftMetadataBatch(CONTRACT, ['7']);
    const contract = lookups.contractMetadata(CONTRACT);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();

    expect((await nfts).get('7')).toEqual(
      new Error(REMEME_LOOKUP_BUDGET_EXCEEDED)
    );
    await expect(contract).rejects.toThrow(REMEME_LOOKUP_BUDGET_EXCEEDED);
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
    expect(mockGetContractMetadata).not.toHaveBeenCalled();
  });

  it('count from the request arrival', async () => {
    const now = 1_000_000;
    const lateForProvider = new RememeProviderLookups({
      now: () => now,
      startedAt: now - REMEME_LOOKUP_START_BUDGET_MS - 1
    });
    const late = await lateForProvider.nftMetadataBatch(CONTRACT, ['1']);
    expect(late.get('1')).toEqual(new Error(REMEME_LOOKUP_BUDGET_EXCEEDED));
    expect(redisGet).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();

    const pastTotal = new RememeProviderLookups({
      now: () => now,
      startedAt: now - REMEME_LOOKUP_TOTAL_BUDGET_MS
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const spent = await pastTotal.nftMetadataBatch(CONTRACT, ['1']);
    expect(spent.get('1')).toEqual(new Error(REMEME_LOOKUP_BUDGET_EXCEEDED));
    expect(redisGet).toHaveBeenCalledTimes(1);
  });
});

describe('contractMetadata', () => {
  it('caches an NFT contract record and answers from the cache', async () => {
    const first = await new RememeProviderLookups().contractMetadata(CONTRACT);
    const second = await new RememeProviderLookups().contractMetadata(CONTRACT);

    expect(first).toEqual(CONTRACT_RECORD);
    expect(second).toEqual(CONTRACT_RECORD);
    expect(mockGetContractMetadata).toHaveBeenCalledTimes(1);
    expect(redisSetJson).toHaveBeenCalledWith(
      rememeContractCacheKey(CONTRACT),
      CONTRACT_RECORD,
      REMEME_LOOKUP_CACHE_TTL
    );
  });

  it('never caches a record that is not an NFT contract', async () => {
    mockGetContractMetadata.mockResolvedValue({ tokenType: 'NOT_A_CONTRACT' });

    await new RememeProviderLookups().contractMetadata(CONTRACT);
    await new RememeProviderLookups().contractMetadata(CONTRACT);

    expect(mockGetContractMetadata).toHaveBeenCalledTimes(2);
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('does not cache a provider failure', async () => {
    mockGetContractMetadata.mockRejectedValue(new Error('unavailable'));

    await expect(
      new RememeProviderLookups().contractMetadata(CONTRACT)
    ).rejects.toThrow('unavailable');
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('decouples slow cache writes from refresh admission and flushes them later', async () => {
    let now = 1_000;
    let releaseCacheWrite!: () => void;
    const cacheWritePending = new Promise<void>((resolve) => {
      releaseCacheWrite = resolve;
    });
    jest.mocked(redisSetJson).mockImplementationOnce(async (key, value) => {
      await cacheWritePending;
      mockCache.set(key, JSON.stringify(value));
    });
    mockGetNftMetadataBatch
      .mockResolvedValueOnce({
        nfts: [
          { tokenId: '1', raw: { metadata: { name: 'ok' } } },
          { tokenId: '2', raw: { error: 'stale' } }
        ]
      })
      .mockResolvedValueOnce({
        nfts: [{ tokenId: '2', raw: { metadata: { name: 'fresh' } } }]
      });

    const lookups = new RememeProviderLookups({
      startedAt: now,
      now: () => now
    });

    // Returns before token 1's slow Redis cache write finishes.
    const initial = await lookups.nftMetadataBatch(CONTRACT, ['1', '2']);
    expect((initial.get('2') as any)?.raw?.error).toBe('stale');

    // Still inside the start budget, so token 2's refresh is admitted even
    // while token 1's cache write is still in flight.
    now += REMEME_LOOKUP_START_BUDGET_MS - 1;
    const refreshed = await lookups.nftMetadataBatch(CONTRACT, ['2'], {
      refresh: true
    });
    expect((refreshed.get('2') as any)?.raw?.metadata).toEqual({
      name: 'fresh'
    });
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(2);

    let flushed = false;
    const flushPromise = lookups.flushCacheWrites().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);

    releaseCacheWrite();
    await flushPromise;
    expect(flushed).toBe(true);
  });

  it('rejects operations that exceed the remaining request budget via withinBudget', async () => {
    const controller = new AbortController();
    const lookups = new RememeProviderLookups({
      signal: controller.signal
    });

    controller.abort();
    await expect(lookups.withinBudget(new Promise(() => {}))).rejects.toThrow(
      REMEME_LOOKUP_BUDGET_EXCEEDED
    );
  });
});

describe('rememe lookup cache keys', () => {
  it('take only a validated address and a canonical decimal token id', () => {
    expect(rememeNftCacheKey(CONTRACT, '12')).toBe(
      `rememe-lookup:nft:${CONTRACT.toLowerCase()}:12`
    );
    for (const tokenId of ['01', '0x1', '1:2', '', '-1']) {
      expect(() => rememeNftCacheKey(CONTRACT, tokenId)).toThrow();
    }
    for (const contract of ['memes.eth', `${CONTRACT}:1`, '0x12']) {
      expect(() => rememeNftCacheKey(contract, '1')).toThrow();
      expect(() => rememeContractCacheKey(contract)).toThrow();
    }
  });
});
