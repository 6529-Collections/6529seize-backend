import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudWatchAlarmMetadata } from './alarm-metadata.js';
import { normalLaneAlert, parseAlert, renderAlert } from './contract.js';
import { fixture } from './contract.test.js';

const detail = {
  alarmName: 'seize-monitoring-prod-waveScoreRefreshLoop-Throttles',
  configuration: {
    description: 'PRIVATE_DESCRIPTION',
    metrics: [
      {
        metricStat: {
          metric: {
            namespace: 'AWS/Lambda',
            name: 'Throttles',
            dimensions: {
              FunctionName: 'waveScoreRefreshLoop',
              private: 'PRIVATE_DIMENSION'
            }
          },
          period: 60,
          stat: 'Sum'
        }
      }
    ]
  },
  state: {
    reason: 'PRIVATE_REASON',
    reasonData: JSON.stringify({ threshold: 1, private: 'PRIVATE_JSON' })
  }
};

test('AWS metric alarm metadata survives queue parsing and renders bounded diagnostic fields', () => {
  const alarm = cloudWatchAlarmMetadata(detail);
  assert.deepEqual(alarm, {
    name: detail.alarmName,
    namespace: 'AWS/Lambda',
    metric: 'Throttles',
    statistic: 'Sum',
    periodSeconds: 60,
    threshold: 1
  });
  for (const code of ['PLATFORM_ALARM', 'PLATFORM_RECOVERY']) {
    const alert = parseAlert({ ...fixture, code, alarm });
    assert.deepEqual(alert.alarm, alarm);
    const rendered = renderAlert(alert) as {
      embeds: { fields: { name: string; value: string }[] }[];
    };
    const fields = rendered.embeds[0]!.fields;
    assert.deepEqual(
      fields.find((field) => field.name === 'Metric'),
      { name: 'Metric', value: 'Throttles' }
    );
    assert.deepEqual(
      fields.find((field) => field.name === 'Datapoint threshold'),
      { name: 'Datapoint threshold', value: '1' }
    );
    assert.ok(fields.length <= 25);
    assert.ok(fields.every((field) => field.value.length <= 1024));
    assert.equal(JSON.stringify(rendered).includes('PRIVATE'), false);
  }
});

test('arbitrary metadata, descriptions, malformed thresholds and unsupported labels never propagate', () => {
  for (const reasonData of [
    'not-json',
    'x'.repeat(8193),
    '{"threshold":"PRIVATE"}',
    '{"threshold":1e400}'
  ]) {
    assert.equal(
      cloudWatchAlarmMetadata({ ...detail, state: { reasonData } })?.threshold,
      undefined
    );
  }
  const alert = parseAlert({
    ...fixture,
    code: 'PLATFORM_ALARM',
    alarm: {
      name: '@everyone',
      namespace: 'x'.repeat(129),
      metric: 'PRIVATE metric',
      statistic: 'https://secret.example/PRIVATE',
      periodSeconds: -1,
      threshold: Infinity,
      evidence: 'PRIVATE'
    }
  });
  assert.equal(alert.alarm, undefined);
  assert.equal(
    parseAlert({ ...fixture, alarm: cloudWatchAlarmMetadata(detail) }).alarm,
    undefined
  );
  assert.equal(
    cloudWatchAlarmMetadata({ ...detail, alarmName: 'x'.repeat(256) })?.name,
    undefined
  );
});

test('metric math and composite alarms retain identity without incorrectly labeling an input metric', () => {
  for (const configuration of [
    {
      metrics: [
        ...detail.configuration.metrics,
        { expression: 'PRIVATE_EXPRESSION' }
      ]
    },
    { alarmRule: 'PRIVATE_RULE' }
  ]) {
    assert.deepEqual(cloudWatchAlarmMetadata({ ...detail, configuration }), {
      name: detail.alarmName,
      threshold: 1
    });
  }
});

