import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import {
  collect,
  logAlerts,
  logEnvelopes,
  probe,
  probeUrl,
  syncApiLatencyAlarms
} from './handlers.js';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { S3Client } from '@aws-sdk/client-s3';
import { EVENT_TYPE, normalLaneAlert, parseAlert } from './contract.js';
import { ddb, sqs } from './aws.js';
import type { EventBridgeEvent } from 'aws-lambda';
const group = '/aws/lambda/seizeAPI';
const event = {
  _type: EVENT_TYPE,
  eventId: 'fake',
  occurredAt: '2026-09-12T00:00:00Z',
  environment: 'staging',
  service: 'fake-service',
  severity: 'critical',
  code: 'APPLICATION_ERROR',
  fingerprint: '123'
};
function encode(messages: string[], owner = '123456789012') {
  return gzipSync(
    JSON.stringify({
      messageType: 'DATA_MESSAGE',
      owner,
      logGroup: group,
      logStream: '2026/09/12/[$LATEST]test',
      logEvents: messages.map((message, i) => ({
        id: String(i),
        message,
        timestamp: 1789171200000
      }))
    })
  ).toString('base64');
}
test('raw stdout and Lambda JSON log envelopes normalize using authenticated AWS metadata', () => {
  const direct = JSON.stringify(event) + '\n';
  const jsonWrapped = JSON.stringify({
    timestamp: '2026-09-12T00:00:00Z',
    level: 'INFO',
    message: direct
  });
  const alerts = logAlerts(
    encode([
      direct,
      jsonWrapped,
      '2026-09-12T00:00:00Z\trequest\tERROR\tprivate exception'
    ]),
    '123456789012',
    [group],
    'prod'
  );
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0]?.service, 'seizeAPI');
  assert.equal(alerts[0]?.severity, 'error');
  assert.equal(alerts[0]?.environment, 'prod');
  assert.notEqual(alerts[0]?.eventId, alerts[1]?.eventId);
  assert.deepEqual(
    logAlerts(encode([direct]), '123456789012', [group], 'prod'),
    alerts.slice(0, 1)
  );
  assert.throws(
    () =>
      logAlerts(
        encode([direct], '999999999999'),
        '123456789012',
        [group],
        'prod'
      ),
    /UNAPPROVED_LOG_SOURCE/
  );
});
test('canonical log envelopes take precedence over unknown message fields and redact both Lambda wrapper forms', () => {
  const sentinel = 'PRIVATE_UNKNOWN_MESSAGE_AND_EVIDENCE';
  const direct = { ...event, message: sentinel, evidence: { text: sentinel } };
  const messages = [
    direct,
    { ...direct, message: { text: sentinel } },
    {
      timestamp: event.occurredAt,
      level: 'ERROR',
      message: JSON.stringify(direct)
    },
    { timestamp: event.occurredAt, level: 'ERROR', message: direct }
  ];
  const alerts = logAlerts(
    encode([
      ...messages.map((value) => JSON.stringify(value)),
      JSON.stringify({ message: sentinel })
    ]),
    '123456789012',
    [group],
    'prod'
  );
  assert.equal(alerts.length, messages.length);
  assert.equal(
    new Set(alerts.map((alert) => alert.eventId)).size,
    messages.length
  );
  for (const alert of alerts) {
    assert.equal(alert._type, EVENT_TYPE);
    assert.equal(alert.service, 'seizeAPI');
    assert.equal(alert.environment, 'prod');
    assert.equal(alert.severity, 'error');
    assert.equal(Object.hasOwn(alert, 'message'), false);
    assert.equal(Object.hasOwn(alert, 'evidence'), false);
    assert.equal(JSON.stringify(alert).includes(sentinel), false);
  }
});
test('API request records never become alerts, even when their path names an error envelope', () => {
  // The error subscription filter matches any line containing the envelope
  // type, so a request record whose path contains it reaches the relay.
  const request = {
    _aws: {
      Timestamp: 1789171200000,
      CloudWatchMetrics: [
        {
          Namespace: '6529/Api',
          Dimensions: [['Environment', 'Route']],
          Metrics: [
            { Name: 'Latency', Unit: 'Milliseconds', StorageResolution: 1 }
          ]
        }
      ]
    },
    _type: '6529.api.request.v1',
    Environment: 'prod',
    Route: '(unmatched)',
    Latency: 87,
    Method: 'GET',
    Path: `/api/6529.ops.error.v1?envelope=${JSON.stringify(event)}`,
    Status: 404,
    StatusClass: '4xx',
    Authenticated: 'false',
    Level: 'info',
    SqlOps: 0,
    SqlAcquireMs: 0,
    SqlAcquireMaxMs: 0,
    SqlMs: 0,
    RequestId: 'request-1'
  };
  const line = JSON.stringify(request);
  const encoded = encode([
    line,
    `${line}\n`,
    JSON.stringify({
      timestamp: event.occurredAt,
      level: 'INFO',
      message: line
    }),
    JSON.stringify({
      timestamp: event.occurredAt,
      level: 'INFO',
      message: request
    }),
    `2026-09-12T00:00:00Z\trequest-1\tINFO\t${line}`
  ]);
  assert.ok(line.includes('6529.ops.error.v1'));
  assert.deepEqual(logEnvelopes(encoded, '123456789012', [group], 'prod'), []);
  assert.deepEqual(logAlerts(encoded, '123456789012', [group], 'prod'), []);
});

