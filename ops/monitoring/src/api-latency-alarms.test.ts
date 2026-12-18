import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {
  CloudWatchClient,
  DeleteAlarmsCommand,
  DescribeAlarmsCommand,
  GetMetricDataCommand,
  ListMetricsCommand,
  type MetricAlarm,
  type PutMetricAlarmCommandInput
} from '@aws-sdk/client-cloudwatch';
import {
  DEFINITION_VERSION,
  LATENCY_POLICY,
  RETIRE_AFTER_DAYS,
  alarmRoute,
  cloudWatchLatencyApi,
  desiredAlarm,
  latencyAlarmName,
  latencyAlarmPrefix,
  peakWindowRequests,
  planRetirement,
  planSync,
  routeThreshold,
  syncLatencyAlarms,
  upToDate,
  type LatencyAlarmApi,
  type LatencyPolicy
} from './api-latency-alarms.js';

const SLOW = 'POST /api/drop-media/multipart-upload/completion';
const DROPS = 'POST /api/drops';
const WAVES = 'GET /api/waves/:id';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:alarms';
const NOW = Date.parse('2026-12-18T10:07:42Z');
const policy: LatencyPolicy = {
  environments: ['prod'],
  statistic: 'p95',
  windowSeconds: 3600,
  minRequests: 100,
  defaultThresholdMs: 1000,
  routes: { [SLOW]: { bucket: 'media-ready-wait', thresholdMs: 4000 } },
  excluded: ['(unmatched)']
};
/** What DescribeAlarms returns for an alarm PutMetricAlarm created. */
const stored = (
  input: PutMetricAlarmCommandInput,
  state: MetricAlarm['StateValue'] = 'OK'
): MetricAlarm => ({
  AlarmName: input.AlarmName,
  AlarmDescription: input.AlarmDescription,
  Metrics: input.Metrics,
  Threshold: input.Threshold,
  AlarmActions: input.AlarmActions,
  OKActions: input.OKActions,
  StateValue: state
});
const existingFor = (
  route: string,
  from = policy,
  topic: string | undefined = TOPIC
) => stored(desiredAlarm('prod', from, route, topic));

test('the bundled policy is the shipped one', () => {
  assert.deepEqual(LATENCY_POLICY.environments, ['prod']);
  assert.equal(LATENCY_POLICY.statistic, 'p95');
  assert.equal(LATENCY_POLICY.windowSeconds, 3600);
  assert.equal(LATENCY_POLICY.minRequests, 100);
  assert.equal(LATENCY_POLICY.defaultThresholdMs, 2000);
  assert.deepEqual(routeThreshold(LATENCY_POLICY, SLOW), {
    bucket: 'media-ready-wait',
    thresholdMs: 4000
  });
});

