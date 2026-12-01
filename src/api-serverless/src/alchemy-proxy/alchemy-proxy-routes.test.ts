import type { Request, Response, RequestHandler } from 'express';

jest.mock('@/api/async.router', () => ({
  asyncRouter: jest.fn(() => ({ get: jest.fn(), post: jest.fn() }))
}));
jest.mock('@/alchemy', () => ({ getAlchemyInstance: jest.fn() }));
jest.mock('@/api/request-cache', () => ({
  cacheRequest: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  )
}));

import { asyncRouter } from '@/api/async.router';
import { getAlchemyInstance } from '@/alchemy';
import { cacheRequest } from '@/api/request-cache';
import { CustomApiCompliantException } from '@/exceptions';
import { ALCHEMY_PROXY_LOOKUP_BUDGET_MS } from '@/api/alchemy-proxy/alchemy-proxy.routes';

const mockRouter = jest.mocked(asyncRouter).mock.results[0].value;
const mockGetContractMetadata = jest.fn();
const mockGetNftsForOwner = jest.fn();
const ADDRESS = '0x0000000000000000000000000000000000000001';
const CHECKSUMMED = '0x52908400098527886E0F7030069857D2E4169EE7';

function routeFor(path: string): unknown[] {
  const route = mockRouter.get.mock.calls.find(
    (args: unknown[]) => args[0] === path
  );
  if (!route) throw new Error('Missing route: ' + path);
  return route;
}

function handlerFor(path: string): RequestHandler {
  return routeFor(path).at(-1) as RequestHandler;
}

function cacheKeyFor(path: string): (req: Request) => string | null {
  const handlers = routeFor(path).slice(1);
  const cacheCall = jest
    .mocked(cacheRequest)
    .mock.results.findIndex((result) => handlers.includes(result.value));
  const key = jest.mocked(cacheRequest).mock.calls[cacheCall][0]?.key;
  if (!key) throw new Error('Missing cache key for ' + path);
  return key;
}

/** Runs the route's middleware chain the way Express would. */
async function request(path: string, query: Record<string, unknown> = {}) {
  const res = {
    locals: {} as Record<string, unknown>,
    setHeader: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  };
  const req = { query, res } as unknown as Request;
  const handlers = routeFor(path).slice(1) as RequestHandler[];
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res as unknown as Response, () => {
      advanced = true;
    });
    if (!advanced) break;
  }
  return res;
}

beforeEach(() => {
  jest.mocked(getAlchemyInstance).mockReset();
  mockGetContractMetadata.mockReset();
  mockGetNftsForOwner.mockReset().mockResolvedValue({ ownedNfts: [] });
  jest.mocked(getAlchemyInstance).mockReturnValue({
    nft: {
      getContractMetadata: mockGetContractMetadata,
      getNftsForOwner: mockGetNftsForOwner
    }
  } as unknown as ReturnType<typeof getAlchemyInstance>);
});

describe('retired collection search', () => {
  it.each([{}, { query: 'memes' }, { query: ADDRESS }, { query: ['a', 'b'] }])(
    'returns a non-cacheable 410 without Alchemy for %j',
    (query) => {
      const res = { setHeader: jest.fn() };
      const invoke = () =>
        handlerFor('/collections')(
          { query } as unknown as Request,
          res as unknown as Response,
          jest.fn()
        );
      // The shared API error middleware serializes this exception as { error }.
      let thrown: unknown;
      try {
        invoke();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CustomApiCompliantException);
      if (!(thrown instanceof CustomApiCompliantException)) {
        throw new Error('Expected an API-compliant retirement error');
      }
      expect(thrown.getStatusCode()).toBe(410);
      expect(thrown.message).toBe(
        'Collection name search is no longer available. Use a contract address.'
      );
      expect(thrown.code).toBeUndefined();
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      expect(getAlchemyInstance).not.toHaveBeenCalled();
      const route = mockRouter.get.mock.calls.find(
        (args: unknown[]) => args[0] === '/collections'
      );
      expect(route).toHaveLength(2); // No old search-cache middleware.
    }
  );
});

