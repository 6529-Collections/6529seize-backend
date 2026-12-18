import { parseAlarmMetadata, record } from './contract.js';

const API_NAMESPACE = '6529/Api';
const API_METRIC = 'Latency';

// AWS reasonData is structured JSON; never forward the free-form reason,
// description, metric expressions, or the original reasonData.
function reasonData(state: unknown): Record<string, unknown> {
  const raw = record(state).reasonData;
  if (typeof raw !== 'string' || raw.length > 8192) return {};
  try {
    return record(JSON.parse(raw));
  } catch {
    return {};
  }
}

// With one evaluated datapoint it is the value the alarm compared with its
// threshold. Several datapoints carry no stated order, so none is picked.
function evaluatedDatapoint(data: Record<string, unknown>): unknown {
  const points = data.recentDatapoints;
  return Array.isArray(points) && points.length === 1 ? points[0] : undefined;
}

/**
 * An alarm on the API request metric of one route label, watched directly or
 * through the request-count gate (the percentile, the sample count and their
 * expression). The route label is a template the API registers, never a
 * request path, and parseAlarmMetadata accepts nothing else.
 */
function apiLatency(
  metrics: readonly unknown[]
): { metricStat: Record<string, unknown>; route: unknown } | undefined {
  const stats = metrics
    .map((entry) => record(record(entry).metricStat))
    .filter((stat) => Object.keys(stat).length > 0);
  const sameMetric = stats.every((stat) => {
    const metric = record(stat.metric);
    return metric.namespace === API_NAMESPACE && metric.name === API_METRIC;
  });
  if (!stats.length || !sameMetric) return undefined;
  const routes = new Set(
    stats.map((stat) => record(record(stat.metric).dimensions).Route)
  );
  const measured = stats.find((stat) => stat.stat !== 'SampleCount');
  return routes.size === 1 && measured
    ? { metricStat: measured, route: [...routes][0] }
    : undefined;
}

export function cloudWatchAlarmMetadata(detail: Record<string, unknown>) {
  const configured = record(detail.configuration).metrics;
  const metrics: unknown[] = Array.isArray(configured) ? configured : [];
  const latency = apiLatency(metrics);
  // Any other metric-math/composite alarm must not be labeled as its first
  // input metric.
  const single =
    metrics.length === 1 ? record(record(metrics[0]).metricStat) : {};
  const metricStat = latency?.metricStat ?? single;
  const metric = record(metricStat.metric);
  const data = reasonData(detail.state);
  return parseAlarmMetadata({
    name: detail.alarmName,
    namespace: metric.namespace,
    metric: metric.name,
    statistic: metricStat.stat,
    periodSeconds: metricStat.period,
    threshold: data.threshold,
    endpoint: latency?.route,
    value: latency ? evaluatedDatapoint(data) : undefined
  });
}
