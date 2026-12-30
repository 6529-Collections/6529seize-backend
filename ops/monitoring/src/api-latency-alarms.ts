// Keeps one CloudWatch alarm per busy API route, from the latency policy
// (api-latency-policy.json): a route with enough requests in the window
// alarms when its percentile reaches its bucket's threshold, or the default.
// CloudWatch evaluates the alarms; this job only creates, updates and removes
// them, so a failed run leaves the existing alarms working.
// README.md, "Latency policy for every endpoint".
import {
  CloudWatchClient,
  DeleteAlarmsCommand,
  DescribeAlarmsCommand,
  GetMetricDataCommand,
  ListMetricsCommand,
  PutMetricAlarmCommand,
  type MetricAlarm,
  type MetricDataQuery,
  type PutMetricAlarmCommandInput
} from '@aws-sdk/client-cloudwatch';
import POLICY from './api-latency-policy.generated.json' with { type: 'json' };
import { hash, type Environment } from './contract.js';

export const API_NAMESPACE = '6529/Api';
export const API_METRIC = 'Latency';
/** The bucket name of a route that is in no bucket. */
export const DEFAULT_BUCKET = 'default';
/**
 * Part of every alarm description. Raise it when the alarm definition built
 * here changes shape, so the next run rewrites every alarm.
 */
export const DEFINITION_VERSION = 1;
/** A route keeps its alarm this long after its last window with enough requests. */
export const RETIRE_AFTER_DAYS = 14;
const MAX_ALARM_NAME = 255;
const MAX_QUERIES_PER_CALL = 500;
const MAX_DATAPOINTS_PER_CALL = 100_000;
const MAX_NAMES_PER_DELETE = 100;
// PutMetricAlarm allows three requests per second in a region.
const PUT_INTERVAL_MS = 350;
const MAX_PUTS_PER_RUN = 400;
const HOUR_SECONDS = 3600;

export interface RouteThreshold {
  bucket: string;
  thresholdMs: number;
}
export interface LatencyPolicy {
  /** The environments whose source stack runs the job. */
  environments: string[];
  statistic: string;
  windowSeconds: number;
  minRequests: number;
  defaultThresholdMs: number;
  routes: Record<string, RouteThreshold>;
  excluded: string[];
}
export const LATENCY_POLICY: LatencyPolicy = POLICY;

