const mockFetchAllOwnerBalances = jest.fn();
const mockFetchOwnerBalancesForConsolidationKey = jest.fn();
const mockFetchMemesOwnerBalancesForConsolidationKey = jest.fn();
const mockFetchOwnerBalancesForWallet = jest.fn();
const mockFetchMemesOwnerBalancesForWallet = jest.fn();
const mockNextPageUrl = jest.fn();

jest.mock('@/api/owners-balances/api.owners-balances.db', () => ({
  fetchAllOwnerBalances: mockFetchAllOwnerBalances,
  fetchOwnerBalancesForConsolidationKey:
    mockFetchOwnerBalancesForConsolidationKey,
  fetchMemesOwnerBalancesForConsolidationKey:
    mockFetchMemesOwnerBalancesForConsolidationKey,
  fetchOwnerBalancesForWallet: mockFetchOwnerBalancesForWallet,
  fetchMemesOwnerBalancesForWallet: mockFetchMemesOwnerBalancesForWallet
}));

jest.mock('@/api/api-helpers', () => ({
  ...jest.requireActual('@/api/api-helpers'),
  nextPageUrl: mockNextPageUrl
}));

import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { NotFoundException } from '@/exceptions';
import {
  handleGetMemesOwnerBalanceByConsolidationKey,
  handleGetMemesOwnerBalanceByWallet,
  handleGetOwnerBalanceByConsolidationKey,
  handleGetOwnerBalanceByWallet,
  handleGetOwnerBalances
} from './owners-balances.handlers';

describe('owners-balances handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('lists owner balances with default paging and a next page link', async () => {
    mockFetchAllOwnerBalances.mockResolvedValue({
      count: 3,
      page: 1,
      next: 'true',
      data: [{ consolidation_key: 'a' }]
    });
    mockNextPageUrl.mockReturnValue('http://host/api/owners-balances?page=2');
    const req = { query: {} } as any;

    await expect(handleGetOwnerBalances(req)).resolves.toEqual({
      count: 3,
      page: 1,
      next: 'http://host/api/owners-balances?page=2',
      data: [{ consolidation_key: 'a' }]
    });
    expect(mockFetchAllOwnerBalances).toHaveBeenCalledWith(
      1,
      DEFAULT_PAGE_SIZE,
      'DESC'
    );
    expect(mockNextPageUrl).toHaveBeenCalledWith(req, 'true');
  });

  it('passes paging through and the sort direction as a keyword', async () => {
    mockFetchAllOwnerBalances.mockResolvedValue({
      count: 0,
      page: 2,
      next: 'false',
      data: []
    });
    mockNextPageUrl.mockReturnValue(null);

    await handleGetOwnerBalances({
      query: { page: '2', page_size: '5', sort_direction: 'asc' }
    } as any);

    expect(mockFetchAllOwnerBalances).toHaveBeenCalledWith('2', '5', 'ASC');
  });

  it.each([
    ['Desc', 'DESC'],
    ['sideways', 'DESC'],
    [undefined, 'DESC']
  ])('sorts %s as %s', async (sortDirection, keyword) => {
    mockFetchAllOwnerBalances.mockResolvedValue({
      count: 0,
      page: 1,
      next: 'false',
      data: []
    });
    mockNextPageUrl.mockReturnValue(null);
    await handleGetOwnerBalances({
      query: { sort_direction: sortDirection }
    } as any);
    expect(mockFetchAllOwnerBalances).toHaveBeenLastCalledWith(
      1,
      expect.anything(),
      keyword
    );
  });

  it('returns a consolidation balance or 404s', async () => {
    mockFetchOwnerBalancesForConsolidationKey.mockResolvedValueOnce({
      consolidation_key: 'a-b'
    });
    await expect(
      handleGetOwnerBalanceByConsolidationKey({
        params: { consolidation_key: 'a-b' }
      } as any)
    ).resolves.toEqual({ consolidation_key: 'a-b' });

    mockFetchOwnerBalancesForConsolidationKey.mockResolvedValueOnce(null);
    await expect(
      handleGetOwnerBalanceByConsolidationKey({
        params: { consolidation_key: 'x' }
      } as any)
    ).rejects.toEqual(
      new NotFoundException('Consolidation Owner Balance for x not found')
    );
  });

  it('returns a wallet balance or 404s', async () => {
    mockFetchOwnerBalancesForWallet.mockResolvedValueOnce({ wallet: '0x1' });
    await expect(
      handleGetOwnerBalanceByWallet({ params: { wallet: '0x1' } } as any)
    ).resolves.toEqual({ wallet: '0x1' });

    mockFetchOwnerBalancesForWallet.mockResolvedValueOnce(null);
    await expect(
      handleGetOwnerBalanceByWallet({ params: { wallet: 'nope' } } as any)
    ).rejects.toEqual(
      new NotFoundException('Wallet Owner Balance for nope not found')
    );
  });

  it('returns memes balances, empty when there are none', async () => {
    mockFetchMemesOwnerBalancesForConsolidationKey.mockResolvedValue([]);
    mockFetchMemesOwnerBalancesForWallet.mockResolvedValue([{ season: 1 }]);

    await expect(
      handleGetMemesOwnerBalanceByConsolidationKey({
        params: { consolidation_key: 'x' }
      } as any)
    ).resolves.toEqual([]);
    await expect(
      handleGetMemesOwnerBalanceByWallet({ params: { wallet: '0x1' } } as any)
    ).resolves.toEqual([{ season: 1 }]);
  });
});