test('API request records never become alerts, even when a caller field holds an error envelope', () => {
  // User-Agent, Origin and Referer are whatever the client sent. A record
  // with the envelope type in one of them reaches the relay like a Path does.
  const envelope = JSON.stringify(event);
  const base = {
    _aws: {
      Timestamp: 1789171200000,
      CloudWatchMetrics: [
        {
          Namespace: '6529/Api',
          Dimensions: [['Environment', 'Route']],
          Metrics: [
            { Name: 'Latency', Unit: 'Milliseconds', StorageResolution: 1 }
          ]
        }
      ]
    },
    _type: '6529.api.request.v1',
    Environment: 'prod',
    Route: 'GET /api/things',
    Latency: 12,
    Method: 'GET',
    Path: '/api/things',
    Status: 200,
    StatusClass: '2xx',
    Authenticated: 'false',
    Level: 'info',
    SqlOps: 0,
    SqlAcquireMs: 0,
    SqlAcquireMaxMs: 0,
    SqlMs: 0,
    RequestId: 'request-2',
    Ip: '192.0.2.10',
    Country: 'EE'
  };
  const callerValues: ReadonlyArray<readonly [string, string]> = [
    ['UserAgent', envelope],
    ['UserAgent', `ExampleAgent/1.0 6529.ops.error.v1 ${envelope}`],
    ['Origin', envelope],
    ['Referer', `https://6529.io/6529.ops.error.v1/${encodeURIComponent(envelope)}`]
  ];
  for (const [field, value] of callerValues) {
    const request = { ...base, [field]: value };
    const line = JSON.stringify(request);
    const encoded = encode([
      line,
      `${line}\n`,
      JSON.stringify({
        timestamp: event.occurredAt,
        level: 'INFO',
        message: line
      }),
      JSON.stringify({
        timestamp: event.occurredAt,
        level: 'INFO',
        message: request
      }),
      `2026-09-12T00:00:00Z\trequest-2\tINFO\t${line}`
    ]);
    assert.ok(line.includes('6529.ops.error.v1'), field);
    assert.deepEqual(
      logEnvelopes(encoded, '123456789012', [group], 'prod'),
      [],
      field
    );
    assert.deepEqual(
      logAlerts(encoded, '123456789012', [group], 'prod'),
      [],
      field
    );
  }
});

test('operator check-in URLs reject non-HTTPS, IPs, local hosts and credentials without echoing secrets', () => {
  for (const input of [
    'http://example.com',
    'https://127.0.0.1',
    'https://test.local',
    'https://name:secret@example.com',
    'secret'
  ]) {
    assert.throws(() => probeUrl(input), /INVALID_PROBE_TARGET/);
  }
  assert.equal(probeUrl('https://example.com/health').pathname, '/health');
});

