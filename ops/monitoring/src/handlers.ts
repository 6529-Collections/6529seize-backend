import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import {
  EventBridgeClient,
  PutEventsCommand
} from '@aws-sdk/client-eventbridge';
import {
  CloudWatchClient,
  PutMetricDataCommand,
  type MetricDatum
} from '@aws-sdk/client-cloudwatch';
import { ChangeMessageVisibilityCommand } from '@aws-sdk/client-sqs';
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
  CloudWatchLogsEvent,
  Context,
  EventBridgeEvent,
  SQSEvent,
  SQSBatchResponse,
  SNSEvent
} from 'aws-lambda';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { fallbackNotice } from './fallback.js';
import {
  EVENT_TYPE,
  Alert,
  Environment,
  hash,
  normalLaneAlert,
  parseAlert,
  record,
  token
} from './contract.js';
import {
  admit,
  type AdmissionCategory,
  archive,
  archiveLowCpuControl,
  backup,
  enqueue,
  put,
  read,
  secret,
  setting,
  sqs,
  store,
  webhookDestination,
  normalDeliverySlot
} from './aws.js';
import { parseWork, processWork, Work, workId } from './pipeline.js';
import {
  bindDispatchWork,
  completeDispatch,
  logDispatchFailure,
  traceDispatch,
  webhookAccepted,
  webhookAttempted,
  withDispatchDiagnostics
} from './dispatch-diagnostics.js';
import { deliver, edit, DeliveryError, webhookUrl } from './webhook.js';
import { cloudWatchAlarmMetadata } from './alarm-metadata.js';
import {
  cloudWatchLatencyApi,
  LATENCY_POLICY,
  latencyAlarmPrefix,
  syncLatencyAlarms,
  type SyncSummary
} from './api-latency-alarms.js';
import {
  classifyLowCpuControl,
  LOW_CPU_CONTROLS,
  type LowCpuControlRule
} from './low-cpu-controls.js';
import { sentryAlert, verifySignature } from './sentry.js';
import {
  measureProbe,
  parseProbeTargets,
  probeUrl,
  ProbeTarget
} from './probes.js';
export { probeUrl } from './probes.js';
import {
  LOOP_EVENT_TYPE,
  parseLoopObservation,
  LoopObservation
} from './loop-health.js';
import {
  monitorLoops,
  policiesFor,
  receiveLoopObservation,
  receiveLoopThrottle
} from './loop-monitor.js';

