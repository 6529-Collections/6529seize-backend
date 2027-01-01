const mockGetStats = jest.fn();

jest.mock('@/api/collected-stats/api.collected-stats.service', () => ({
  collectedStatsService: { getStats: mockGetStats }
}));

import { handleGetCollectedStats } from './collected-stats.handlers';

describe('collected-stats handler', () => {
  it('returns the stats for the identity in the path', async () => {
    mockGetStats.mockResolvedValue({ total: 1 });

    await expect(
      handleGetCollectedStats({ params: { identityKey: 'punk6529' } } as any)
    ).resolves.toEqual({ total: 1 });
    expect(mockGetStats).toHaveBeenCalledWith('punk6529', {
      timer: undefined
    });
  });
});