test('authenticated source routing protects the critical lane and suppresses initial OK alarm spam', async () => {
  const original = process.env;
  process.env = {
    ...original,
    ENVIRONMENT: 'prod',
    SOURCE_ACCOUNTS: '123456789012',
    SOURCE_REGION: 'us-east-1',
    ALLOWED_SERVICES: 'seizeAPI',
    RECEIPTS_TABLE: 'test',
    NORMAL_QUEUE_URL: 'normal',
    CRITICAL_QUEUE_URL: 'critical'
  };
  const queued: unknown[] = [];
  const dbMock = mock.method(ddb, 'send', async () => ({}));
  const queueMock = mock.method(
    sqs,
    'send',
    async (command: { input: unknown }) => {
      queued.push(command.input);
      return {};
    }
  );
  const base: EventBridgeEvent<string, unknown> = {
    id: 'event123',
    version: '0',
    account: '123456789012',
    region: 'us-east-1',
    time: '2026-09-12T00:00:00Z',
    resources: [],
    source: '6529.ops',
    'detail-type': EVENT_TYPE,
    detail: {
      ...event,
      environment: 'prod',
      service: 'seizeAPI',
      message: 'private input'
    }
  };
  try {
    await collect(base);
    assert.equal((queued[0] as { QueueUrl: string }).QueueUrl, 'normal');
    assert.match(
      (queued[0] as { MessageBody: string }).MessageBody,
      /"severity":"error"/
    );
    assert.equal(JSON.stringify(queued).includes('private input'), false);
    await assert.rejects(
      () => collect({ ...base, account: '999999999999' }),
      /UNAPPROVED_SOURCE/
    );
    const alarm = {
      ...base,
      source: 'aws.cloudwatch',
      'detail-type': 'CloudWatch Alarm State Change',
      detail: {
        alarmName: 'test',
        state: { value: 'OK' },
        previousState: { value: 'INSUFFICIENT_DATA' }
      }
    };
    await collect(alarm);
    assert.equal(queued.length, 1);
    await collect({
      ...alarm,
      detail: {
        ...alarm.detail,
        state: { value: 'ALARM', reasonData: '{"threshold":1}' },
        configuration: {
          metrics: [
            {
              metricStat: {
                metric: {
                  name: 'Errors',
                  namespace: 'AWS/Lambda',
                  dimensions: { FunctionName: 'waveScoreRefreshLoop' }
                },
                period: 60,
                stat: 'Sum'
              }
            }
          ]
        }
      }
    });
    assert.equal((queued[1] as { QueueUrl: string }).QueueUrl, 'critical');
    const accepted = JSON.parse(
      (queued[1] as { MessageBody: string }).MessageBody
    ).alert;
    assert.equal(accepted.service, 'waveScoreRefreshLoop');
    assert.equal(accepted.alarm.metric, 'Errors');
    assert.equal(accepted.alarm.threshold, 1);
    await assert.rejects(
      () => collect({ ...alarm, region: 'eu-west-1' }),
      /UNAPPROVED_SOURCE_REGION/
    );
  } finally {
    process.env = original;
    dbMock.mock.restore();
    queueMock.mock.restore();
  }
});

test('the latency alarm job refuses to run where the policy does not keep alarms', async () => {
  const original = process.env;
  try {
    // Staging is not in api-latency-policy.json. The refusal comes before
    // any CloudWatch call.
    process.env = { ...original, ENVIRONMENT: 'staging' };
    await assert.rejects(
      () => syncApiLatencyAlarms({ dryRun: true }),
      /LATENCY_POLICY_NOT_ENABLED/
    );
  } finally {
    process.env = original;
  }
});