const compareCodeUnits = (left: string, right: string): number => {
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

export const latencyAlarmPrefix = (environment: Environment): string =>
  `seize-monitoring-${environment}-api-latency/`;

export const latencySyncName = (environment: Environment): string =>
  `seize-monitoring-${environment}-api-latency-sync`;

/** The alarm of a route: the prefix plus the route label, as people read it. */
export function latencyAlarmName(
  environment: Environment,
  route: string
): string {
  const name = latencyAlarmPrefix(environment) + route;
  if (name.length <= MAX_ALARM_NAME) return name;
  const digest = hash(route).slice(0, 12);
  return `${name.slice(0, MAX_ALARM_NAME - digest.length - 1)}~${digest}`;
}

export function routeThreshold(
  policy: LatencyPolicy,
  route: string
): RouteThreshold {
  return Object.hasOwn(policy.routes, route)
    ? policy.routes[route]!
    : { bucket: DEFAULT_BUCKET, thresholdMs: policy.defaultThresholdMs };
}

function windowText(seconds: number): string {
  if (seconds === HOUR_SECONDS) return 'hour';
  if (seconds % HOUR_SECONDS === 0) return `${seconds / HOUR_SECONDS} hours`;
  return `${seconds / 60} minutes`;
}

function describeAlarm(
  environment: Environment,
  policy: LatencyPolicy,
  route: string,
  { bucket, thresholdMs }: RouteThreshold
): string {
  const source =
    bucket === DEFAULT_BUCKET
      ? 'the default threshold'
      : `the threshold of bucket "${bucket}"`;
  return `${policy.statistic} latency of ${route} over the last ${windowText(policy.windowSeconds)} is at least ${thresholdMs} ms (${source}), with at least ${policy.minRequests} requests in that window. Missing data keeps the current state. To change the threshold, move the route to a bucket in ops/monitoring/api-latency-policy.json. Kept by ${latencySyncName(environment)} (definition ${DEFINITION_VERSION}).`;
}

/** The alarm the policy asks for on one route. */
export function desiredAlarm(
  environment: Environment,
  policy: LatencyPolicy,
  route: string,
  topicArn?: string
): PutMetricAlarmCommandInput {
  const threshold = routeThreshold(policy, route);
  const metric = {
    Namespace: API_NAMESPACE,
    MetricName: API_METRIC,
    Dimensions: [
      { Name: 'Environment', Value: environment },
      { Name: 'Route', Value: route }
    ]
  };
  const stat = (Id: string, Stat: string): MetricDataQuery => ({
    Id,
    ReturnData: false,
    MetricStat: { Metric: metric, Period: policy.windowSeconds, Stat }
  });
  const actions = topicArn ? [topicArn] : [];
  return {
    AlarmName: latencyAlarmName(environment, route),
    AlarmDescription: describeAlarm(environment, policy, route, threshold),
    // A percentile from a handful of requests is noise: the gate drops those
    // windows, and missing data never changes the alarm state.
    Metrics: [
      stat('latency', policy.statistic),
      stat('requests', 'SampleCount'),
      {
        Id: 'gated',
        Expression: `IF(requests >= ${policy.minRequests}, latency)`,
        Label: `${policy.statistic} latency with at least ${policy.minRequests} requests`,
        ReturnData: true
      }
    ],
    EvaluationPeriods: 1,
    DatapointsToAlarm: 1,
    Threshold: threshold.thresholdMs,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    TreatMissingData: 'ignore',
    ActionsEnabled: true,
    AlarmActions: actions,
    // No OK action. A new alarm leaves INSUFFICIENT_DATA for OK at its first
    // evaluation, which would send one email per alarm the job creates. The
    // recovery still reaches Discord through the state-change event.
    OKActions: [],
    Tags: [{ Key: 'ManagedBy', Value: latencySyncName(environment) }]
  };
}

/** The route an alarm watches, read from its metric, never from its name. */
export function alarmRoute(alarm: MetricAlarm): string | undefined {
  for (const query of alarm.Metrics ?? []) {
    const metric = query.MetricStat?.Metric;
    if (metric?.Namespace !== API_NAMESPACE || metric.MetricName !== API_METRIC)
      continue;
    const route = metric.Dimensions?.find(
      (dimension) => dimension.Name === 'Route'
    )?.Value;
    if (route) return route;
  }
  return undefined;
}

const sameList = (left: string[] = [], right: string[] = []): boolean =>
  left.length === right.length &&
  [...left].sort(compareCodeUnits).join('\n') ===
    [...right].sort(compareCodeUnits).join('\n');

/**
 * The description states every policy value and the definition version, so
 * an alarm is current when it, the threshold and the actions match.
 */
export function upToDate(
  existing: MetricAlarm,
  desired: PutMetricAlarmCommandInput
): boolean {
  return (
    existing.AlarmDescription === desired.AlarmDescription &&
    existing.Threshold === desired.Threshold &&
    sameList(existing.AlarmActions, desired.AlarmActions) &&
    sameList(existing.OKActions, desired.OKActions)
  );
}

export interface PlannedAlarm {
  action: 'create' | 'update';
  route: string;
  bucket: string;
  thresholdMs: number;
  input: PutMetricAlarmCommandInput;
}
export interface PlannedRemoval {
  name: string;
  reason: 'excluded' | 'renamed' | 'inactive';
}
export interface SyncPlan {
  put: PlannedAlarm[];
  remove: PlannedRemoval[];
  /** Alarms that already match the policy. */
  current: number;
  /** Alarms under the prefix that watch no API route; never touched. */
  foreign: number;
}

interface ExistingAlarm {
  name: string;
  route: string;
  alarm: MetricAlarm;
}

function recognise(
  environment: Environment,
  existing: readonly MetricAlarm[]
): { owned: ExistingAlarm[]; foreign: number } {
  const prefix = latencyAlarmPrefix(environment);
  const owned: ExistingAlarm[] = [];
  let foreign = 0;
  for (const alarm of existing) {
    const name = alarm.AlarmName;
    const route = alarmRoute(alarm);
    if (name?.startsWith(prefix) && route) owned.push({ name, route, alarm });
    else foreign += 1;
  }
  return { owned, foreign };
}

/**
 * What one run changes. Every route that reached the minimum in the window
 * gets an alarm; every alarm that exists follows the policy, busy or not, so
 * a threshold change reaches quiet routes too. Excluded routes lose theirs.
 */
export function planSync(input: {
  environment: Environment;
  policy: LatencyPolicy;
  busyRoutes: readonly string[];
  existing: readonly MetricAlarm[];
  topicArn?: string;
}): SyncPlan {
  const { environment, policy, topicArn } = input;
  const excluded = new Set(policy.excluded);
  const { owned, foreign } = recognise(environment, input.existing);
  const plan: SyncPlan = { put: [], remove: [], current: 0, foreign };
  const kept = new Map<string, MetricAlarm>();
  for (const { name, route, alarm } of owned) {
    if (excluded.has(route)) plan.remove.push({ name, reason: 'excluded' });
    else if (name !== latencyAlarmName(environment, route))
      plan.remove.push({ name, reason: 'renamed' });
    else kept.set(route, alarm);
  }
  const routes = new Set(
    [...input.busyRoutes, ...kept.keys()].filter(
      (route) => !excluded.has(route)
    )
  );
  for (const route of [...routes].sort(compareCodeUnits)) {
    const desired = desiredAlarm(environment, policy, route, topicArn);
    const alarm = kept.get(route);
    if (alarm && upToDate(alarm, desired)) {
      plan.current += 1;
      continue;
    }
    plan.put.push({
      action: alarm ? 'update' : 'create',
      route,
      ...routeThreshold(policy, route),
      input: desired
    });
  }
  plan.remove.sort((left, right) => compareCodeUnits(left.name, right.name));
  return plan;
}

/**
 * An upper bound on the requests of any window in a history of fixed periods
 * of the window's length: a window overlaps at most two periods, so it never
 * holds more than the two largest periods together.
 */
export function peakWindowRequests(values: readonly number[]): number {
  const [first = 0, second = 0] = [...values].sort(
    (left, right) => right - left
  );
  return first + second;
}

/**
 * Alarms whose route had no window with enough requests in the lookback.
 * `peakRequests` holds only routes whose history was read completely; a route
 * missing from it keeps its alarm.
 */
export function planRetirement(input: {
  environment: Environment;
  policy: LatencyPolicy;
  existing: readonly MetricAlarm[];
  peakRequests: ReadonlyMap<string, number>;
}): PlannedRemoval[] {
  const { owned } = recognise(input.environment, input.existing);
  return owned
    .filter(({ route }) => {
      const peak = input.peakRequests.get(route);
      return peak !== undefined && peak < input.policy.minRequests;
    })
    .map(({ name }): PlannedRemoval => ({ name, reason: 'inactive' }))
    .sort((left, right) => compareCodeUnits(left.name, right.name));
}

// ------------------------------------------------------------ CloudWatch

/** The CloudWatch operations the job needs; tests replace them. */
export interface LatencyAlarmApi {
  /** Route labels with requests in the last three hours. */
  listRoutes(environment: Environment): Promise<string[]>;
  /**
   * The request counts of each route between start and end, one value per
   * period. A route whose series could not be read completely is left out.
   */
  requestCounts(query: {
    environment: Environment;
    routes: readonly string[];
    start: Date;
    end: Date;
    periodSeconds: number;
  }): Promise<Map<string, number[]>>;
  listAlarms(prefix: string): Promise<MetricAlarm[]>;
  putAlarm(input: PutMetricAlarmCommandInput): Promise<void>;
  deleteAlarms(names: readonly string[]): Promise<void>;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    result.push(items.slice(index, index + size));
  return result;
}

async function readCounts(
  client: CloudWatchClient,
  query: Parameters<LatencyAlarmApi['requestCounts']>[0],
  routes: readonly string[]
): Promise<Map<string, number[]>> {
  const values = new Map<string, number[]>();
  const incomplete = new Set<string>();
  let token: string | undefined;
  do {
    const page = await client.send(
      new GetMetricDataCommand({
        StartTime: query.start,
        EndTime: query.end,
        NextToken: token,
        MetricDataQueries: routes.map((route, index) => ({
          Id: `r${index}`,
          MetricStat: {
            Metric: {
              Namespace: API_NAMESPACE,
              MetricName: API_METRIC,
              Dimensions: [
                { Name: 'Environment', Value: query.environment },
                { Name: 'Route', Value: route }
              ]
            },
            Period: query.periodSeconds,
            Stat: 'SampleCount'
          }
        }))
      })
    );
    for (const result of page.MetricDataResults ?? []) {
      const route = routes[Number(result.Id?.slice(1))];
      if (route === undefined) continue;
      values.set(route, [
        ...(values.get(route) ?? []),
        ...(result.Values ?? [])
      ]);
      // PartialData on a page that has a next page is ordinary paging.
      if (
        result.StatusCode === 'InternalError' ||
        result.StatusCode === 'Forbidden' ||
        (result.StatusCode === 'PartialData' && !page.NextToken)
      )
        incomplete.add(route);
    }
    token = page.NextToken;
  } while (token);
  for (const route of incomplete) values.delete(route);
  return values;
}

export function cloudWatchLatencyApi(
  client = new CloudWatchClient({ maxAttempts: 5 })
): LatencyAlarmApi {
  return {
    async listRoutes(environment) {
      const routes = new Set<string>();
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListMetricsCommand({
            Namespace: API_NAMESPACE,
            MetricName: API_METRIC,
            Dimensions: [{ Name: 'Environment', Value: environment }],
            RecentlyActive: 'PT3H',
            NextToken: token
          })
        );
        for (const metric of page.Metrics ?? []) {
          const route = metric.Dimensions?.find(
            (dimension) => dimension.Name === 'Route'
          )?.Value;
          if (route) routes.add(route);
        }
        token = page.NextToken;
      } while (token);
      return [...routes].sort(compareCodeUnits);
    },
    async requestCounts(query) {
      const periods = Math.max(
        1,
        Math.ceil(
          (query.end.getTime() - query.start.getTime()) /
            (query.periodSeconds * 1000)
        )
      );
      const size = Math.max(
        1,
        Math.min(
          MAX_QUERIES_PER_CALL,
          Math.floor(MAX_DATAPOINTS_PER_CALL / (periods + 1))
        )
      );
      const counts = new Map<string, number[]>();
      for (const routes of chunks(query.routes, size))
        for (const [route, values] of await readCounts(client, query, routes))
          counts.set(route, values);
      return counts;
    },
    async listAlarms(prefix) {
      const alarms: MetricAlarm[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new DescribeAlarmsCommand({
            AlarmNamePrefix: prefix,
            AlarmTypes: ['MetricAlarm'],
            MaxRecords: 100,
            NextToken: token
          })
        );
        alarms.push(...(page.MetricAlarms ?? []));
        token = page.NextToken;
      } while (token);
      return alarms;
    },
    async putAlarm(input) {
      await client.send(new PutMetricAlarmCommand(input));
    },
    async deleteAlarms(names) {
      for (const batch of chunks(names, MAX_NAMES_PER_DELETE))
        await client.send(new DeleteAlarmsCommand({ AlarmNames: batch }));
    }
  };
}