const environment = (): Environment => {
  const value = setting('ENVIRONMENT');
  if (value !== 'prod' && value !== 'staging')
    throw new Error('INVALID_ENVIRONMENT');
  return value;
};
const list = (name: string): string[] =>
  (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const probeMetrics = new CloudWatchClient({ maxAttempts: 1 });
/** The service an API latency alarm is reported under. */
const API_SERVICE = 'api';

async function accept(
  alert: Alert,
  critical: boolean,
  category: AdmissionCategory = 'error'
): Promise<void> {
  if (!critical && !(await admit(alert, category))) {
    await archive({ kind: 'alert', alert }, 'SOURCE_ADMISSION_BUDGET');
    metric('AdmissionOverflow', 1);
    // This event is durably retained; never acknowledge a dropped event as delivered.
    return;
  }
  await enqueue({ kind: 'alert', alert }, critical);
}

function metric(name: string, value: number): void {
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: '6529/OperationalMonitoring',
            Dimensions: [['Environment']],
            Metrics: [{ Name: name, Unit: 'Count' }]
          }
        ]
      },
      Environment: environment(),
      [name]: value
    })
  );
}
export async function ingress(
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyResultV2> {
  if (
    event.rawPath !== '/sentry' ||
    event.requestContext.http.method !== 'POST'
  )
    return { statusCode: 404 };
  const body = Buffer.from(
    event.body ?? '',
    event.isBase64Encoded ? 'base64' : 'utf8'
  );
  if (body.length > 262144) return { statusCode: 413 };
  const headers = Object.fromEntries(
    Object.entries(event.headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  const signature = headers['sentry-hook-signature'] ?? '';
  if (
    !verifySignature(
      body,
      signature,
      await secret(setting('SENTRY_SECRET_ARN'))
    )
  )
    return { statusCode: 401 };
  let alert: Alert | null;
  try {
    alert = sentryAlert(
      JSON.parse(body.toString('utf8')),
      environment(),
      list('SENTRY_PROJECTS')
    );
  } catch {
    return { statusCode: 400 };
  }
  if (alert) await accept(alert, false);
  return { statusCode: 202 }; // Only after durable queue/archive acceptance.
}

export async function health(): Promise<APIGatewayProxyResultV2> {
  try {
    const now = Math.floor(Date.now() / 1000);
    const states = await Promise.all(
      ['normal', 'critical', 'delivery'].map((lane) => read(`health:${lane}`))
    );
    const healthy = states.every(
      (state) => typeof state?.seenAt === 'number' && now - state.seenAt < 180
    );
    return {
      statusCode: healthy ? 200 : 503,
      headers: { 'cache-control': 'no-store' },
      body: JSON.stringify({ status: healthy ? 'ok' : 'degraded' })
    };
  } catch {
    return { statusCode: 503, body: '{"status":"degraded"}' };
  }
}

export async function collect(
  event: EventBridgeEvent<string, unknown>
): Promise<void> {
  if (!list('SOURCE_ACCOUNTS').includes(event.account))
    throw new Error('UNAPPROVED_SOURCE');
  if (event.source === '6529.ops' && event['detail-type'] === LOOP_EVENT_TYPE) {
    const observation = parseLoopObservation(event.detail);
    if (
      !policiesFor(environment()).some(
        (policy) =>
          policy.service === observation.service &&
          policy.operations.includes(observation.operation)
      )
    )
      throw new Error('UNAPPROVED_LOOP_OPERATION');
    if (
      !(await admit(
        {
          environment: environment(),
          service: observation.service
        },
        'loop-health'
      ))
    ) {
      await archive(observation, 'SOURCE_ADMISSION_BUDGET');
      metric('AdmissionOverflow', 1);
      return;
    }
    await receiveLoopObservation(observation, environment());
    return;
  }
  if (event.source === '6529.ops' && event['detail-type'] === EVENT_TYPE) {
    const alert = parseAlert(event.detail);
    if (
      alert.environment !== environment() ||
      !list('ALLOWED_SERVICES').includes(alert.service)
    ) {
      throw new Error('UNAPPROVED_SERVICE');
    }
    // Application credentials can never inject the protected alarm/uptime lane.
    alert.severity = 'error';
    if (!['APPLICATION_ERROR', 'LAMBDA_FAILURE'].includes(alert.code))
      throw new Error('UNAPPROVED_CODE');
    await accept(alert, false);
    return;
  }
  if (
    event.source !== 'aws.cloudwatch' ||
    event['detail-type'] !== 'CloudWatch Alarm State Change'
  ) {
    throw new Error('UNAPPROVED_EVENT_TYPE');
  }
  if (event.region !== setting('SOURCE_REGION'))
    throw new Error('UNAPPROVED_SOURCE_REGION');
  await collectAlarm(event);
}

type AlarmDetails = ReturnType<typeof cloudWatchAlarmMetadata>;

/** The dimensions of an alarm on one metric; none for any other alarm. */
function alarmDimensions(
  detail: Record<string, unknown>
): Record<string, unknown> {
  const { metrics } = record(detail.configuration);
  return Array.isArray(metrics) && metrics.length === 1
    ? record(record(record(record(metrics[0]).metricStat).metric).dimensions)
    : {};
}

/** A throttle alarm of a Lambda that has a processing-health policy. */
function isLoopThrottleAlarm(
  metadata: AlarmDetails,
  dimensions: Record<string, unknown>,
  service: string
): boolean {
  return (
    metadata?.namespace === 'AWS/Lambda' &&
    metadata.metric === 'Throttles' &&
    Object.keys(dimensions).length === 1 &&
    policiesFor(environment()).some((policy) => policy.service === service)
  );
}

/**
 * Normal lane. Its rule delivers the alarms the latency policy keeps, one
 * per API route, and no other alarm. They are warnings about slowness, not
 * failed platform components: each posts on the normal queue, and at most
 * LATENCY_ALERTS_PER_MINUTE of them a minute, so many routes slowing down
 * together can neither reach the protected lane nor outrun the normal one.
 * The rest are archived; CloudWatch still emails every ALARM.
 */
async function collectLatencyAlarm(
  event: EventBridgeEvent<string, unknown>,
  identity: string,
  metadata: AlarmDetails
): Promise<void> {
  // The lane is decided by the name alone, as in the rule: an alarm under
  // the prefix whose endpoint cannot be read still posts here, unnamed.
  if (!identity.startsWith(latencyAlarmPrefix(environment())))
    throw new Error('UNAPPROVED_ALARM_LANE');
  const detail = record(event.detail);
  const state = record(detail.state).value;
  if (state !== 'ALARM' && state !== 'OK') return;
  const recovered = state === 'OK';
  if (recovered && record(detail.previousState).value !== 'ALARM') return;
  await accept(
    {
      _type: EVENT_TYPE,
      eventId: `alarm:${event.id}`,
      occurredAt: event.time,
      environment: environment(),
      service: API_SERVICE,
      severity: recovered ? 'recovery' : 'warning',
      code: recovered ? 'API_LATENCY_RECOVERY' : 'API_LATENCY_ALARM',
      alarm: metadata,
      fingerprint: hash(`${event.account}:${event.region}:${identity}:${state}`)
    },
    false,
    'api-latency'
  );
}

export async function collectAlarm(
  event: EventBridgeEvent<string, unknown>,
  controlRules: readonly LowCpuControlRule[] = LOW_CPU_CONTROLS
): Promise<void> {
  const detail = record(event.detail);
  const state = record(detail.state).value;
  const dimensions = alarmDimensions(detail);
  const service =
    token(dimensions.FunctionName, 100) ??
    token(dimensions.QueueName, 100) ??
    'platform';
  const alarmIdentity =
    typeof detail.alarmName === 'string' ? detail.alarmName : event.id;
  const metadata = cloudWatchAlarmMetadata(detail);
  if (process.env.LANE === 'normal') {
    await collectLatencyAlarm(event, alarmIdentity, metadata);
    return;
  }
  // Protected lane: every other alarm. Its rule excludes the latency
  // policy's alarms, and one that arrived anyway is handled as any alarm.
  if (state !== 'ALARM' && state !== 'OK') return;
  if (isLoopThrottleAlarm(metadata, dimensions, service)) {
    // Missing data preserves the last known contention state. Accept a later OK
    // even when its immediate predecessor was INSUFFICIENT_DATA, not ALARM.
    await receiveLoopThrottle(
      service,
      state === 'ALARM',
      Date.parse(event.time) / 1000,
      `${event.account}:${event.region}:${alarmIdentity}`
    );
    return;
  }
  if (state === 'OK' && record(detail.previousState).value !== 'ALARM') return;
  const alert: Alert = {
    _type: EVENT_TYPE,
    eventId: `alarm:${event.id}`,
    occurredAt: event.time,
    environment: environment(),
    service,
    severity: state === 'OK' ? 'recovery' : 'critical',
    code: state === 'OK' ? 'PLATFORM_RECOVERY' : 'PLATFORM_ALARM',
    alarm: metadata,
    fingerprint: hash(
      `${event.account}:${event.region}:${alarmIdentity}:${state}`
    )
  };
  const control = classifyLowCpuControl(event, environment(), controlRules);
  if (control) {
    await archiveLowCpuControl(alert, control);
    metric('LowCpuControlAudited', 1);
    return;
  }
  await accept(alert, true);
}

/**
 * Source account, on a schedule: keeps one latency alarm per busy API route
 * in step with api-latency-policy.json. `{"dryRun":true}` changes nothing and
 * returns the plan; `{"retire":true}` also removes alarms of inactive routes.
 */
export async function syncApiLatencyAlarms(
  event: unknown
): Promise<SyncSummary> {
  const options = record(event);
  // The stack of an environment the policy does not list has no such
  // function; this keeps a copy invoked anywhere else from writing alarms.
  if (!LATENCY_POLICY.environments.includes(environment()))
    throw new Error('LATENCY_POLICY_NOT_ENABLED');
  const summary = await syncLatencyAlarms({
    environment: environment(),
    policy: LATENCY_POLICY,
    api: cloudWatchLatencyApi(),
    topicArn: process.env.ALARM_TOPIC_ARN || undefined,
    now: Date.now(),
    dryRun: options.dryRun === true,
    retire: options.retire === true
  });
  console.log(
    JSON.stringify({ _type: '6529.ops.api-latency-sync.v1', ...summary })
  );
  // The record above says what was done; failing the run raises the job's
  // Errors alarm, and the next run tries the refused alarms again.
  if (Object.keys(summary.failed).length)
    throw new Error('LATENCY_ALARM_WRITE_FAILED');
  return summary;
}

export async function logs(event: CloudWatchLogsEvent): Promise<void> {
  const alerts = logEnvelopes(
    event.awslogs.data,
    setting('SOURCE_ACCOUNT'),
    list('ALLOWED_LOG_GROUPS'),
    environment()
  );
  const bus = setting('MONITOR_EVENT_BUS_ARN');
  const client = new EventBridgeClient({
    region: bus.split(':')[3],
    maxAttempts: 3
  });
  const entries = alerts.map((alert) => ({
    Source: '6529.ops',
    DetailType: alert._type,
    EventBusName: bus,
    Detail: JSON.stringify(alert)
  }));
  for (let i = 0; i < entries.length; i += 10) {
    const response = await client.send(
      new PutEventsCommand({ Entries: entries.slice(i, i + 10) })
    );
    if (response.FailedEntryCount) throw new Error('EVENT_FORWARD_FAILED');
  }
}

export function logAlerts(
  encoded: string,
  account: string,
  logGroups: string[],
  env: Environment
): Alert[] {
  return logEnvelopes(encoded, account, logGroups, env).filter(
    (event): event is Alert => event._type === EVENT_TYPE
  );
}

export function logEnvelopes(
  encoded: string,
  account: string,
  logGroups: string[],
  env: Environment
): (Alert | LoopObservation)[] {
  const payload = record(
    JSON.parse(
      gunzipSync(Buffer.from(encoded, 'base64'), {
        maxOutputLength: 4 * 1024 * 1024
      }).toString('utf8')
    )
  );
  if (payload.messageType === 'CONTROL_MESSAGE') return [];
  if (
    payload.owner !== account ||
    typeof payload.logGroup !== 'string' ||
    !logGroups.includes(payload.logGroup)
  )
    throw new Error('UNAPPROVED_LOG_SOURCE');
  const service = payload.logGroup.replace(/^\/aws\/lambda\//, '');
  const rows = Array.isArray(payload.logEvents) ? payload.logEvents : [];
  const alerts: (Alert | LoopObservation)[] = [];
  for (const raw of rows) {
    const row = record(raw);
    let alert: Alert;
    try {
      const decoded = record(JSON.parse(String(row.message)));
      // A canonical envelope wins over any unknown application-supplied message field.
      const envelope = [EVENT_TYPE, LOOP_EVENT_TYPE].includes(
        String(decoded._type)
      )
        ? decoded
        : decoded.message;
      const input = record(
        typeof envelope === 'string' ? JSON.parse(envelope) : envelope
      );
      if (input._type === LOOP_EVENT_TYPE) {
        alerts.push(parseLoopObservation({ ...input, service }));
        continue;
      }
      alert = parseAlert(input);
    } catch {
      continue;
    }
    // AWS log metadata, not text supplied by application callers, binds the service and identity.
    alert.service = service;
    const identity = `${payload.owner}:${payload.logGroup}:${payload.logStream}:${row.id}`;
    alert.eventId = `log:${hash(identity)}`;
    alert.environment = env;
    alert.severity = 'error';
    if (!['APPLICATION_ERROR', 'LAMBDA_FAILURE'].includes(alert.code)) continue;
    alerts.push(alert);
  }
  return alerts;
}

export async function dispatch(
  event: SQSEvent,
  context: Context
): Promise<SQSBatchResponse> {
  const batchItemFailures: { itemIdentifier: string }[] = [];
  const lane = setting('LANE');
  for (const row of event.Records) {
    await withDispatchDiagnostics(
      {
        lane,
        messageId: row.messageId,
        receiveCount: row.attributes.ApproximateReceiveCount
      },
      async () => {
        try {
          const work = await traceDispatch('PARSE', () =>
            dispatchWork(row, lane)
          );
          if (!work) {
            completeDispatch('INVALID_ARCHIVED');
            return;
          }
          bindDispatchWork(work.kind, hash(workId(work)));
          await processWork(
            work,
            `${context.awsRequestId}:${row.messageId}`,
            store,
            {
              schedule: (item, delay) => enqueue(item, false, delay),
              deliver: async (payload, destinationKey) => {
                if (lane === 'normal')
                  await traceDispatch('RATE_SLOT', normalDeliverySlot);
                const destination = await traceDispatch(
                  'SECRET',
                  webhookDestination
                );
                const messageId = await traceDispatch('WEBHOOK', () => {
                  requireDeliveryDestination(destination.key, destinationKey);
                  webhookAttempted();
                  return deliver(destination.value, payload);
                });
                webhookAccepted();
                return {
                  messageId,
                  operation: 'POST',
                  destinationKey: destination.key
                };
              },
              edit: async (target, payload) => {
                await traceDispatch('RATE_SLOT', normalDeliverySlot);
                const destination = await traceDispatch(
                  'SECRET',
                  webhookDestination
                );
                const messageId = await traceDispatch(
                  'WEBHOOK_EDIT',
                  async () => {
                    requireDeliveryDestination(
                      destination.key,
                      target.destinationKey
                    );
                    webhookAttempted();
                    return edit(destination.value, target.messageId, payload);
                  }
                );
                if (!messageId) return null;
                webhookAccepted();
                return {
                  messageId,
                  operation: 'EDIT',
                  destinationKey: destination.key
                };
              },
              archive: async (item, reason) => {
                await traceDispatch('ARCHIVE', () => archive(item, reason));
                await traceDispatch('FALLBACK', () => backup(reason));
              }
            }
          );
        } catch (error) {
          await deliveryFailure(error, row, lane);
          batchItemFailures.push({ itemIdentifier: row.messageId });
        }
      }
    );
  }
  return { batchItemFailures };
}
function requireDeliveryDestination(
  actual: string | undefined,
  expected?: string
): void {
  if (expected !== undefined && actual !== expected)
    throw new DeliveryError(false, 0, false, {
      cause: 'DELIVERY_DESTINATION_CHANGED'
    });
}

async function dispatchWork(
  row: SQSEvent['Records'][number],
  lane: string
): Promise<Work | null> {
  let work: Work;
  try {
    work = parseWork(JSON.parse(row.body));
  } catch {
    // Do not persist malformed, potentially sensitive raw payloads.
    await traceDispatch('ARCHIVE', () =>
      archive(
        { sourceMessageHash: hash(row.body), messageId: row.messageId },
        'INVALID_WORK'
      )
    );
    await traceDispatch('FALLBACK', () => backup('INVALID_WORK'));
    return null;
  }
  if (work.kind === 'heartbeat' && work.lane !== lane)
    throw new Error('WRONG_LANE');
  if (
    work.kind === 'alert' &&
    normalLaneAlert(work.alert) !== (lane === 'normal')
  )
    throw new Error('WRONG_LANE');
  return work;
}

async function deliveryFailure(
  error: unknown,
  row: SQSEvent['Records'][number],
  lane: string
): Promise<void> {
  // Log codes only; no SDK exception can leak a webhook URL or vendor response.
  if (!(error instanceof DeliveryError && error.deferred)) {
    logDispatchFailure(error);
    metric('DeliveryFailures', 1);
  }
  if (error instanceof DeliveryError && error.retryAfterSeconds > 0) {
    await sqs
      .send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: setting(
            lane === 'critical' ? 'CRITICAL_QUEUE_URL' : 'NORMAL_QUEUE_URL'
          ),
          ReceiptHandle: row.receiptHandle,
          VisibilityTimeout: error.retryAfterSeconds
        })
      )
      .catch(() => undefined);
  }
}

export async function archiveDeadLetters(
  event: SQSEvent
): Promise<SQSBatchResponse> {
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const row of event.Records) {
    try {
      let work: unknown;
      try {
        work = parseWork(JSON.parse(row.body));
      } catch {
        try {
          const value = record(JSON.parse(row.body));
          const event = record(value.requestPayload ?? value);
          work = { kind: 'alert', alert: parseAlert(event.detail) };
        } catch {
          work = { sourceMessageHash: hash(row.body) };
        }
      }
      await archive(work, 'RETRIES_EXHAUSTED');
      await backup('RETRIES_EXHAUSTED');
    } catch {
      batchItemFailures.push({ itemIdentifier: row.messageId });
    }
  }
  return { batchItemFailures };
}

