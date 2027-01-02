import { MetricRollupHourMetric as Metric } from '@/entities/IMetricRollupHour';
import type { MetricsDb } from '@/metrics/MetricsDb';
import { CommunityMetricsService } from './community-metrics.service';

it('keeps live TDH samples and never requests archived grant history for the dashboard', async () => {
  const db = {
    getMetricGroups: jest.fn().mockResolvedValue([]),
    getLatestMetricSample: jest
      .fn()
      .mockResolvedValue({ event_count: 2, value_sum: 4321 }),
    getMetricBucketSums: jest.fn().mockResolvedValue([]),
    getMetricBucketDistinctCounts: jest.fn().mockResolvedValue([]),
    getMetricSamplesInRange: jest.fn().mockResolvedValue([]),
    getLatestMetricSamplesBefore: jest.fn().mockResolvedValue([])
  };
  const service = new CommunityMetricsService(db as unknown as MetricsDb);
  const summary = await service.getCommunityMetricsSummary('DAY', {});
  expect(summary.network_tdh.newer.value_count).toBe(4321);
  for (const sample of [
    summary.xtdh_granted.older,
    summary.xtdh_granted.newer
  ]) {
    expect(sample).toMatchObject({ event_count: 0, value_count: 0 });
  }
  expect(
    db.getLatestMetricSample.mock.calls.map(([metric]) => metric)
  ).not.toContain(Metric.XTDH_GRANTED);
  const series = await service.getCommunityMetricsSeries(
    { since: 0, to: 86400000 },
    {}
  );
  expect(series.network_tdh).toEqual([0]);
  expect(series.xtdh_granted).toEqual([]);
  for (const read of [
    db.getMetricSamplesInRange,
    db.getLatestMetricSamplesBefore
  ]) {
    expect(read.mock.calls[0][0]).toContain(Metric.NETWORK_TDH);
    expect(read.mock.calls[0][0]).not.toContain(Metric.XTDH_GRANTED);
  }
});