const ROUTE = 'POST /api/drops/:drop_id/reaction';
const latencyMetric = (route: string, stat: string) => ({
  returnData: false,
  metricStat: {
    metric: {
      namespace: '6529/Api',
      name: 'Latency',
      dimensions: { Environment: 'prod', Route: route }
    },
    period: 3600,
    stat
  }
});
const latencyDetail = (
  route: string,
  reason: Record<string, unknown> = {
    version: '1.0',
    period: 3600,
    recentDatapoints: [1883.4],
    threshold: 1000
  }
) => ({
  alarmName: `seize-monitoring-prod-api-latency/${route}`,
  configuration: {
    description: 'PRIVATE_DESCRIPTION',
    metrics: [
      latencyMetric(route, 'p95'),
      latencyMetric(route, 'SampleCount'),
      {
        expression: 'IF(requests >= 100, latency)',
        label: 'PRIVATE_LABEL',
        returnData: true
      }
    ]
  },
  state: { reason: 'PRIVATE_REASON', reasonData: JSON.stringify(reason) }
});
const description = (alert: Parameters<typeof renderAlert>[0]) =>
  (
    renderAlert(alert) as {
      embeds: {
        description: string;
        fields: { name: string; value: string }[];
      }[];
    }
  ).embeds[0]!;

test('an API latency alarm names its endpoint, statistic, threshold and evaluated value', () => {
  const alarm = cloudWatchAlarmMetadata(latencyDetail(ROUTE));
  // The alarm name holds the route's ":" and a space, so it is not forwarded;
  // the validated route label is.
  assert.deepEqual(alarm, {
    namespace: '6529/Api',
    metric: 'Latency',
    statistic: 'p95',
    periodSeconds: 3600,
    threshold: 1000,
    endpoint: ROUTE,
    value: 1883.4
  });
  const raised = description(
    parseAlert({
      ...fixture,
      service: 'api',
      severity: 'warning',
      code: 'API_LATENCY_ALARM',
      alarm
    })
  );
  assert.equal(
    raised.description,
    `${ROUTE}: p95 latency over a 1-hour window is 1,883 ms, at or over its 1,000 ms alarm threshold.`
  );
  assert.deepEqual(
    raised.fields.filter(({ name }) =>
      ['Endpoint', 'Datapoint threshold', 'Evaluated datapoint'].includes(name)
    ),
    [
      { name: 'Endpoint', value: ROUTE },
      { name: 'Datapoint threshold', value: '1000' },
      { name: 'Evaluated datapoint', value: '1883.4' }
    ]
  );
  const recovered = description(
    parseAlert({
      ...fixture,
      service: 'api',
      severity: 'recovery',
      code: 'API_LATENCY_RECOVERY',
      alarm: cloudWatchAlarmMetadata(
        latencyDetail(ROUTE, { recentDatapoints: [812.2], threshold: 1000 })
      )
    })
  );
  assert.equal(
    recovered.description,
    `${ROUTE}: p95 latency over a 1-hour window is 812 ms, back under its 1,000 ms alarm threshold.`
  );
  assert.equal(JSON.stringify([raised, recovered]).includes('PRIVATE'), false);
  // A catalog alarm on the same metric reads the same way under its own code.
  assert.equal(
    description(
      parseAlert({
        ...fixture,
        severity: 'critical',
        code: 'PLATFORM_ALARM',
        alarm
      })
    ).description,
    raised.description
  );
});

test('a latency policy alert carries its own severity and names no endpoint it could not read', () => {
  const base = { ...fixture, service: 'api' };
  for (const [code, severity] of [
    ['API_LATENCY_ALARM', 'warning'],
    ['API_LATENCY_RECOVERY', 'recovery']
  ] as const) {
    assert.equal(parseAlert({ ...base, code, severity }).severity, severity);
    for (const other of ['error', 'critical', 'warning', 'recovery'])
      if (other !== severity)
        assert.throws(
          () => parseAlert({ ...base, code, severity: other }),
          /INVALID_ALERT/,
          `${code} as ${other}`
        );
  }
  assert.equal(
    description(
      parseAlert({ ...base, code: 'API_LATENCY_ALARM', severity: 'warning' })
    ).description,
    'An API endpoint is at or over its latency threshold.'
  );
  assert.equal(
    description(
      parseAlert({
        ...base,
        code: 'API_LATENCY_RECOVERY',
        severity: 'recovery'
      })
    ).description,
    'An API endpoint is back under its latency threshold.'
  );
});

test('application errors and latency policy alerts take the normal lane, every other alert the protected one', () => {
  const lane = (code: string, severity: string) =>
    normalLaneAlert(parseAlert({ ...fixture, code, severity }));
  assert.equal(lane('API_LATENCY_ALARM', 'warning'), true);
  assert.equal(lane('API_LATENCY_RECOVERY', 'recovery'), true);
  assert.equal(lane('SENTRY_ERROR', 'error'), true);
  for (const [code, severity] of [
    ['PLATFORM_ALARM', 'critical'],
    ['PLATFORM_ALARM', 'warning'],
    ['PLATFORM_RECOVERY', 'recovery'],
    ['UPTIME_FAILURE', 'critical'],
    ['UPTIME_RECOVERY', 'recovery']
  ] as const)
    assert.equal(lane(code, severity), false, `${code} ${severity}`);
});