test('an alarm names its route and states the threshold, the gate and where to change it', () => {
  const alarm = desiredAlarm('prod', policy, DROPS, TOPIC);
  assert.equal(
    alarm.AlarmName,
    'seize-monitoring-prod-api-latency/POST /api/drops'
  );
  assert.equal(
    alarm.AlarmDescription,
    `p95 latency of POST /api/drops over the last hour is at least 1000 ms (the default threshold), with at least 100 requests in that window. Missing data keeps the current state. To change the threshold, move the route to a bucket in ops/monitoring/api-latency-policy.json. Kept by seize-monitoring-prod-api-latency-sync (definition ${DEFINITION_VERSION}).`
  );
  const dimensions = [
    { Name: 'Environment', Value: 'prod' },
    { Name: 'Route', Value: DROPS }
  ];
  const metric = {
    Namespace: '6529/Api',
    MetricName: 'Latency',
    Dimensions: dimensions
  };
  assert.deepEqual(alarm.Metrics, [
    {
      Id: 'latency',
      ReturnData: false,
      MetricStat: { Metric: metric, Period: 3600, Stat: 'p95' }
    },
    {
      Id: 'requests',
      ReturnData: false,
      MetricStat: { Metric: metric, Period: 3600, Stat: 'SampleCount' }
    },
    {
      Id: 'gated',
      Expression: 'IF(requests >= 100, latency)',
      Label: 'p95 latency with at least 100 requests',
      ReturnData: true
    }
  ]);
  assert.equal(alarm.Threshold, 1000);
  assert.equal(alarm.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
  assert.equal(alarm.EvaluationPeriods, 1);
  assert.equal(alarm.DatapointsToAlarm, 1);
  assert.equal(alarm.TreatMissingData, 'ignore');
  // Email on ALARM only: a new alarm's first OK would otherwise send one
  // email per alarm the job creates.
  assert.deepEqual(alarm.AlarmActions, [TOPIC]);
  assert.deepEqual(alarm.OKActions, []);
  assert.equal(alarmRoute(stored(alarm)), DROPS);
});

test('a route in a bucket gets the bucket threshold and says so; without a topic there are no actions', () => {
  const alarm = desiredAlarm('staging', policy, SLOW);
  assert.equal(alarm.Threshold, 4000);
  assert.match(
    alarm.AlarmDescription ?? '',
    /is at least 4000 ms \(the threshold of bucket "media-ready-wait"\)/
  );
  assert.equal(alarm.AlarmName, `seize-monitoring-staging-api-latency/${SLOW}`);
  assert.deepEqual(alarm.AlarmActions, []);
  assert.deepEqual(alarm.OKActions, []);
});

test('other windows read naturally in the description', () => {
  for (const [windowSeconds, text] of [
    [7200, 'over the last 2 hours'],
    [900, 'over the last 15 minutes']
  ] as const)
    assert.ok(
      desiredAlarm(
        'prod',
        { ...policy, windowSeconds },
        DROPS
      ).AlarmDescription?.includes(text)
    );
});

test('an alarm name never exceeds the CloudWatch limit and stays distinct', () => {
  const long = `GET /api/${'x'.repeat(300)}`;
  const name = latencyAlarmName('prod', long);
  assert.equal(name.length, 255);
  assert.ok(name.startsWith(latencyAlarmPrefix('prod')));
  assert.notEqual(name, latencyAlarmName('prod', `${long}y`));
});

test('a run creates alarms for busy routes, follows the policy on existing ones and drops excluded ones', () => {
  const stale = existingFor(WAVES, { ...policy, defaultThresholdMs: 800 });
  const foreign: MetricAlarm = {
    AlarmName: `${latencyAlarmPrefix('prod')}hand-made`,
    Namespace: 'AWS/Lambda',
    MetricName: 'Errors'
  };
  const plan = planSync({
    environment: 'prod',
    policy,
    busyRoutes: [DROPS, SLOW, '(unmatched)'],
    existing: [stale, existingFor(SLOW), existingFor('(unmatched)'), foreign],
    topicArn: TOPIC
  });
  assert.deepEqual(
    plan.put.map(({ action, route, bucket, thresholdMs }) => ({
      action,
      route,
      bucket,
      thresholdMs
    })),
    [
      // Quiet in this window, but its alarm still follows the policy.
      { action: 'update', route: WAVES, bucket: 'default', thresholdMs: 1000 },
      { action: 'create', route: DROPS, bucket: 'default', thresholdMs: 1000 }
    ]
  );
  assert.deepEqual(plan.remove, [
    {
      name: 'seize-monitoring-prod-api-latency/(unmatched)',
      reason: 'excluded'
    }
  ]);
  assert.equal(plan.current, 1);
  assert.equal(plan.foreign, 1);
});

test('an alarm is rewritten when its threshold, description or actions differ', () => {
  const desired = desiredAlarm('prod', policy, DROPS, TOPIC);
  assert.equal(upToDate(stored(desired), desired), true);
  for (const change of [
    { Threshold: 999 },
    { AlarmDescription: 'older definition' },
    { AlarmActions: [] },
    { OKActions: [TOPIC] }
  ])
    assert.equal(upToDate({ ...stored(desired), ...change }, desired), false);
});

test('an alarm whose name no longer matches its route is replaced', () => {
  const misplaced = {
    ...existingFor(DROPS),
    AlarmName: `${latencyAlarmPrefix('prod')}old name`
  };
  const plan = planSync({
    environment: 'prod',
    policy,
    busyRoutes: [],
    existing: [misplaced],
    topicArn: TOPIC
  });
  assert.deepEqual(plan.remove, [
    { name: misplaced.AlarmName, reason: 'renamed' }
  ]);
  assert.deepEqual(plan.put, []);
});

test('a window never holds more requests than the two largest periods together', () => {
  assert.equal(peakWindowRequests([]), 0);
  assert.equal(peakWindowRequests([40]), 40);
  assert.equal(peakWindowRequests([10, 60, 5, 70]), 130);
});

test('only routes with a complete, quiet history lose their alarm', () => {
  const removed = planRetirement({
    environment: 'prod',
    policy,
    existing: [existingFor(DROPS), existingFor(WAVES), existingFor(SLOW)],
    peakRequests: new Map([
      [DROPS, 99],
      [WAVES, 100]
      // SLOW: history unread, so it stays.
    ])
  });
  assert.deepEqual(removed, [
    { name: latencyAlarmName('prod', DROPS), reason: 'inactive' }
  ]);
});

interface FakeApi extends LatencyAlarmApi {
  alarms: Map<string, MetricAlarm>;
  puts: PutMetricAlarmCommandInput[];
  deleted: string[];
  countQueries: Parameters<LatencyAlarmApi['requestCounts']>[0][];
}
function fakeApi(input: {
  routes: string[];
  window: Record<string, number[]>;
  history?: Record<string, number[]>;
  existing?: MetricAlarm[];
}): FakeApi {
  const alarms = new Map(
    (input.existing ?? []).map((alarm) => [alarm.AlarmName ?? '', alarm])
  );
  const api: FakeApi = {
    alarms,
    puts: [],
    deleted: [],
    countQueries: [],
    listRoutes: async () => input.routes,
    requestCounts: async (query) => {
      api.countQueries.push(query);
      const source =
        query.end.getTime() - query.start.getTime() > query.periodSeconds * 1000
          ? (input.history ?? {})
          : input.window;
      return new Map(
        query.routes
          .filter((route) => Object.hasOwn(source, route))
          .map((route) => [route, source[route]!])
      );
    },
    listAlarms: async (prefix) =>
      [...alarms.values()].filter((alarm) =>
        alarm.AlarmName?.startsWith(prefix)
      ),
    putAlarm: async (alarm) => {
      api.puts.push(alarm);
      alarms.set(alarm.AlarmName ?? '', {
        ...stored(alarm),
        StateValue:
          alarms.get(alarm.AlarmName ?? '')?.StateValue ?? 'INSUFFICIENT_DATA'
      });
    },
    deleteAlarms: async (names) => {
      api.deleted.push(...names);
      for (const name of names) alarms.delete(name);
    }
  };
  return api;
}
const run = (
  api: LatencyAlarmApi,
  extra: Partial<Parameters<typeof syncLatencyAlarms>[0]> = {}
) =>
  syncLatencyAlarms({
    environment: 'prod',
    policy,
    api,
    topicArn: TOPIC,
    now: NOW,
    sleep: async () => undefined,
    ...extra
  });

test('a run reads the last window to the minute and gives every busy route its alarm', async () => {
  const api = fakeApi({
    routes: [DROPS, WAVES, SLOW, '(unmatched)'],
    window: {
      // An unaligned window can come back as two datapoints.
      [DROPS]: [60, 40],
      [WAVES]: [99],
      [SLOW]: [250],
      '(unmatched)': [5000]
    }
  });
  const waits: number[] = [];
  const summary = await run(api, {
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    }
  });
  assert.deepEqual(summary, {
    environment: 'prod',
    dryRun: false,
    routes: 4,
    busy: 2,
    created: 2,
    updated: 0,
    removed: 0,
    current: 0,
    foreign: 0,
    deferred: 0,
    failed: {}
  });
  assert.deepEqual(
    api.puts.map((alarm) => [alarm.AlarmName, alarm.Threshold]),
    [
      [latencyAlarmName('prod', SLOW), 4000],
      [latencyAlarmName('prod', DROPS), 1000]
    ]
  );
  // Paced under the PutMetricAlarm rate limit: a wait between puts only.
  assert.deepEqual(waits, [350]);
  const [query] = api.countQueries;
  assert.equal(query?.end.toISOString(), '2026-12-18T10:07:00.000Z');
  assert.equal(query?.start.toISOString(), '2026-12-18T09:07:00.000Z');
  assert.equal(query?.periodSeconds, 3600);
  // A second run finds everything current.
  const again = await run(api);
  assert.equal(again.created + again.updated + again.removed, 0);
  assert.equal(again.current, 2);
});

