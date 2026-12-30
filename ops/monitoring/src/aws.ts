import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  TransactWriteCommand
} from '@aws-sdk/lib-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  SecretsManagerClient,
  GetSecretValueCommand
} from '@aws-sdk/client-secrets-manager';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { setTimeout as delay } from 'node:timers/promises';
import { randomInt } from 'node:crypto';
import { Alert, hash, parseAlert } from './contract.js';
import type { LowCpuControlRule } from './low-cpu-controls.js';
import type { Group, Store, Work } from './pipeline.js';
import { DeliveryError, webhookUrl } from './webhook.js';
import {
  isDestinationKey,
  isMessageId,
  parseDigestPlan,
  parseDeliveryTarget,
  type DeliveryTarget,
  type DigestPlan,
  type PostDigestPlan
} from './digest-plan.js';

export function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`MISSING_SETTING_${name}`);
  return value;
}
export const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ maxAttempts: 3 }),
  { marshallOptions: { removeUndefinedValues: true } }
);
export const sqs = new SQSClient({ maxAttempts: 3 });
const secrets = new SecretsManagerClient({ maxAttempts: 3 });
const s3 = new S3Client({ maxAttempts: 3 });
const sns = new SNSClient({ maxAttempts: 3 });
const nowSeconds = (): number => Math.floor(Date.now() / 1000);
const expiry = (): number => nowSeconds() + 45 * 86400;
const conditional = (error: unknown): boolean =>
  error instanceof Error && error.name === 'ConditionalCheckFailedException';