// ------------------------------------------------------------------ run

export interface SyncSummary {
  environment: Environment;
  dryRun: boolean;
  /** Route labels with requests in the last three hours. */
  routes: number;
  /** Of those, the ones with enough requests in the window and not excluded. */
  busy: number;
  created: number;
  updated: number;
  removed: number;
  current: number;
  foreign: number;
  /** Changes left for the next run because this one reached its limit. */
  deferred: number;
  /**
   * Alarms CloudWatch refused in this run, by error name. One refused alarm
   * does not keep the routes after it from getting theirs.
   */
  failed: Record<string, number>;
  /** Only on a dry run: what a real run would do. */
  plan?: {
    put: Omit<PlannedAlarm, 'input'>[];
    remove: PlannedRemoval[];
  };
}

const sum = (values: readonly number[]): number =>
  values.reduce((total, value) => total + value, 0);

async function inactiveAlarms(input: {
  environment: Environment;
  policy: LatencyPolicy;
  api: LatencyAlarmApi;
  existing: readonly MetricAlarm[];
  busy: ReadonlySet<string>;
  end: Date;
}): Promise<PlannedRemoval[]> {
  const { environment, policy, api, existing, end } = input;
  // A route that is busy now cannot be inactive; do not pay to read it.
  const quiet = recognise(environment, existing)
    .owned.map(({ route }) => route)
    .filter((route) => !input.busy.has(route));
  if (!quiet.length) return [];
  const history = await api.requestCounts({
    environment,
    routes: [...new Set(quiet)],
    start: new Date(
      end.getTime() - RETIRE_AFTER_DAYS * 24 * HOUR_SECONDS * 1000
    ),
    end,
    periodSeconds: policy.windowSeconds
  });
  const peakRequests = new Map(
    [...history].map(([route, values]) => [route, peakWindowRequests(values)])
  );
  return planRetirement({ environment, policy, existing, peakRequests });
}