test('a dry run changes nothing and returns what a real run would do', async () => {
  const api = fakeApi({
    routes: [DROPS, '(unmatched)'],
    window: { [DROPS]: [150] },
    existing: [existingFor('(unmatched)')]
  });
  const summary = await run(api, { dryRun: true });
  assert.deepEqual(api.puts, []);
  assert.deepEqual(api.deleted, []);
  assert.equal(summary.dryRun, true);
  assert.deepEqual(summary.plan, {
    put: [
      { action: 'create', route: DROPS, bucket: 'default', thresholdMs: 1000 }
    ],
    remove: [
      {
        name: latencyAlarmName('prod', '(unmatched)'),
        reason: 'excluded'
      }
    ]
  });
  assert.equal(summary.created, 0);
});

test('a run that reaches its limit leaves the rest for the next one', async () => {
  const routes = ['GET /api/a', 'GET /api/b', 'GET /api/c'];
  const api = fakeApi({
    routes,
    window: Object.fromEntries(routes.map((route) => [route, [500]]))
  });
  const first = await run(api, { maxPuts: 2 });
  assert.equal(first.created, 2);
  assert.equal(first.deferred, 1);
  const second = await run(api, { maxPuts: 2 });
  assert.equal(second.created, 1);
  assert.equal(second.deferred, 0);
  assert.equal(second.current, 2);
});