function duplicateGroupWrite(error: unknown): boolean {
  if (
    !(error instanceof Error) ||
    error.name !== 'TransactionCanceledException'
  )
    return false;
  const reasons = (error as { CancellationReasons?: { Code?: string }[] })
    .CancellationReasons;
  // The first item guards receipt.groupKey; the second increments the group count.
  // Missing reasons, conflicts, capacity errors or a failed count update must retry.
  return (
    Array.isArray(reasons) &&
    reasons.length === 2 &&
    reasons[0]?.Code === 'ConditionalCheckFailed' &&
    reasons[1]?.Code === 'None'
  );
}
function groupTransactionConflict(error: unknown): boolean {
  if (
    !(error instanceof Error) ||
    error.name !== 'TransactionCanceledException'
  )
    return false;
  const reasons = (error as { CancellationReasons?: { Code?: string }[] })
    .CancellationReasons;
  return (
    Array.isArray(reasons) &&
    reasons.length === 2 &&
    reasons.some((reason) => reason?.Code === 'TransactionConflict') &&
    reasons.every(
      (reason) =>
        reason?.Code === 'None' || reason?.Code === 'TransactionConflict'
    )
  );
}
async function writeGroupWithRetry(
  command: TransactWriteCommand
): Promise<void> {
  // Share an abort signal across requests and local waits. SDK retry sleeps can
  // extend elapsed time beyond this deadline.
  const abortSignal = AbortSignal.timeout(3000);
  for (let attempt = 0; ; attempt++) {
    try {
      await ddb.send(command, { abortSignal });
      return;
    } catch (error) {
      if (
        attempt >= 2 ||
        abortSignal.aborted ||
        !groupTransactionConflict(error)
      )
        throw error;
      // Two waits of 50–100ms and 100–200ms avoid synchronized writers.
      const minimumWaitMs = 50 * 2 ** attempt;
      await delay(randomInt(minimumWaitMs, minimumWaitMs * 2), undefined, {
        signal: abortSignal
      }).catch(() => {
        throw error;
      });
    }
  }
}
export async function read(
  pk: string,
  abortSignal?: AbortSignal
): Promise<Record<string, unknown> | undefined> {
  return (
    await ddb.send(
      new GetCommand({
        TableName: setting('RECEIPTS_TABLE'),
        Key: { pk },
        ConsistentRead: true
      }),
      { abortSignal }
    )
  ).Item;
}
export async function put(
  pk: string,
  values: Record<string, unknown>,
  abortSignal?: AbortSignal
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: setting('RECEIPTS_TABLE'),
      Item: { pk, expiresAt: expiry(), ...values }
    }),
    { abortSignal }
  );
}
export const store: Store = {
  async reserve(id, owner, now) {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: setting('RECEIPTS_TABLE'),
          Key: { pk: `receipt:${id}` },
          UpdateExpression:
            'SET leaseOwner = :owner, leaseUntil = :until, expiresAt = :expiry',
          ConditionExpression:
            'attribute_not_exists(outcome) AND (attribute_not_exists(leaseUntil) OR leaseUntil < :now)',
          ExpressionAttributeValues: {
            ':owner': owner,
            ':until': now + 90,
            ':expiry': expiry(),
            ':now': now
          }
        })
      );
      return 'acquired';
    } catch (error) {
      if (!conditional(error)) throw error;
      return (await read(`receipt:${id}`))?.outcome ? 'done' : 'busy';
    }
  },
  async complete(id, owner, outcome, delivery) {
    if (delivery && (!isMessageId(outcome) || delivery.messageId !== outcome))
      throw new Error('INVALID_DELIVERY_RECEIPT');
    await ddb.send(
      new UpdateCommand({
        TableName: setting('RECEIPTS_TABLE'),
        Key: { pk: `receipt:${id}` },
        UpdateExpression: `SET outcome = :outcome${delivery ? ', deliveryOperation = :operation' : ''}${delivery?.destinationKey ? ', destinationKey = :destination' : ''} REMOVE leaseOwner, leaseUntil`,
        ConditionExpression: 'leaseOwner = :owner',
        ExpressionAttributeValues: {
          ':outcome': outcome,
          ':owner': owner,
          ...(delivery ? { ':operation': delivery.operation } : {}),
          ...(delivery?.destinationKey
            ? { ':destination': delivery.destinationKey }
            : {})
        }
      })
    );
  },
  async release(id, owner) {
    await ddb
      .send(
        new UpdateCommand({
          TableName: setting('RECEIPTS_TABLE'),
          Key: { pk: `receipt:${id}` },
          UpdateExpression: 'REMOVE leaseOwner, leaseUntil',
          ConditionExpression: 'leaseOwner = :owner',
          ExpressionAttributeValues: { ':owner': owner }
        })
      )
      .catch((error) => {
        if (!conditional(error)) throw error;
      });
  },
  async group(key, id, alert) {
    // Each event is counted once even when delivery/scheduling retries. A retry keeps its original bucket.
    const receipt = await read(`receipt:${id}`);
    let effectiveKey =
      typeof receipt?.groupKey === 'string' ? receipt.groupKey : key;
    if (!receipt?.groupKey) {
      try {
        await writeGroupWithRetry(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: setting('RECEIPTS_TABLE'),
                  Key: { pk: `receipt:${id}` },
                  UpdateExpression: 'SET groupKey = :key',
                  ConditionExpression: 'attribute_not_exists(groupKey)',
                  ExpressionAttributeValues: { ':key': key }
                }
              },
              {
                Update: {
                  TableName: setting('RECEIPTS_TABLE'),
                  Key: { pk: key },
                  UpdateExpression:
                    'SET firstEventId = if_not_exists(firstEventId, :id), alert = if_not_exists(alert, :alert), expiresAt = :expiry ADD #count :one',
                  ExpressionAttributeNames: { '#count': 'count' },
                  ExpressionAttributeValues: {
                    ':id': id,
                    ':alert': alert,
                    ':expiry': expiry(),
                    ':one': 1
                  }
                }
              }
            ]
          })
        );
      } catch (error) {
        if (!duplicateGroupWrite(error)) throw error;
        const persisted = await read(`receipt:${id}`);
        if (typeof persisted?.groupKey !== 'string' || !persisted.groupKey)
          throw error;
        effectiveKey = persisted.groupKey;
      }
    }
    const group = await store.readGroup(effectiveKey);
    if (!group) throw new Error('GROUP_NOT_PERSISTED');
    return group;
  },
  async readGroup(key) {
    const item = await read(key);
    return item ? ({ ...item, key } as unknown as Group) : null;
  },
  async prepareDigest(id, owner, group) {
    const receipt = await read(`receipt:${id}`);
    if (receipt?.leaseOwner !== owner || receipt.outcome !== undefined)
      throw new Error('DIGEST_LEASE_NOT_OWNED');
    if (receipt.digestPlan !== undefined)
      return parseDigestPlan(receipt.digestPlan, group.key);
    const target = await firstDelivery(group);
    const snapshot = {
      version: 1 as const,
      groupKey: group.key,
      count: group.count
    };
    const candidate: DigestPlan = target
      ? { ...snapshot, mode: 'EDIT', target }
      : { ...snapshot, mode: 'POST', reason: 'NO_ACK' };
    parseDigestPlan(candidate, group.key);
    const result = await ddb.send(
      new UpdateCommand({
        TableName: setting('RECEIPTS_TABLE'),
        Key: { pk: `receipt:${id}` },
        UpdateExpression: 'SET digestPlan = if_not_exists(digestPlan, :plan)',
        ConditionExpression:
          'leaseOwner = :owner AND attribute_not_exists(outcome)',
        ExpressionAttributeValues: { ':owner': owner, ':plan': candidate },
        ReturnValues: 'ALL_NEW'
      })
    );
    return parseDigestPlan(result.Attributes?.digestPlan, group.key);
  },
  async fallbackDigest(id, owner, plan) {
    const fallback: PostDigestPlan = {
      version: 1,
      groupKey: plan.groupKey,
      count: plan.count,
      mode: 'POST',
      reason: 'TARGET_MISSING',
      destinationKey: plan.target.destinationKey
    };
    const result = await ddb.send(
      new UpdateCommand({
        TableName: setting('RECEIPTS_TABLE'),
        Key: { pk: `receipt:${id}` },
        UpdateExpression: 'SET digestPlan = :fallback',
        ConditionExpression:
          'leaseOwner = :owner AND attribute_not_exists(outcome) AND digestPlan = :previous',
        ExpressionAttributeValues: {
          ':owner': owner,
          ':previous': plan,
          ':fallback': fallback
        },
        ReturnValues: 'ALL_NEW'
      })
    );
    const persisted = parseDigestPlan(
      result.Attributes?.digestPlan,
      plan.groupKey
    );
    if (persisted.mode !== 'POST' || persisted.reason !== 'TARGET_MISSING')
      throw new Error('DIGEST_FALLBACK_NOT_PERSISTED');
    return persisted;
  },
  async heartbeat(lane, now) {
    await put(`health:${lane}`, { seenAt: now });
  }
};
async function firstDelivery(group: Group): Promise<DeliveryTarget | null> {
  if (!isDestinationKey(group.firstEventId))
    throw new Error('INVALID_FIRST_EVENT_RECEIPT');
  const receipt = await read(`receipt:${group.firstEventId}`);
  if (!receipt) return null;
  if (receipt.groupKey !== group.key)
    throw new Error('FIRST_DELIVERY_GROUP_MISMATCH');
  if (receipt.outcome === undefined || receipt.outcome === 'archived')
    return null;
  if (
    !isMessageId(receipt.outcome) ||
    (receipt.deliveryOperation !== undefined &&
      receipt.deliveryOperation !== 'POST')
  )
    throw new Error('INVALID_FIRST_DELIVERY_RECEIPT');
  // Older successful receipts did not retain a destination binding.
  if (receipt.destinationKey === undefined) return null;
  return parseDeliveryTarget({
    messageId: receipt.outcome,
    destinationKey: receipt.destinationKey
  });
}
export async function enqueue(
  work: Work,
  critical = false,
  delay = 0,
  abortSignal?: AbortSignal
): Promise<void> {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: setting(critical ? 'CRITICAL_QUEUE_URL' : 'NORMAL_QUEUE_URL'),
      MessageBody: JSON.stringify(work),
      DelaySeconds: Math.max(0, Math.min(900, delay))
    }),
    { abortSignal }
  );
}
export async function archive(value: unknown, reason: string): Promise<void> {
  const body = JSON.stringify({
    reason,
    recordedAt: new Date().toISOString(),
    work: value
  });
  await s3.send(
    new PutObjectCommand({
      Bucket: setting('ARCHIVE_BUCKET'),
      Key: `${new Date().toISOString().slice(0, 10)}/${hash(body)}.json`,
      Body: body,
      ContentType: 'application/json',
      ServerSideEncryption: 'AES256'
    })
  );
}
export async function archiveLowCpuControl(
  alert: Alert,
  rule: LowCpuControlRule
): Promise<void> {
  const body = JSON.stringify({
    policy: 'known-low-cpu-control/v1',
    rule: rule.id,
    alarmIdentityHash: rule.identityHash,
    alert: parseAlert(alert)
  });
  await s3.send(
    new PutObjectCommand({
      Bucket: setting('ARCHIVE_BUCKET'),
      Key: `controls/v1/${hash(alert.eventId)}.json`,
      Body: body,
      ContentType: 'application/json',
      ServerSideEncryption: 'AES256'
    })
  );
}
interface CachedSecret {
  value: string;
  until: number;
  versionId?: string;
}
const secretCache = new Map<string, CachedSecret>();
async function readSecret(arn: string): Promise<CachedSecret> {
  const cached = secretCache.get(arn);
  if (cached && cached.until > Date.now()) return cached;
  const result = await secrets.send(
    new GetSecretValueCommand({ SecretId: arn })
  );
  if (!result.SecretString) throw new Error('SECRET_UNAVAILABLE');
  const value = {
    value: result.SecretString,
    until: Date.now() + 60000,
    versionId: result.VersionId
  };
  secretCache.set(arn, value);
  return value;
}
export async function secret(arn: string): Promise<string> {
  return (await readSecret(arn)).value;
}
export async function webhookDestination(): Promise<{
  value: string;
  key?: string;
}> {
  const arn = setting('WEBHOOK_SECRET_ARN');
  const result = await readSecret(arn);
  const url = new URL(webhookUrl(result.value));
  const webhookId = url.pathname.split('/').at(-2);
  // Missing version metadata must not prevent first/critical delivery. Such
  // receipts retain the legacy POST summary behavior and cannot authorize edits.
  return {
    value: result.value,
    key: result.versionId
      ? hash(
          JSON.stringify([
            setting('ENVIRONMENT'),
            arn,
            result.versionId,
            webhookId
          ])
        )
      : undefined
  };
}
export async function backup(code: string): Promise<void> {
  await sns.send(
    new PublishCommand({
      TopicArn: setting('FALLBACK_TOPIC_ARN'),
      Subject: '6529 monitoring needs attention',
      Message: `Monitoring event ${code}. Inspect monitoring alarms, queues and archive. No application data is included.`
    })
  );
}
export async function normalDeliverySlot(): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: setting('RECEIPTS_TABLE'),
        Key: { pk: 'delivery-rate:normal' },
        UpdateExpression: 'SET nextSendAt = :next, expiresAt = :expiry',
        ConditionExpression:
          'attribute_not_exists(nextSendAt) OR nextSendAt <= :now',
        ExpressionAttributeValues: {
          ':now': Date.now(),
          ':next': Date.now() + 2000,
          ':expiry': expiry()
        }
      })
    );
  } catch (error) {
    if (!conditional(error)) throw error;
    // Leave capacity in the shared vendor bucket for the critical lane.
    throw new DeliveryError(true, 3, true);
  }
}