/**
 * One run. `retire` also removes alarms of routes without enough requests in
 * any window of the last RETIRE_AFTER_DAYS days; `dryRun` changes nothing and
 * returns the plan.
 */
/** The name only: an SDK message can hold an account id or an ARN. */
const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'Error';

/**
 * Writes the planned alarms, paced under the PutMetricAlarm rate limit. An
 * alarm CloudWatch refuses is counted and the rest are still written.
 */
async function writeAlarms(
  api: LatencyAlarmApi,
  planned: readonly PlannedAlarm[],
  summary: SyncSummary,
  sleep: (milliseconds: number) => Promise<void>
): Promise<void> {
  for (const [index, { action, input }] of planned.entries()) {
    if (index > 0) await sleep(PUT_INTERVAL_MS);
    try {
      await api.putAlarm(input);
      summary[action === 'create' ? 'created' : 'updated'] += 1;
    } catch (error) {
      const name = errorName(error);
      summary.failed[name] = (summary.failed[name] ?? 0) + 1;
    }
  }
}

export async function syncLatencyAlarms(input: {
  environment: Environment;
  policy: LatencyPolicy;
  api: LatencyAlarmApi;
  topicArn?: string;
  now: number;
  dryRun?: boolean;
  retire?: boolean;
  maxPuts?: number;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<SyncSummary> {
  const { environment, policy, api, topicArn } = input;
  const sleep =
    input.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const end = new Date(Math.floor(input.now / 60_000) * 60_000);
  const start = new Date(end.getTime() - policy.windowSeconds * 1000);
  const routes = await api.listRoutes(environment);
  const counts = await api.requestCounts({
    environment,
    routes,
    start,
    end,
    periodSeconds: policy.windowSeconds
  });
  const excluded = new Set(policy.excluded);
  // An unaligned window can come back as two datapoints; their sum is the
  // window's request count either way.
  const busyRoutes = routes.filter(
    (route) =>
      !excluded.has(route) && sum(counts.get(route) ?? []) >= policy.minRequests
  );
  const existing = await api.listAlarms(latencyAlarmPrefix(environment));
  const plan = planSync({
    environment,
    policy,
    busyRoutes,
    existing,
    topicArn
  });
  if (input.retire) {
    const leaving = new Set(plan.remove.map(({ name }) => name));
    const inactive = await inactiveAlarms({
      environment,
      policy,
      api,
      existing,
      busy: new Set(busyRoutes),
      end
    });
    const retired = new Set(inactive.map(({ name }) => name));
    plan.remove.push(...inactive.filter(({ name }) => !leaving.has(name)));
    // Do not rewrite an alarm in the same run that removes it.
    plan.put = plan.put.filter(
      ({ input: alarm }) => !retired.has(alarm.AlarmName ?? '')
    );
  }
  const summary: SyncSummary = {
    environment,
    dryRun: input.dryRun === true,
    routes: routes.length,
    busy: busyRoutes.length,
    created: 0,
    updated: 0,
    removed: 0,
    current: plan.current,
    foreign: plan.foreign,
    deferred: 0,
    failed: {}
  };
  if (input.dryRun) {
    summary.plan = {
      put: plan.put.map(({ action, route, bucket, thresholdMs }) => ({
        action,
        route,
        bucket,
        thresholdMs
      })),
      remove: plan.remove
    };
    return summary;
  }
  if (plan.remove.length) {
    await api.deleteAlarms(plan.remove.map(({ name }) => name));
    summary.removed = plan.remove.length;
  }
  const limit = input.maxPuts ?? MAX_PUTS_PER_RUN;
  await writeAlarms(api, plan.put.slice(0, limit), summary, sleep);
  summary.deferred = Math.max(0, plan.put.length - limit);
  return summary;
}