export async function probe(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const metricData = [];
  for (const lane of ['normal', 'critical'] as const) {
    const health = await read(`health:${lane}`);
    const age =
      typeof health?.seenAt === 'number'
        ? Math.max(0, now - health.seenAt)
        : 9999;
    metricData.push({
      MetricName: 'HeartbeatAge',
      Value: age,
      Unit: 'Seconds' as const,
      Dimensions: [
        { Name: 'Environment', Value: environment() },
        { Name: 'Lane', Value: lane }
      ]
    });
    await enqueue(
      {
        kind: 'heartbeat',
        eventId: `heartbeat:${lane}:${randomUUID()}`,
        lane,
        emittedAt: now
      },
      lane === 'critical'
    );
  }
  await new CloudWatchClient({ maxAttempts: 3 }).send(
    new PutMetricDataCommand({
      Namespace: '6529/OperationalMonitoring',
      MetricData: metricData
    })
  );
  const observations: MetricDatum[] = [];
  try {
    const targets = parseProbeTargets(process.env.PROBE_TARGETS ?? '[]');
    for (const target of targets) await probeTarget(target, now, observations);
    await webhookHealth(now);
    await monitorLoops(environment(), now);
    await externalCheckIn(metricData.every((metric) => metric.Value < 180));
  } finally {
    await publishProbeObservations(observations);
  }
}