/** Each admission category counts events per service and minute on its own. */
const ADMISSION = {
  error: { key: 'quota', limit: 'EVENTS_PER_SERVICE_MINUTE', fallback: 120 },
  'loop-health': {
    key: 'loop-quota',
    limit: 'EVENTS_PER_SERVICE_MINUTE',
    fallback: 120
  },
  // The normal lane posts one message every two seconds and gives up on a
  // message after 40 receives, so a burst of ungrouped posts must stay small.
  'api-latency': {
    key: 'latency-quota',
    limit: 'LATENCY_ALERTS_PER_MINUTE',
    fallback: 10
  }
} as const;
export type AdmissionCategory = keyof typeof ADMISSION;

export async function admit(
  alert: Pick<Alert, 'environment' | 'service'>,
  category: AdmissionCategory = 'error'
): Promise<boolean> {
  const minute = Math.floor(Date.now() / 60000);
  const { key, limit, fallback } = ADMISSION[category];
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: setting('RECEIPTS_TABLE'),
        Key: {
          pk: `${key}:${alert.environment}:${alert.service}:${minute}`
        },
        UpdateExpression: 'SET expiresAt = :expiry ADD #count :one',
        ConditionExpression: 'attribute_not_exists(#count) OR #count < :limit',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: {
          ':expiry': expiry(),
          ':one': 1,
          ':limit': Number(process.env[limit] ?? fallback)
        }
      })
    );
    return true;
  } catch (error) {
    if (!conditional(error)) throw error;
    return false;
  }
}
