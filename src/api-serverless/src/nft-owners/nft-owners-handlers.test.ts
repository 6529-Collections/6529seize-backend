const mockFetchAllNftOwners = jest.fn();
const mockFetchNftOwnersForConsolidation = jest.fn();

jest.mock('@/api/nft-owners/api.nft-owners.db', () => ({
  fetchAllNftOwners: mockFetchAllNftOwners,
  fetchNftOwnersForConsolidation: mockFetchNftOwnersForConsolidation
}));

import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { BadRequestException } from '@/exceptions';
import {
  handleGetNftOwners,
  handleGetNftOwnersByConsolidationKey
} from './nft-owners.handlers';

const page = { count: 0, page: 1, next: null, data: [] };

describe('nft-owners handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchAllNftOwners.mockResolvedValue({ ...page });
    mockFetchNftOwnersForConsolidation.mockResolvedValue({ ...page });
  });

  it('lists owners with default paging and sets the next link', async () => {
    mockFetchAllNftOwners.mockResolvedValueOnce({ ...page, next: 'true' });

    const result = await handleGetNftOwners({
      query: {},
      protocol: 'http',
      get: () => 'localhost:3000',
      originalUrl: '/api/nft-owners'
    } as any);

    expect(mockFetchAllNftOwners).toHaveBeenCalledWith(
      undefined,
      undefined,
      1,
      DEFAULT_PAGE_SIZE,
      'DESC'
    );
    expect(result.next).toContain('page=2');
  });

  it('passes the filters and paging through, and the sort direction as a keyword', async () => {
    await handleGetNftOwners({
      query: {
        contract: '0xc',
        token_id: '7',
        page: '2',
        page_size: '5',
        sort_direction: 'asc'
      }
    } as any);

    expect(mockFetchAllNftOwners).toHaveBeenCalledWith(
      '0xc',
      '7',
      '2',
      '5',
      'ASC'
    );
  });

  it.each([
    ['Desc', 'DESC'],
    ['sideways', 'DESC']
  ])('sorts %s as %s', async (sortDirection, keyword) => {
    await handleGetNftOwners({
      query: { sort_direction: sortDirection }
    } as any);
    expect(mockFetchAllNftOwners).toHaveBeenLastCalledWith(
      undefined,
      undefined,
      1,
      DEFAULT_PAGE_SIZE,
      keyword
    );
  });

  it('reads a consolidation with its filters', async () => {
    await handleGetNftOwnersByConsolidationKey({
      params: { consolidation_key: 'a-b' },
      query: { contract: '0xc' }
    } as any);

    expect(mockFetchNftOwnersForConsolidation).toHaveBeenCalledWith(
      'a-b',
      '0xc',
      undefined,
      1,
      DEFAULT_PAGE_SIZE
    );
  });

  it('rejects a repeated filter', async () => {
    await expect(
      handleGetNftOwners({ query: { contract: ['0xa', '0xb'] } } as any)
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      handleGetNftOwnersByConsolidationKey({
        params: { consolidation_key: 'a' },
        query: { token_id: ['1', '2'] }
      } as any)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
