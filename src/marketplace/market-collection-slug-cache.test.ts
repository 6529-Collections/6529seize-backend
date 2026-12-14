import { Logger } from '@/logging';
import {
  MarketCollectionSlugCache,
  OpenSeaMarketplaceProvider
} from '@/marketplace/provider.opensea';
import { MarketValidationError } from '@/marketplace/provider.types';

const MEMES = {
  contract: '0x33fd426905f149f8376e227d0c9d3340aad17af1',
  tokenId: '56',
  standard: 'ERC1155' as const
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  });

/** OpenSea answers: the contract's slug, and an empty order book. */
function openSea(contractStatus = 200) {
  return jest.fn(async (input: string | URL | Request) =>
    String(input).includes('/chain/ethereum/contract/')
      ? json({ collection: 'thememes6529' }, contractStatus)
      : json({ offers: [] })
  );
}

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const unavailableLines = () =>
  warn.mock.calls
    .map((args) => String(args[0]))
    .filter((line) => line.startsWith('[MARKET_PROVIDER_UNAVAILABLE]'))
    .map((line) =>
      JSON.parse(line.slice('[MARKET_PROVIDER_UNAVAILABLE] '.length))
    );

describe('market collection slug cache', () => {
  it('reads a contract slug once for every provider that shares the cache', async () => {
    const fetch = openSea();
    const slugs = new MarketCollectionSlugCache();
    for (let i = 0; i < 3; i++)
      await new OpenSeaMarketplaceProvider({
        apiKey: 'key',
        fetch,
        collectionSlugs: slugs
      }).discoverOrders(MEMES, 'OFFER');
    const contractCalls = fetch.mock.calls.filter(([url]) =>
      String(url).includes('/contract/')
    );
    expect(contractCalls).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('lets one aborted request stop waiting without failing a shared lookup', async () => {
    let answerContract: () => void = () => undefined;
    const fetch = jest.fn(
      (input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          if (!String(input).includes('/chain/ethereum/contract/')) {
            resolve(json({ offers: [] }));
            return;
          }
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
          answerContract = () => resolve(json({ collection: 'thememes6529' }));
        })
    );
    const slugs = new MarketCollectionSlugCache();
    const controller = new AbortController();
    const provider = (signal?: AbortSignal) =>
      new OpenSeaMarketplaceProvider({
        apiKey: 'key',
        fetch,
        signal,
        collectionSlugs: slugs
      });

    const aborted = provider(controller.signal).discoverOrders(MEMES, 'OFFER');
    const healthy = provider(new AbortController().signal).discoverOrders(
      MEMES,
      'OFFER'
    );
    controller.abort();
    await expect(aborted).rejects.toBeInstanceOf(MarketValidationError);
    answerContract();

    await expect(healthy).resolves.toBeDefined();
    expect(
      fetch.mock.calls.filter(([url]) => String(url).includes('/contract/'))
    ).toHaveLength(1);
    expect(unavailableLines()).toEqual([
      { provider: 'opensea', operation: 'chain', reason: 'aborted' }
    ]);
  });

  it('shares one lookup between concurrent reads and reads again after the TTL', async () => {
    let now = 0;
    const slugs = new MarketCollectionSlugCache(1_000, () => now);
    const load = jest.fn(async () => 'thememes6529');
    await Promise.all([
      slugs.get(MEMES.contract, load),
      slugs.get(MEMES.contract.toUpperCase(), load)
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    now = 1_001;
    await slugs.get(MEMES.contract, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed lookup', async () => {
    const slugs = new MarketCollectionSlugCache();
    const failing = jest.fn(async () => {
      throw new Error('provider');
    });
    await expect(slugs.get(MEMES.contract, failing)).rejects.toThrow();
    const load = jest.fn(async () => 'thememes6529');
    await expect(slugs.get(MEMES.contract, load)).resolves.toBe('thememes6529');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('is off unless a provider is given one', async () => {
    const fetch = openSea();
    const provider = new OpenSeaMarketplaceProvider({ apiKey: 'key', fetch });
    await provider.discoverOrders(MEMES, 'OFFER');
    await provider.discoverOrders(MEMES, 'OFFER');
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

describe('market provider unavailable log', () => {
  it('names the operation and the HTTP status, never the response', async () => {
    const provider = new OpenSeaMarketplaceProvider({
      apiKey: 'key',
      fetch: openSea(429)
    });
    await expect(provider.discoverOrders(MEMES, 'OFFER')).rejects.toMatchObject(
      { code: 'PROVIDER_UNAVAILABLE' }
    );
    expect(unavailableLines()).toEqual([
      { provider: 'opensea', operation: 'chain', reason: 'http_429' }
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('thememes6529');
  });

  it('tells network failures and a missing key apart', async () => {
    const offline = new OpenSeaMarketplaceProvider({
      apiKey: 'key',
      fetch: jest.fn(async () => {
        throw new Error('getaddrinfo ENOTFOUND api.opensea.io secret-key');
      })
    });
    await expect(offline.discoverOrders(MEMES, 'OFFER')).rejects.toBeInstanceOf(
      MarketValidationError
    );
    const unconfigured = new OpenSeaMarketplaceProvider({ apiKey: '' });
    await expect(
      unconfigured.discoverOrders(MEMES, 'OFFER')
    ).rejects.toBeInstanceOf(MarketValidationError);
    expect(unavailableLines().map((line) => line.reason)).toEqual([
      'network',
      'not_configured'
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-key');
  });
});
