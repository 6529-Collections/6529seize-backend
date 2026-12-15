jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(),
  getJwtSecret: () => 'test-secret'
}));
jest.mock('./market-provider-read-budget', () => ({
  ...jest.requireActual('./market-provider-read-budget'),
  takeMarketProviderRead: jest.fn()
}));
jest.mock('./marketplace.service', () => ({ marketplaceProvider: jest.fn() }));
jest.mock('@/marketplace/market-preparation', () => ({
  marketCatalogAsset: jest.fn()
}));
jest.mock('./marketplace-order-resolution', () => ({
  ...jest.requireActual('./marketplace-order-resolution'),
  resolveMarketOrder: jest.fn()
}));
jest.mock('@/api/collect/collect-discovery.service', () => ({
  discoverCollectListings: jest.fn(),
  rankCollectPurchases: jest.fn()
}));

import { AuthenticationContext } from '@/auth-context';
import { getAuthenticationContext } from '@/api/auth/auth';
import { handleGetMarketListings } from '@/api/collect/collect-discovery.handlers';
import { discoverCollectListings } from '@/api/collect/collect-discovery.service';
import {
  MarketProviderBusyException,
  takeMarketProviderRead
} from './market-provider-read-budget';
import {
  handleGetMarketOrder,
  handleGetMarketOrders
} from './marketplace.handlers';
import { resolveMarketOrder } from './marketplace-order-resolution';
import { marketplaceProvider } from './marketplace.service';
import { marketCatalogAsset } from '@/marketplace/market-preparation';

const request = (query: Record<string, string>, params = {}) =>
  ({
    query,
    params,
    headers: {},
    get: jest.fn(),
    res: { set: jest.fn() }
  }) as never;

beforeEach(() => {
  jest
    .mocked(getAuthenticationContext)
    .mockResolvedValue(AuthenticationContext.notAuthenticated());
  jest
    .mocked(takeMarketProviderRead)
    .mockRejectedValue(new MarketProviderBusyException(2));
});
afterEach(() => jest.clearAllMocks());

describe('provider-backed market reads', () => {
  it.each([
    [
      'GET /api/market/orders',
      () =>
        handleGetMarketOrders(
          request({ asset_key: 'memes:1', side: 'LISTING' })
        )
    ],
    [
      'GET /api/market/orders/:order_hash',
      () =>
        handleGetMarketOrder(
          request(
            { protocol_address: '0x0', asset_key: 'memes:1', side: 'LISTING' },
            { order_hash: '0x1' }
          )
        )
    ],
    [
      'GET /api/market/listings',
      () => handleGetMarketListings(request({ family: 'memes' }))
    ]
  ])('%s answers 429 before any lookup or provider call', async (_, call) => {
    await expect(call()).rejects.toMatchObject({
      code: 'MARKET_PROVIDER_BUSY',
      retryAfterSeconds: 2
    });
    expect(takeMarketProviderRead).toHaveBeenCalledTimes(1);
    expect(marketCatalogAsset).not.toHaveBeenCalled();
    expect(marketplaceProvider).not.toHaveBeenCalled();
    expect(resolveMarketOrder).not.toHaveBeenCalled();
    expect(discoverCollectListings).not.toHaveBeenCalled();
  });
});
