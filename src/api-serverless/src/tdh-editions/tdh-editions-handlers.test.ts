const mockFetchWalletTdhEditions = jest.fn();
const mockFetchConsolidatedTdhEditions = jest.fn();
const mockIdentityFetcher = {
  getIdentityAndConsolidationsByIdentityKey: jest.fn(),
  getOverviewsByIds: jest.fn()
};

jest.mock('@/api/tdh-editions/tdh-editions.db', () => ({
  fetchWalletTdhEditions: mockFetchWalletTdhEditions,
  fetchConsolidatedTdhEditions: mockFetchConsolidatedTdhEditions
}));

jest.mock('@/api/identities/identity.fetcher', () => ({
  identityFetcher: mockIdentityFetcher
}));

import { BadRequestException, NotFoundException } from '@/exceptions';
import {
  handleGetTdhEditionsByConsolidationKey,
  handleGetTdhEditionsByIdentity,
  handleGetTdhEditionsByWallet
} from './tdh-editions.handlers';

const WALLET = '0x' + 'Ab'.repeat(20);
const row = {
  contract: '0xc',
  id: 1,
  edition_id: 2,
  balance: 3,
  hodl_rate: 1,
  days_held: 4
};
const page = (data: unknown[]) => ({ count: 1, page: 1, next: null, data });

describe('tdh-editions handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('lowercases the wallet, applies defaults and sends nulls for missing fields', async () => {
    mockFetchWalletTdhEditions.mockResolvedValue(page([row]));

    const result = await handleGetTdhEditionsByWallet({
      params: { wallet: WALLET },
      query: { contract: ' 0xABC ', token_id: '5' }
    } as any);

    expect(mockFetchWalletTdhEditions).toHaveBeenCalledWith(
      WALLET.toLowerCase(),
      'id',
      'DESC',
      1,
      50,
      { contract: '0xabc', tokenId: 5, editionId: undefined }
    );
    expect(result.data).toEqual([
      { ...row, wallet: null, consolidation_key: null, profile: null }
    ]);
    expect(result.next).toBeNull();
  });

  it.each([
    [{ wallet: 'not-a-wallet' }, {}],
    [{ wallet: WALLET }, { page_size: '101' }],
    [{ wallet: WALLET }, { sort: 'nope' }],
    [{ wallet: WALLET }, { token_id: '-1' }]
  ])('rejects params %p with query %p', async (params, query) => {
    await expect(
      handleGetTdhEditionsByWallet({ params, query } as any)
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('lowercases the consolidation key', async () => {
    mockFetchConsolidatedTdhEditions.mockResolvedValue(page([]));
    await handleGetTdhEditionsByConsolidationKey({
      params: { consolidation_key: 'A-B' },
      query: {}
    } as any);
    expect(mockFetchConsolidatedTdhEditions.mock.calls[0][0]).toBe('a-b');
  });

  it('404s on an unknown identity', async () => {
    mockIdentityFetcher.getIdentityAndConsolidationsByIdentityKey.mockResolvedValue(
      null
    );
    await expect(
      handleGetTdhEditionsByIdentity({
        params: { identity: 'nobody' },
        query: {}
      } as any)
    ).rejects.toThrow(new NotFoundException('Identity nobody not found'));
  });

  it('fills the consolidation key and profile for an identity', async () => {
    mockIdentityFetcher.getIdentityAndConsolidationsByIdentityKey.mockResolvedValue(
      { id: 'p1', consolidation_key: 'k' }
    );
    mockIdentityFetcher.getOverviewsByIds.mockResolvedValue({
      p1: { handle: 'h' }
    });
    mockFetchConsolidatedTdhEditions.mockResolvedValue(page([row]));

    const result = await handleGetTdhEditionsByIdentity({
      params: { identity: 'h' },
      query: {}
    } as any);

    expect(mockFetchConsolidatedTdhEditions.mock.calls[0][0]).toBe('k');
    expect(result.data[0]).toEqual({
      ...row,
      wallet: null,
      consolidation_key: 'k',
      profile: { handle: 'h' }
    });
  });
});