async function publishProbeObservations(
  observations: MetricDatum[]
): Promise<void> {
  if (!observations.length) return;
  await probeMetrics
    .send(
      new PutMetricDataCommand({
        Namespace: '6529/OperationalMonitoring',
        MetricData: observations
      }),
      { abortSignal: AbortSignal.timeout(2000) }
    )
    .catch(() => {
      metric('ProbeMetricPublicationFailures', 1);
    });
}

async function probeTarget(
  target: ProbeTarget,
  now: number,
  observations: MetricDatum[]
): Promise<void> {
  const name = target.name;
  const { healthy, durationMs } = await measureProbe(target);
  // Capture before state writes. A single bounded flush in finally preserves
  // observations after state failures without delaying each target's alerts.
  const measuredAt = new Date();
  observations.push(
    ...[
      { MetricName: 'ProbeSuccess', Value: healthy ? 1 : 0, Unit: 'Count' },
      { MetricName: 'ProbeFailure', Value: healthy ? 0 : 1, Unit: 'Count' },
      {
        MetricName: 'ProbeDurationMilliseconds',
        Value: durationMs,
        Unit: 'Milliseconds'
      }
    ].map((metric) => ({
      ...metric,
      Timestamp: measuredAt,
      Unit: metric.Unit as 'Count' | 'Milliseconds',
      Dimensions: [
        { Name: 'Environment', Value: environment() },
        { Name: 'Target', Value: name }
      ]
    }))
  );
  const previous = await read(`probe:${name}`);
  const failures = healthy ? 0 : Number(previous?.failures ?? 0) + 1;
  const down = failures >= 2;
  const wasDown = previous?.down === true;
  if (down !== wasDown && (down || healthy)) {
    await enqueue(
      {
        kind: 'alert',
        alert: {
          _type: EVENT_TYPE,
          eventId: `uptime:${name}:${now}`,
          occurredAt: new Date().toISOString(),
          environment: environment(),
          service: `uptime.${name}`,
          severity: down ? 'critical' : 'recovery',
          code: down ? 'UPTIME_FAILURE' : 'UPTIME_RECOVERY',
          fingerprint: hash(`uptime:${name}:${down}`)
        }
      },
      true
    );
  }
  await put(`probe:${name}`, {
    failures,
    down: down || (!healthy && wasDown),
    checkedAt: now
  });
}