describe('retained contract-address fallback', () => {
  it('returns metadata directly with the checksum, not a search envelope', async () => {
    const metadata = {
      address: ADDRESS,
      name: 'Collection',
      tokenType: 'ERC721',
      openSeaMetadata: { floorPrice: 1 }
    };
    mockGetContractMetadata.mockResolvedValue(metadata);
    const res = await request('/contract', { address: ADDRESS });
    expect(mockGetContractMetadata).toHaveBeenCalledWith(ADDRESS, {
      signal: expect.any(AbortSignal)
    });
    expect(res.json).toHaveBeenCalledWith({ ...metadata, _checksum: ADDRESS });
  });

  it.each([undefined, '', 'memes', '0x123'])(
    'rejects invalid address %s before upstream lookup',
    async (address) => {
      const res = await request('/contract', { address });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(getAlchemyInstance).not.toHaveBeenCalled();
    }
  );

  it('returns null for missing contract metadata', async () => {
    mockGetContractMetadata.mockRejectedValue({ status: 404 });
    const res = await request('/contract', { address: ADDRESS });
    expect(res.json).toHaveBeenCalledWith(null);
  });

  it('bounds each provider call with an abort budget', async () => {
    expect(ALCHEMY_PROXY_LOOKUP_BUDGET_MS).toBeLessThanOrEqual(15_000);
    let signal: AbortSignal | undefined;
    mockGetContractMetadata.mockImplementation(
      (_address: string, request: { signal: AbortSignal }) => {
        signal = request.signal;
        return new Promise((_resolve, reject) =>
          request.signal.addEventListener('abort', () =>
            reject(new Error('canceled'))
          )
        );
      }
    );
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const pending = request('/contract', { address: ADDRESS });
      await new Promise((resolve) => setImmediate(resolve));
      expect(signal?.aborted).toBe(false);
      jest.advanceTimersByTime(ALCHEMY_PROXY_LOOKUP_BUDGET_MS);
      const res = await pending;
      expect(signal?.aborted).toBe(true);
      expect(res.status).toHaveBeenCalledWith(502);
    } finally {
      jest.useRealTimers();
    }
  });

  it('answers a generic 502 without the provider error text', async () => {
    mockGetContractMetadata.mockRejectedValue(
      Object.assign(new Error('upstream detail https://provider/key'), {
        status: 500
      })
    );
    const res = await request('/contract', { address: ADDRESS });
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Failed to fetch contract metadata'
    });
  });

  it('looks up and answers the canonical checksum for any casing', async () => {
    mockGetContractMetadata.mockResolvedValue({ name: 'Collection' });
    for (const address of [CHECKSUMMED.toLowerCase(), CHECKSUMMED]) {
      const res = await request('/contract', { address });
      expect(res.json).toHaveBeenLastCalledWith({
        name: 'Collection',
        _checksum: CHECKSUMMED
      });
    }
    expect(mockGetContractMetadata).toHaveBeenCalledWith(CHECKSUMMED, {
      signal: expect.any(AbortSignal)
    });
  });

  it('keys the cache on the validated lookup only', async () => {
    const key = cacheKeyFor('/contract');
    const keys = new Set<string | null>();
    for (const query of [
      { address: CHECKSUMMED },
      { address: CHECKSUMMED.toLowerCase() },
      { address: CHECKSUMMED, chain: 'ethereum' },
      { address: CHECKSUMMED, chain: 'other' },
      { address: CHECKSUMMED, cacheBuster: '123' }
    ]) {
      const res = await request('/contract', query);
      keys.add(key({ res } as unknown as Request));
    }
    expect(keys).toEqual(
      new Set([`alchemy-contract:eth-mainnet:${CHECKSUMMED}`])
    );
  });
});

describe('owner NFTs', () => {
  const query = { chainId: '1', contract: ADDRESS, owner: ADDRESS };

  it.each([
    ['1', 'eth-mainnet'],
    ['11155111', 'eth-sepolia']
  ])('serves chain %s from %s', async (chainId, network) => {
    const res = await request('/owner-nfts', { ...query, chainId });
    expect(getAlchemyInstance).toHaveBeenCalledWith(network);
    expect(res.json).toHaveBeenCalledWith({ ownedNfts: [] });
  });

  it.each(['5', '137', '0', '-1'])(
    'refuses chain %s before any provider lookup',
    async (chainId) => {
      const res = await request('/owner-nfts', { ...query, chainId });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(getAlchemyInstance).not.toHaveBeenCalled();
    }
  );

  it('answers a generic 502 without the provider error text', async () => {
    mockGetNftsForOwner.mockRejectedValue(new Error('upstream detail'));
    const res = await request('/owner-nfts', query);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Failed to fetch NFTs for owner'
    });
  });

  it('keys the cache on the validated lookup only', async () => {
    const key = cacheKeyFor('/owner-nfts');
    const keyFor = async (q: Record<string, unknown>) => {
      const res = await request('/owner-nfts', q);
      return key({ res } as unknown as Request);
    };
    const base = await keyFor(query);
    expect(base).toMatch(/^alchemy-owner-nfts:[0-9a-f]{64}$/);
    expect(await keyFor({ ...query, cacheBuster: '1' })).toBe(base);
    expect(
      await keyFor({ ...query, owner: CHECKSUMMED, contract: CHECKSUMMED })
    ).toBe(
      await keyFor({
        ...query,
        owner: CHECKSUMMED.toLowerCase(),
        contract: CHECKSUMMED.toLowerCase()
      })
    );
    expect(await keyFor({ ...query, pageKey: 'next' })).not.toBe(base);
    expect(await keyFor({ ...query, chainId: '11155111' })).not.toBe(base);
  });
});
