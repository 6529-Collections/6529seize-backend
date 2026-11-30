import { Alchemy } from '@/alchemy-sdk';
import { redisGet, redisSetJson } from '@/redis';
import {
  REMEME_LOOKUP_BUDGET_EXCEEDED,
  REMEME_LOOKUP_CACHE_TTL,
  REMEME_LOOKUP_MAX_RETRIES,
  REMEME_LOOKUP_START_BUDGET_MS,
  REMEME_LOOKUP_TIMEOUT_MS,
  REMEME_LOOKUP_TOTAL_BUDGET_MS,
  RememeProviderLookups,
  rememeContractCacheKey,
  rememeNftCacheKey
} from './rememe-provider-lookups';

const mockGetContractMetadata = jest.fn();
const mockGetNftMetadata = jest.fn();

jest.mock('@/alchemy-sdk', () => ({
  Alchemy: jest.fn().mockImplementation(() => ({
    nft: {
      getContractMetadata: mockGetContractMetadata,
      getNftMetadata: mockGetNftMetadata
    }
  }))
}));

jest.mock('@/redis', () => ({
  redisGet: jest.fn(),
  redisSetJson: jest.fn()
}));

const CONTRACT = '0xAbC0000000000000000000000000000000000001';

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(redisGet).mockResolvedValue(null);
  jest.mocked(redisSetJson).mockResolvedValue(undefined);
  mockGetContractMetadata.mockResolvedValue({ name: 'Contract' });
  mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
    tokenId,
    contract: { address: CONTRACT },
    raw: { metadata: {} }
  }));
});

describe('RememeProviderLookups', () => {
  it('uses a provider client with few retries and a short timeout', () => {
    new RememeProviderLookups();
    const config = jest.mocked(Alchemy).mock.calls[0][0];
    expect(config?.maxRetries).toBe(REMEME_LOOKUP_MAX_RETRIES);
    expect(REMEME_LOOKUP_MAX_RETRIES).toBeLessThanOrEqual(2);
    expect(config?.timeoutMs).toBe(REMEME_LOOKUP_TIMEOUT_MS);
    expect(REMEME_LOOKUP_TIMEOUT_MS).toBeLessThan(30_000);
  });

  it('asks for token metadata without forcing a provider refresh', async () => {
    const nft = await new RememeProviderLookups().nftMetadata(CONTRACT, '7');
    expect(mockGetNftMetadata).toHaveBeenCalledWith(CONTRACT, '7', undefined, {
      signal: expect.any(AbortSignal)
    });
    expect(nft).toEqual({ tokenId: '7', raw: { metadata: {} } });
  });

  it('caches provider answers per contract and token', async () => {
    const lookups = new RememeProviderLookups();
    await lookups.nftMetadata(CONTRACT, '7');
    await lookups.contractMetadata(CONTRACT);
    expect(redisSetJson).toHaveBeenCalledWith(
      rememeNftCacheKey(CONTRACT, '7'),
      { tokenId: '7', raw: { metadata: {} } },
      REMEME_LOOKUP_CACHE_TTL
    );
    expect(redisSetJson).toHaveBeenCalledWith(
      rememeContractCacheKey(CONTRACT),
      { name: 'Contract' },
      REMEME_LOOKUP_CACHE_TTL
    );
    expect(rememeNftCacheKey(CONTRACT, '7')).toBe(
      rememeNftCacheKey(CONTRACT.toLowerCase(), '7')
    );
  });

  it('answers from the cache without a provider call', async () => {
    jest.mocked(redisGet).mockResolvedValue({ tokenId: '7', cached: true });
    const nft = await new RememeProviderLookups().nftMetadata(CONTRACT, '7');
    expect(nft).toEqual({ tokenId: '7', cached: true });
    expect(redisGet).toHaveBeenCalledWith(rememeNftCacheKey(CONTRACT, '7'));
    expect(mockGetNftMetadata).not.toHaveBeenCalled();
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('treats Redis failures as a miss and still answers', async () => {
    jest.mocked(redisGet).mockRejectedValue(new Error('redis down'));
    jest.mocked(redisSetJson).mockRejectedValue(new Error('redis down'));
    const nft = await new RememeProviderLookups().nftMetadata(CONTRACT, '7');
    expect(nft.tokenId).toBe('7');
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(1);
  });

  it('does not cache provider failures', async () => {
    mockGetNftMetadata.mockRejectedValue(new Error('unavailable'));
    await expect(
      new RememeProviderLookups().nftMetadata(CONTRACT, '7')
    ).rejects.toThrow('unavailable');
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('skips caching oversized answers', async () => {
    mockGetNftMetadata.mockResolvedValue({
      tokenId: '7',
      raw: { metadata: { image: 'x'.repeat(300 * 1024) } }
    });
    await new RememeProviderLookups().nftMetadata(CONTRACT, '7');
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('starts no provider call after the start budget, but still serves cached answers', async () => {
    let now = 1_000;
    const lookups = new RememeProviderLookups({ now: () => now });
    now += REMEME_LOOKUP_START_BUDGET_MS;
    await expect(lookups.nftMetadata(CONTRACT, '1')).resolves.toMatchObject({
      tokenId: '1'
    });
    now += 1;
    await expect(lookups.nftMetadata(CONTRACT, '2')).rejects.toThrow(
      REMEME_LOOKUP_BUDGET_EXCEEDED
    );
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(1);

    jest.mocked(redisGet).mockResolvedValue({ tokenId: '3' });
    await expect(lookups.nftMetadata(CONTRACT, '3')).resolves.toEqual({
      tokenId: '3'
    });
  });

  it('cancels every pending provider call at the total budget', async () => {
    expect(REMEME_LOOKUP_TOTAL_BUDGET_MS).toBeLessThan(30_000);
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const pending = (_address: string, request: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signals.push(request.signal);
        request.signal.addEventListener('abort', () =>
          reject(new Error('canceled'))
        );
      });
    mockGetContractMetadata.mockImplementation(pending);
    mockGetNftMetadata.mockImplementation((address, _id, _options, request) =>
      pending(address, request)
    );
    const lookups = new RememeProviderLookups({ signal: controller.signal });

    const contract = lookups.contractMetadata(CONTRACT);
    const nft = lookups.nftMetadata(CONTRACT, '7');
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();

    await expect(contract).rejects.toThrow(REMEME_LOOKUP_BUDGET_EXCEEDED);
    await expect(nft).rejects.toThrow(REMEME_LOOKUP_BUDGET_EXCEEDED);
    expect(signals).toEqual([controller.signal, controller.signal]);

    // Nothing new reaches the provider once the budget is spent.
    await expect(lookups.nftMetadata(CONTRACT, '8')).rejects.toThrow(
      REMEME_LOOKUP_BUDGET_EXCEEDED
    );
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(1);
    expect(redisSetJson).not.toHaveBeenCalled();
  });
});