async function webhookHealth(now: number): Promise<void> {
  // Credential/endpoint health does not send a Discord message or expose its response.
  const webhook = new URL(
    webhookUrl(await secret(setting('WEBHOOK_SECRET_ARN')))
  );
  webhook.search = '';
  const response = await fetch(webhook, {
    redirect: 'error',
    signal: AbortSignal.timeout(8000)
  }).catch(() => {
    throw new Error('WEBHOOK_HEALTH_FAILED');
  });
  const webhookHealthy = response.ok;
  await response.body?.cancel();
  if (!webhookHealthy) throw new Error('WEBHOOK_HEALTH_FAILED');
  await put('health:delivery', { seenAt: now });
}

async function externalCheckIn(queuesHealthy: boolean): Promise<void> {
  const checkInArn = process.env.CHECKIN_SECRET_ARN;
  if (checkInArn && queuesHealthy) {
    // Optional dead-man switch owned outside AWS. Never check in from a broken queue pipeline.
    const checkIn = probeUrl(await secret(checkInArn));
    const result = await fetch(checkIn, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    }).catch(() => {
      throw new Error('EXTERNAL_CHECKIN_FAILED');
    });
    const ok = result.ok;
    await result.body?.cancel();
    if (!ok) throw new Error('EXTERNAL_CHECKIN_FAILED');
  }
}

export async function forwardFallback(event: SNSEvent): Promise<void> {
  const topic = setting('FALLBACK_TARGET_TOPIC_ARN');
  // This temporary fallback is intentionally independent of Discord but still needs the source account.
  const client = new SNSClient({ region: topic.split(':')[3], maxAttempts: 3 });
  for (const row of event.Records) {
    const notice = fallbackNotice(row.Sns);
    console.log(
      JSON.stringify({
        code: 'MONITORING_FALLBACK',
        phase: 'PUBLISHING',
        ...notice.context
      })
    );
    await client.send(
      new PublishCommand({
        TopicArn: topic,
        Subject: notice.subject,
        Message: notice.message
      })
    );
    console.log(
      JSON.stringify({
        code: 'MONITORING_FALLBACK',
        phase: 'PUBLISHED',
        ...notice.context
      })
    );
  }
}