test('an alarm CloudWatch refuses does not keep the routes after it from getting theirs', async () => {
  const routes = ['GET /api/a', 'GET /api/b', 'GET /api/c'];
  const api = fakeApi({
    routes,
    window: Object.fromEntries(routes.map((route) => [route, [500]]))
  });
  const put = api.putAlarm;
  let refuse = true;
  api.putAlarm = async (alarm) => {
    if (refuse && alarmRoute(stored(alarm)) === 'GET /api/b')
      throw Object.assign(new Error('PRIVATE account 123456789012'), {
        name: 'ValidationError'
      });
    await put(alarm);
  };
  const first = await run(api);
  assert.equal(first.created, 2);
  assert.deepEqual(first.failed, { ValidationError: 1 });
  assert.equal(JSON.stringify(first).includes('PRIVATE'), false);
  assert.deepEqual(
    [...api.alarms.keys()].map((name) => name.split('-api-latency/')[1]),
    ['GET /api/a', 'GET /api/c']
  );
  // The next run tries the refused alarm again.
  refuse = false;
  const second = await run(api);
  assert.equal(second.created, 1);
  assert.equal(second.current, 2);
  assert.deepEqual(second.failed, {});
});

test('retirement removes quiet alarms, whatever their state, and keeps busy or unread ones', async () => {
  const quiet = 'GET /api/quiet';
  const unread = 'GET /api/unread';
  const outdated = existingFor(quiet, { ...policy, defaultThresholdMs: 500 });
  const api = fakeApi({
    routes: [DROPS],
    window: { [DROPS]: [400] },
    history: { [quiet]: [30, 20, 49], [WAVES]: [70, 40] },
    existing: [
      existingFor(DROPS),
      { ...outdated, StateValue: 'ALARM' },
      existingFor(WAVES),
      existingFor(unread)
    ]
  });
  const summary = await run(api, { retire: true });
  assert.deepEqual(api.deleted, [latencyAlarmName('prod', quiet)]);
  // The alarm that is leaving is not rewritten first.
  assert.deepEqual(api.puts, []);
  assert.equal(summary.removed, 1);
  const history = api.countQueries[1];
  // The busy route is not read again.
  assert.deepEqual(
    [...(history?.routes ?? [])].sort((left, right) => (left < right ? -1 : 1)),
    [quiet, unread, WAVES].sort((left, right) => (left < right ? -1 : 1))
  );
  assert.equal(
    (history?.end.getTime() ?? 0) - (history?.start.getTime() ?? 0),
    RETIRE_AFTER_DAYS * 24 * 3600 * 1000
  );
  // Without the retire flag the history is never read.
  const plain = fakeApi({
    routes: [],
    window: {},
    existing: [existingFor(quiet)]
  });
  await run(plain);
  assert.equal(plain.countQueries.length, 1);
  assert.deepEqual(plain.deleted, []);
});

const routeArbitrary = fc
  .tuple(
    fc.constantFrom('GET', 'POST', 'PUT', 'PATCH', 'DELETE'),
    fc.stringMatching(/^\/[a-z0-9/:_?-]{1,40}$/)
  )
  .map(([method, path]) => `${method} ${path}`);

test('any run converges: afterwards every busy route has one alarm at its threshold and a rerun changes nothing', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(routeArbitrary, { minLength: 1, maxLength: 15 }),
      fc.array(fc.integer({ min: 0, max: 300 }), {
        minLength: 15,
        maxLength: 15
      }),
      fc.array(fc.constantFrom('default', 'bucket', 'excluded', 'stale'), {
        minLength: 15,
        maxLength: 15
      }),
      fc.integer({ min: 1, max: 900_000 }),
      async (routes, requests, places, thresholdMs) => {
        const placed = (kind: string) =>
          routes.filter((_, index) => places[index] === kind);
        const generated: LatencyPolicy = {
          ...policy,
          routes: Object.fromEntries(
            placed('bucket').map((route) => [
              route,
              { bucket: 'slow', thresholdMs }
            ])
          ),
          excluded: placed('excluded')
        };
        const api = fakeApi({
          routes,
          window: Object.fromEntries(
            routes.map((route, index) => [route, [requests[index] ?? 0]])
          ),
          // Alarms left by an older policy, on any route.
          existing: placed('stale').map((route) =>
            existingFor(route, { ...policy, defaultThresholdMs: 123 })
          )
        });
        await run(api, { policy: generated });
        const excluded = new Set(generated.excluded);
        routes.forEach((route, index) => {
          const alarm = api.alarms.get(latencyAlarmName('prod', route));
          const expected =
            !excluded.has(route) &&
            ((requests[index] ?? 0) >= policy.minRequests ||
              places[index] === 'stale');
          assert.equal(alarm !== undefined, expected, route);
          if (alarm)
            assert.equal(
              alarm.Threshold,
              routeThreshold(generated, route).thresholdMs
            );
        });
        const rerun = await run(api, { policy: generated });
        assert.equal(rerun.created + rerun.updated + rerun.removed, 0);
        assert.equal(rerun.current, api.alarms.size);
      }
    ),
    { numRuns: 200 }
  );
});

