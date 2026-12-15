const mockService = {
  getCommunityMetricsSummary: jest.fn(),
  getCommunityMetricsSeries: jest.fn(),
  getCommunityMintMetrics: jest.fn()
};

jest.mock('@/api/community-metrics/community-metrics.service', () => ({
  communityMetricsService: mockService
}));

import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { BadRequestException } from '@/exceptions';
import { Time } from '@/time';
import {
  handleGetCommunityMetrics,
  handleGetCommunityMetricsSeries,
  handleGetCommunityMintMetrics
} from './community-metrics.handlers';

const DAY = Time.days(1).toMillis();
const SINCE = 1762128000000;

describe('community-metrics handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the summary for an interval and requires one', async () => {
    mockService.getCommunityMetricsSummary.mockResolvedValue({ a: 1 });
    await expect(
      handleGetCommunityMetrics({ query: { interval: 'WEEK' } } as any)
    ).resolves.toEqual({ a: 1 });
    expect(mockService.getCommunityMetricsSummary.mock.calls[0][0]).toBe(
      'WEEK'
    );

    await expect(
      handleGetCommunityMetrics({ query: {} } as any)
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('passes a valid series range as numbers', async () => {
    mockService.getCommunityMetricsSeries.mockResolvedValue({ b: 2 });
    await expect(
      handleGetCommunityMetricsSeries({
        query: { since: String(SINCE), to: String(SINCE + 7 * DAY) }
      } as any)
    ).resolves.toEqual({ b: 2 });
    expect(mockService.getCommunityMetricsSeries.mock.calls[0][0]).toEqual({
      since: SINCE,
      to: SINCE + 7 * DAY
    });
  });

  it.each([
    [
      'to before since',
      SINCE,
      SINCE - DAY,
      '"to" must be greater than "since".'
    ],
    ['under a day', SINCE, SINCE + DAY - 1, 'at least one day after'],
    ['over a year', SINCE - 366 * DAY, SINCE, 'more than 365 days apart'],
    [
      'in the future',
      Date.now(),
      Date.now() + 2 * DAY,
      'cannot be in the future'
    ]
  ])('rejects a series range %s', async (_name, since, to, message) => {
    await expect(
      handleGetCommunityMetricsSeries({ query: { since, to } } as any)
    ).rejects.toThrow(message);
  });

  it('lists mints with defaults and rejects an unknown sort', async () => {
    mockService.getCommunityMintMetrics.mockResolvedValue({ c: 3 });
    await handleGetCommunityMintMetrics({ query: {} } as any);
    expect(mockService.getCommunityMintMetrics.mock.calls[0][0]).toEqual({
      page: 1,
      page_size: DEFAULT_PAGE_SIZE,
      sort_direction: 'DESC',
      sort: 'mint_time'
    });

    await expect(
      handleGetCommunityMintMetrics({ query: { sort: 'other' } } as any)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