test('a catalog alarm that watches the percentile directly keeps its name and gains the endpoint', () => {
  const alarm = cloudWatchAlarmMetadata({
    ...latencyDetail('GET /api/drops'),
    alarmName: 'seize-monitoring-prod-api-drops-get-p99',
    configuration: {
      metrics: [{ ...latencyMetric('GET /api/drops', 'p99'), returnData: true }]
    }
  });
  assert.equal(alarm?.name, 'seize-monitoring-prod-api-drops-get-p99');
  assert.equal(alarm?.endpoint, 'GET /api/drops');
  assert.equal(alarm?.statistic, 'p99');
  assert.equal(alarm?.value, 1883.4);
});

test('the sentence still reads when AWS supplies no value, threshold or period', () => {
  const alert = parseAlert({
    ...fixture,
    code: 'PLATFORM_ALARM',
    alarm: { namespace: '6529/Api', metric: 'Latency', endpoint: ROUTE }
  });
  assert.equal(
    description(alert).description,
    `${ROUTE}: latency is at or over its alarm threshold.`
  );
  const minutes = parseAlert({
    ...fixture,
    code: 'PLATFORM_ALARM',
    alarm: {
      namespace: '6529/Api',
      metric: 'Latency',
      statistic: 'p99',
      periodSeconds: 300,
      endpoint: ROUTE,
      threshold: 2500.6
    }
  });
  assert.equal(
    description(minutes).description,
    `${ROUTE}: p99 latency over a 5-minute window is at or over its 2,501 ms alarm threshold.`
  );
});

test('only a registered route template or fallback label is forwarded as an endpoint', () => {
  for (const route of [
    'GET /api/nextgen/:collection_id/allowlist_merkle/:merkle_root?',
    'DELETE /api/drops/:drop_id',
    'OPTIONS (preflight)',
    '(rate limited)',
    '(unmatched)'
  ])
    assert.equal(
      cloudWatchAlarmMetadata(latencyDetail(route))?.endpoint,
      route
    );
  for (const route of [
    'GET https://secret.example/PRIVATE',
    'GET //secret.example/PRIVATE',
    'GET /api/drops?wallet=PRIVATE',
    'GET /api/profiles/PRIVATE name',
    'TRACE /api/drops',
    '@everyone',
    `GET /${'x'.repeat(201)}`,
    7
  ]) {
    const alarm = cloudWatchAlarmMetadata(
      latencyDetail(route as unknown as string)
    );
    assert.equal(alarm?.endpoint, undefined, String(route));
    assert.equal(JSON.stringify(alarm).includes('PRIVATE'), false);
  }
});

test('alarms that mix routes or metrics, or only count requests, are not labeled as an endpoint', () => {
  const base = latencyDetail(ROUTE);
  const [percentile, count, expression] = base.configuration.metrics;
  for (const metrics of [
    [percentile, latencyMetric('GET /api/drops', 'SampleCount'), expression],
    [percentile, ...detail.configuration.metrics, expression],
    [count, expression],
    [expression]
  ]) {
    const alarm = cloudWatchAlarmMetadata({
      ...base,
      configuration: { metrics }
    });
    assert.deepEqual(alarm, { threshold: 1000 });
  }
});

test('several evaluated datapoints or a malformed one give no value', () => {
  for (const recentDatapoints of [
    [1200, 1500],
    [],
    ['PRIVATE'],
    [null],
    'PRIVATE'
  ]) {
    const alarm = cloudWatchAlarmMetadata(
      latencyDetail(ROUTE, { recentDatapoints, threshold: 1000 })
    );
    assert.equal(alarm?.value, undefined);
    assert.equal(alarm?.endpoint, ROUTE);
    assert.equal(JSON.stringify(alarm).includes('PRIVATE'), false);
  }
  // A datapoint of any other alarm is never forwarded.
  assert.equal(
    cloudWatchAlarmMetadata({
      ...detail,
      state: {
        reasonData: JSON.stringify({ threshold: 1, recentDatapoints: [5] })
      }
    })?.value,
    undefined
  );
});