test('alarm names stay within the limit and distinct routes never share one', () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(
        fc.oneof(routeArbitrary, fc.string({ minLength: 1, maxLength: 400 })),
        { minLength: 2, maxLength: 20 }
      ),
      (routes) => {
        const names = routes.map((route) => latencyAlarmName('staging', route));
        assert.ok(names.every((name) => name.length <= 255));
        assert.ok(
          names.every((name) => name.startsWith(latencyAlarmPrefix('staging')))
        );
        assert.equal(new Set(names).size, routes.length);
      }
    )
  );
});

test('the CloudWatch adapter pages, drops series it could not read completely and batches deletes', async (t) => {
  const client = new CloudWatchClient({ region: 'us-east-1' });
  const sent: unknown[] = [];
  const pages = new Map<unknown, object[]>([
    [
      ListMetricsCommand,
      [
        {
          Metrics: [
            { Dimensions: [{ Name: 'Route', Value: WAVES }] },
            { Dimensions: [{ Name: 'Environment', Value: 'prod' }] }
          ],
          NextToken: 'more'
        },
        { Metrics: [{ Dimensions: [{ Name: 'Route', Value: DROPS }] }] }
      ]
    ],
    [
      GetMetricDataCommand,
      [
        {
          MetricDataResults: [
            { Id: 'r0', Values: [10], StatusCode: 'PartialData' },
            { Id: 'r1', Values: [1], StatusCode: 'Complete' }
          ],
          NextToken: 'more'
        },
        {
          MetricDataResults: [
            { Id: 'r0', Values: [20], StatusCode: 'Complete' },
            { Id: 'r2', Values: [7], StatusCode: 'PartialData' },
            { Id: 'r3', Values: [], StatusCode: 'InternalError' }
          ]
        }
      ]
    ],
    [
      DescribeAlarmsCommand,
      [
        { MetricAlarms: [existingFor(DROPS)], NextToken: 'more' },
        { MetricAlarms: [existingFor(WAVES)] }
      ]
    ],
    [DeleteAlarmsCommand, [{}, {}, {}]]
  ]);
  t.mock.method(client, 'send', async (command: object) => {
    sent.push(command);
    const page = pages.get(command.constructor)?.shift();
    assert.ok(page, `unexpected ${command.constructor.name}`);
    return page;
  });
  const api = cloudWatchLatencyApi(client);
  assert.deepEqual(
    await api.listRoutes('prod'),
    [WAVES, DROPS].sort((left, right) => (left < right ? -1 : 1))
  );
  const list = sent[0] as ListMetricsCommand;
  assert.equal(list.input.RecentlyActive, 'PT3H');
  assert.deepEqual(list.input.Dimensions, [
    { Name: 'Environment', Value: 'prod' }
  ]);
  const counts = await api.requestCounts({
    environment: 'prod',
    routes: ['GET /a', 'GET /b', 'GET /c', 'GET /d'],
    start: new Date(NOW - 3600_000),
    end: new Date(NOW),
    periodSeconds: 3600
  });
  assert.deepEqual(
    [...counts],
    [
      ['GET /a', [10, 20]],
      ['GET /b', [1]]
    ]
  );
  assert.equal((await api.listAlarms(latencyAlarmPrefix('prod'))).length, 2);
  await api.deleteAlarms(
    Array.from({ length: 201 }, (_, index) => `a${index}`)
  );
  const deletes = sent.filter(
    (command): command is DeleteAlarmsCommand =>
      command instanceof DeleteAlarmsCommand
  );
  assert.deepEqual(
    deletes.map((command) => command.input.AlarmNames?.length),
    [100, 100, 1]
  );
});