test('the latency alarm job fails its run when CloudWatch refuses an alarm, after recording what it did', async (t) => {
  const original = process.env;
  process.env = { ...original, ENVIRONMENT: 'prod' };
  t.after(() => {
    process.env = original;
  });
  const sent: string[] = [];
  t.mock.method(
    CloudWatchClient.prototype,
    'send',
    async (command: { constructor: { name: string } }) => {
      sent.push(command.constructor.name);
      switch (command.constructor.name) {
        case 'ListMetricsCommand':
          return {
            Metrics: [{ Dimensions: [{ Name: 'Route', Value: 'GET /api/a' }] }]
          };
        case 'GetMetricDataCommand':
          return {
            MetricDataResults: [
              { Id: 'r0', Values: [500], StatusCode: 'Complete' }
            ]
          };
        case 'DescribeAlarmsCommand':
          return { MetricAlarms: [] };
        default:
          throw Object.assign(new Error('PRIVATE account 123456789012'), {
            name: 'AccessDenied'
          });
      }
    }
  );
  const logged: string[] = [];
  t.mock.method(console, 'log', (line: string) => {
    logged.push(line);
  });
  await assert.rejects(
    () => syncApiLatencyAlarms({}),
    /^Error: LATENCY_ALARM_WRITE_FAILED$/
  );
  assert.equal(sent.at(-1), 'PutMetricAlarmCommand');
  const summary = JSON.parse(logged.at(-1) ?? '{}');
  assert.equal(summary._type, '6529.ops.api-latency-sync.v1');
  assert.equal(summary.busy, 1);
  assert.equal(summary.created, 0);
  assert.deepEqual(summary.failed, { AccessDenied: 1 });
  assert.equal(logged.join('').includes('PRIVATE'), false);
});

