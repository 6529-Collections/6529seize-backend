const mockFetchMemesMintStats = jest.fn();
const mockFetchMemesMintStatById = jest.fn();
const mockFetchMemesMintStatsTotals = jest.fn();
const mockFetchMemesMintStatsYearly = jest.fn();

jest.mock('@/api/memes-mint-stats/api.memes-mint-stats.db', () => ({
  fetchMemesMintStats: mockFetchMemesMintStats,
  fetchMemesMintStatById: mockFetchMemesMintStatById,
  fetchMemesMintStatsTotals: mockFetchMemesMintStatsTotals,
  fetchMemesMintStatsYearly: mockFetchMemesMintStatsYearly
}));

jest.mock('@/api/memes-mint-stats/api.memes-mint-stats.mappers', () => ({
  rowToApiMemesMintStat: (row: { id: number }) => ({ mapped: row.id })
}));

import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { BadRequestException, NotFoundException } from '@/exceptions';
import {
  handleGetMemesMintStats,
  handleGetMemesMintStatsById,
  handleGetMemesMintStatsTotal,
  handleGetMemesMintStatsYearly
} from './memes-mint-stats.handlers';

describe('memes-mint-stats handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('lists with default paging, maps rows and sets the next link', async () => {
    mockFetchMemesMintStats.mockResolvedValue({
      count: 2,
      page: 1,
      next: 'true',
      data: [{ id: 7 }]
    });

    const result = await handleGetMemesMintStats({
      query: {},
      protocol: 'http',
      get: () => 'localhost:3000',
      originalUrl: '/api/memes-mint-stats'
    } as any);

    expect(mockFetchMemesMintStats).toHaveBeenCalledWith(
      1,
      DEFAULT_PAGE_SIZE,
      'ASC'
    );
    expect(result.data).toEqual([{ mapped: 7 }]);
    expect(result.next).toContain('page=2');
  });

  it.each([{ page_size: '0' }, { sort_direction: 'sideways' }])(
    'rejects the list query %p',
    async (query) => {
      await expect(
        handleGetMemesMintStats({ query } as any)
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  );

  it('returns totals and yearly figures as the database gives them', async () => {
    mockFetchMemesMintStatsTotals.mockResolvedValue({ total_count: 0 });
    mockFetchMemesMintStatsYearly.mockResolvedValue([]);

    await expect(handleGetMemesMintStatsTotal({} as any)).resolves.toEqual({
      total_count: 0
    });
    await expect(handleGetMemesMintStatsYearly({} as any)).resolves.toEqual([]);
  });

  it('returns one row by id, 404s when missing and 400s on a bad id', async () => {
    mockFetchMemesMintStatById.mockResolvedValueOnce({ id: 3 });
    await expect(
      handleGetMemesMintStatsById({ params: { id: '3' } } as any)
    ).resolves.toEqual({ mapped: 3 });
    expect(mockFetchMemesMintStatById).toHaveBeenCalledWith(3);

    mockFetchMemesMintStatById.mockResolvedValueOnce(null);
    await expect(
      handleGetMemesMintStatsById({ params: { id: '9' } } as any)
    ).rejects.toThrow(
      new NotFoundException('Memes mint stats for id 9 not found')
    );

    await expect(
      handleGetMemesMintStatsById({ params: { id: '0' } } as any)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