test('the normal lane takes the latency policy alarms as API warnings within its budget; every other alarm keeps the protected lane', async (t) => {
  const original = process.env;
  const environment = {
    ...original,
    ENVIRONMENT: 'prod',
    SOURCE_ACCOUNTS: '123456789012',
    SOURCE_REGION: 'us-east-1',
    RECEIPTS_TABLE: 'test',
    NORMAL_QUEUE_URL: 'normal',
    CRITICAL_QUEUE_URL: 'critical',
    ARCHIVE_BUCKET: 'archive'
  };
  t.after(() => {
    process.env = original;
  });
  const queued: { QueueUrl: string; MessageBody: string }[] = [];
  const admissions: { key: string; limit: number }[] = [];
  let overBudget = false;
  t.mock.method(
    ddb,
    'send',
    async (command: {
      input: {
        Key?: { pk?: string };
        ExpressionAttributeValues?: Record<string, unknown>;
      };
    }) => {
      admissions.push({
        key: String(command.input.Key?.pk),
        limit: Number(command.input.ExpressionAttributeValues?.[':limit'])
      });
      if (overBudget)
        throw Object.assign(new Error('over budget'), {
          name: 'ConditionalCheckFailedException'
        });
      return {};
    }
  );
  t.mock.method(
    sqs,
    'send',
    async (command: { input: { QueueUrl: string; MessageBody: string } }) => {
      queued.push(command.input);
      return {};
    }
  );
  const archived: { Key?: string; Body?: unknown }[] = [];
  t.mock.method(
    S3Client.prototype,
    'send',
    async (command: { input: { Key?: string; Body?: unknown } }) => {
      archived.push(command.input);
      return {};
    }
  );
  const metrics: string[] = [];
  t.mock.method(console, 'log', (line: string) => {
    metrics.push(line);
  });
  const route = 'POST /api/drops/:drop_id/reaction';
  const latency = (label: string, stat: string) => ({
    metricStat: {
      metric: {
        namespace: '6529/Api',
        name: 'Latency',
        dimensions: { Environment: 'prod', Route: label }
      },
      period: 3600,
      stat
    }
  });
  let events = 0;
  const alarm = (
    alarmName: string,
    state: string,
    previous: string,
    value: number,
    label = route
  ): EventBridgeEvent<string, unknown> => ({
    id: `event-${++events}`,
    version: '0',
    account: '123456789012',
    region: 'us-east-1',
    time: '2026-12-18T10:00:00Z',
    resources: [],
    source: 'aws.cloudwatch',
    'detail-type': 'CloudWatch Alarm State Change',
    detail: {
      alarmName,
      state: {
        value: state,
        reasonData: JSON.stringify({
          recentDatapoints: [value],
          threshold: 1000
        })
      },
      previousState: { value: previous },
      configuration: {
        metrics: [
          latency(label, 'p95'),
          latency(label, 'SampleCount'),
          { expression: 'IF(requests >= 100, latency)', returnData: true }
        ]
      }
    }
  });
  const policyAlarm = `seize-monitoring-prod-api-latency/${route}`;
  const accepted = (index: number) =>
    JSON.parse(queued[index]!.MessageBody).alert;

  process.env = { ...environment, LANE: 'normal' };
  await collect(alarm(policyAlarm, 'ALARM', 'INSUFFICIENT_DATA', 1883));
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.QueueUrl, 'normal');
  assert.equal(accepted(0).service, 'api');
  assert.equal(accepted(0).severity, 'warning');
  assert.equal(accepted(0).code, 'API_LATENCY_ALARM');
  assert.deepEqual(accepted(0).alarm, {
    namespace: '6529/Api',
    metric: 'Latency',
    statistic: 'p95',
    periodSeconds: 3600,
    threshold: 1000,
    endpoint: route,
    value: 1883
  });
  // Its own budget, apart from the application errors of the same service.
  assert.match(admissions[0]!.key, /^latency-quota:prod:api:\d+$/);
  assert.equal(admissions[0]!.limit, 10);
  await collect(alarm(policyAlarm, 'OK', 'ALARM', 640));
  assert.equal(queued[1]?.QueueUrl, 'normal');
  assert.equal(accepted(1).severity, 'recovery');
  assert.equal(accepted(1).code, 'API_LATENCY_RECOVERY');
  // What the queue holds is what the normal dispatcher accepts.
  for (const index of [0, 1])
    assert.equal(normalLaneAlert(parseAlert(accepted(index))), true);
  // A new alarm's first OK and a state without data post nothing.
  await collect(alarm(policyAlarm, 'OK', 'INSUFFICIENT_DATA', 640));
  await collect(alarm(policyAlarm, 'INSUFFICIENT_DATA', 'ALARM', 0));
  assert.equal(queued.length, 2);

  // The lane follows the name, as the rule does: an alarm under the prefix
  // whose endpoint cannot be read still posts here, without naming one.
  await collect(
    alarm(
      'seize-monitoring-prod-api-latency/GET /api/(odd)',
      'ALARM',
      'OK',
      2100,
      'GET /api/(odd)'
    )
  );
  assert.equal(queued[2]?.QueueUrl, 'normal');
  assert.equal(accepted(2).code, 'API_LATENCY_ALARM');
  assert.equal(accepted(2).alarm?.endpoint, undefined);
  assert.equal(queued[2]!.MessageBody.includes('(odd)'), false);

  // Many routes slowing down together: past the minute's budget an alert is
  // archived and counted, never queued.
  process.env = {
    ...environment,
    LANE: 'normal',
    LATENCY_ALERTS_PER_MINUTE: '3'
  };
  overBudget = true;
  await collect(alarm(policyAlarm, 'ALARM', 'OK', 2500));
  assert.equal(admissions.at(-1)!.limit, 3);
  assert.equal(queued.length, 3);
  assert.equal(archived.length, 1);
  assert.match(String(archived[0]!.Body), /SOURCE_ADMISSION_BUDGET/);
  assert.equal(
    metrics.filter((line) => line.includes('"AdmissionOverflow":1')).length,
    1
  );
  overBudget = false;

  // No other alarm belongs on the normal lane, whose collector cannot write
  // to the protected queue: refuse it, so it is retried and dead-lettered
  // where it is seen, instead of failing on a denied send.
  process.env = { ...environment, LANE: 'normal' };
  for (const name of [
    'seize-monitoring-prod-api-reaction-p95',
    `seize-monitoring-staging-api-latency/${route}`,
    'seize-monitoring-prod-seizeAPI-Errors'
  ])
    await assert.rejects(
      () => collect(alarm(name, 'ALARM', 'OK', 1500)),
      /UNAPPROVED_ALARM_LANE/
    );
  assert.equal(queued.length, 3);

  // Protected lane: unchanged. A catalog alarm on the same metric is
  // critical and gains the endpoint; a policy alarm that reached this lane
  // is handled as any alarm and can only go to the protected queue.
  process.env = { ...environment, LANE: 'critical' };
  await collect(
    alarm('seize-monitoring-prod-api-reaction-p95', 'ALARM', 'OK', 1500)
  );
  assert.equal(queued[3]?.QueueUrl, 'critical');
  assert.equal(accepted(3).service, 'platform');
  assert.equal(accepted(3).severity, 'critical');
  assert.equal(accepted(3).code, 'PLATFORM_ALARM');
  assert.equal(accepted(3).alarm.endpoint, route);
  await collect(alarm(policyAlarm, 'ALARM', 'OK', 1500));
  assert.equal(queued[4]?.QueueUrl, 'critical');
  assert.equal(accepted(4).code, 'PLATFORM_ALARM');
  assert.equal(accepted(4).severity, 'critical');
  for (const index of [3, 4])
    assert.equal(normalLaneAlert(parseAlert(accepted(index))), false);
  // A collector without a lane (an older stack) is the protected one.
  process.env = environment;
  await collect(alarm(policyAlarm, 'OK', 'ALARM', 600));
  assert.equal(queued[5]?.QueueUrl, 'critical');
  assert.equal(accepted(5).code, 'PLATFORM_RECOVERY');
});

test('queue heartbeat metrics survive malformed probe config and endpoint-state storage failures', async () => {
  const original = process.env;
  const metrics: unknown[] = [];
  const metricMock = mock.method(
    CloudWatchClient.prototype,
    'send',
    async (command: { input: unknown }) => {
      metrics.push(command.input);
      return {};
    }
  );
  const dbMock = mock.method(
    ddb,
    'send',
    async (command: { input: { Key?: { pk?: string } } }) => {
      if (command.input.Key?.pk?.startsWith('probe:'))
        throw new Error('PROBE_STORAGE_FAILED');
      return { Item: { seenAt: Math.floor(Date.now() / 1000) } };
    }
  );
  const queueMock = mock.method(sqs, 'send', async () => ({}));
  const fetchMock = mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 200 })
  );
  process.env = {
    ...original,
    ENVIRONMENT: 'prod',
    RECEIPTS_TABLE: 'test',
    NORMAL_QUEUE_URL: 'normal',
    CRITICAL_QUEUE_URL: 'critical'
  };
  try {
    process.env.PROBE_TARGETS = 'invalid-json';
    await assert.rejects(probe, /INVALID_PROBE_TARGETS/);
    assert.equal(metrics.length, 1);
    process.env.PROBE_TARGETS = JSON.stringify([
      {
        name: 'api',
        url: 'https://api.example.com/health',
        expectedStatus: 200
      }
    ]);
    await assert.rejects(probe, /PROBE_STORAGE_FAILED/);
    assert.equal(metrics.length, 3);
    assert.equal(JSON.stringify(metrics).includes('HeartbeatAge'), true);
    const observation = metrics[2] as {
      MetricData: { MetricName: string; Value: number; Dimensions: unknown }[];
    };
    assert.deepEqual(
      observation.MetricData.map((item) => item.MetricName),
      ['ProbeSuccess', 'ProbeFailure', 'ProbeDurationMilliseconds']
    );
    assert.equal(observation.MetricData[0]?.Value, 1);
    assert.equal(observation.MetricData[1]?.Value, 0);
    assert.deepEqual(observation.MetricData[0]?.Dimensions, [
      { Name: 'Environment', Value: 'prod' },
      { Name: 'Target', Value: 'api' }
    ]);
    assert.equal(
      JSON.stringify(observation).includes('api.example.com'),
      false
    );
  } finally {
    process.env = original;
    metricMock.mock.restore();
    dbMock.mock.restore();
    queueMock.mock.restore();
    fetchMock.mock.restore();
  }
});

test('failed probe-metric publication preserves the critical uptime alert and suppresses private diagnostics', async () => {
  const original = process.env;
  process.env = {
    ...original,
    ENVIRONMENT: 'staging',
    RECEIPTS_TABLE: 'test',
    NORMAL_QUEUE_URL: 'normal',
    CRITICAL_QUEUE_URL: 'critical',
    PROBE_TARGETS: JSON.stringify([
      { name: 'api', url: 'https://api.example.com/health' }
    ])
  };
  const queued: { QueueUrl?: string; MessageBody?: string }[] = [];
  const logged: unknown[] = [];
  const metricMock = mock.method(
    CloudWatchClient.prototype,
    'send',
    async (command: { input: { MetricData?: { MetricName?: string }[] } }) => {
      if (command.input.MetricData?.[0]?.MetricName === 'ProbeSuccess')
        throw new Error('private AWS diagnostic');
      return {};
    }
  );
  const dbMock = mock.method(
    ddb,
    'send',
    async (command: {
      input: { Key?: { pk?: string }; Item?: { pk?: string } };
    }) => {
      if (command.input.Key?.pk?.startsWith('probe:'))
        return { Item: { failures: 1, down: false } };
      if (command.input.Item?.pk?.startsWith('probe:'))
        throw new Error('PROBE_STATE_WRITE_REACHED');
      return { Item: { seenAt: Math.floor(Date.now() / 1000) } };
    }
  );
  const queueMock = mock.method(
    sqs,
    'send',
    async (command: { input: { QueueUrl?: string; MessageBody?: string } }) => {
      queued.push(command.input);
      return {};
    }
  );
  const logMock = mock.method(console, 'log', (entry: unknown) => {
    logged.push(entry);
  });
  const fetchMock = mock.method(
    globalThis,
    'fetch',
    async () => new Response('private response', { status: 503 })
  );
  try {
    await assert.rejects(probe, /PROBE_STATE_WRITE_REACHED/);
    assert.ok(
      queued.some(
        (message) =>
          message.QueueUrl === 'critical' &&
          message.MessageBody?.includes('UPTIME_FAILURE')
      )
    );
    assert.ok(
      JSON.stringify(logged).includes('ProbeMetricPublicationFailures')
    );
    assert.equal(JSON.stringify([queued, logged]).includes('private'), false);
  } finally {
    process.env = original;
    for (const mocked of [metricMock, dbMock, queueMock, logMock, fetchMock])
      mocked.mock.restore();
  }
});

test('ten target observations flush once after alert/state work, including a final state failure', async () => {
  const original = process.env;
  process.env = {
    ...original,
    ENVIRONMENT: 'prod',
    RECEIPTS_TABLE: 'test',
    NORMAL_QUEUE_URL: 'normal',
    CRITICAL_QUEUE_URL: 'critical',
    PROBE_TARGETS: JSON.stringify(
      Array.from({ length: 10 }, (_, index) => ({
        name: `api${index}`,
        url: 'https://api.example.com/health'
      }))
    )
  };
  let states = 0;
  let alerts = 0;
  let publications = 0;
  const metricMock = mock.method(
    CloudWatchClient.prototype,
    'send',
    async function (
      this: CloudWatchClient,
      command: {
        input: { MetricData?: { MetricName?: string; Timestamp?: Date }[] };
      },
      options?: { abortSignal?: AbortSignal }
    ) {
      if (command.input.MetricData?.[0]?.MetricName === 'ProbeSuccess') {
        publications++;
        assert.equal(states, 10);
        assert.equal(alerts, 10);
        assert.equal(command.input.MetricData.length, 30);
        assert.ok(
          command.input.MetricData.every(
            (item) => item.Timestamp instanceof Date
          )
        );
        assert.ok(options?.abortSignal);
        assert.equal(await this.config.maxAttempts(), 1);
      }
      return {};
    }
  );
  const dbMock = mock.method(
    ddb,
    'send',
    async (command: {
      input: { Key?: { pk?: string }; Item?: { pk?: string } };
    }) => {
      if (command.input.Key?.pk?.startsWith('probe:'))
        return { Item: { failures: 1, down: false } };
      if (command.input.Item?.pk?.startsWith('probe:') && ++states === 10)
        throw new Error('LAST_STATE_FAILURE');
      return { Item: { seenAt: Math.floor(Date.now() / 1000) } };
    }
  );
  const queueMock = mock.method(
    sqs,
    'send',
    async (command: { input: { MessageBody?: string } }) => {
      if (command.input.MessageBody?.includes('UPTIME_FAILURE')) alerts++;
      return {};
    }
  );
  const fetchMock = mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 503 })
  );
  try {
    await assert.rejects(probe, /LAST_STATE_FAILURE/);
    assert.equal(publications, 1);
  } finally {
    process.env = original;
    for (const mocked of [metricMock, dbMock, queueMock, fetchMock])
      mocked.mock.restore();
  }
});
