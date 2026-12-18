import { createHash, randomUUID } from 'node:crypto';
import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  SchedulerClient
} from '@aws-sdk/client-scheduler';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  ForgeDelivery,
  forgeQueueUrl,
  wakeDropForge
} from '@/drop-forge/drop-forge.wake';
import {
  isPendingLaunchReport,
  LaunchRecord,
  LaunchSafetyError,
  isLaunchActionSettled
} from '@/drop-forge/drop-forge.types';
import { launchGroup } from '@/drop-forge/drop-forge.groups';
import { disabledActionReason } from '@/drop-forge/drop-forge.settings';
import { DropForgeSettingsEntity } from '@/entities/IDropForgeSettings';
import { manualResearchCheck } from '@/drop-forge/drop-forge.research';
import {
  RECEIPT_POLL_SECONDS,
  SUBMISSION_CUTOFF_SECONDS
} from '@/drop-forge/drop-forge.plan';
import { POST_MINT_PREVIEW_DELAY } from '@/drop-forge/drop-forge.preview';

const scheduler = new SchedulerClient({});
const sqs = new SQSClient({});
// Lambda stops a recursive SQS chain after roughly 16 invocations. Track the
// chain across ledger revisions and all ticks in each invocation.
const MAX_QUEUE_HOPS = 8;
// Keep the fast cadence for an imminent phase or a typical 12-block receipt.
const MAX_FAST_QUEUE_HOPS = 12;
const SCHEDULER_LEAD_SECONDS = 65;
function scheduleName(id: string, key: string): string {
  const digest = createHash('sha256')
    .update(`${id}:${key}`)
    .digest('hex')
    .slice(0, 48);
  return `forge-${digest}`;
}
function scheduleConfig() {
  const GroupName = process.env.DROP_FORGE_SCHEDULE_GROUP;
  const RoleArn = process.env.DROP_FORGE_SCHEDULER_ROLE_ARN;
  if (!GroupName || !RoleArn)
    throw new LaunchSafetyError('Launch schedule configuration is missing');
  return { GroupName, RoleArn };
}
async function scheduleLaunch(
  delivery: ForgeDelivery,
  key: string,
  due: number,
  preparation = false
): Promise<void> {
  const { GroupName, RoleArn } = scheduleConfig();
  const QueueUrl = await forgeQueueUrl(preparation);
  const attributes = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] })
  );
  const Arn = attributes.Attributes?.QueueArn;
  if (!Arn) throw new LaunchSafetyError('Launch queue ARN is unavailable');
  try {
    await scheduler.send(
      new CreateScheduleCommand({
        Name: scheduleName(delivery.id, key),
        GroupName,
        ScheduleExpression: `at(${new Date(due * 1000).toISOString().slice(0, 19)})`,
        ScheduleExpressionTimezone: 'UTC',
        FlexibleTimeWindow: { Mode: 'OFF' },
        ActionAfterCompletion: 'DELETE',
        Target: {
          Arn,
          RoleArn,
          Input: JSON.stringify(delivery),
          RetryPolicy: {
            MaximumEventAgeInSeconds: 86400,
            MaximumRetryAttempts: 185
          },
          DeadLetterConfig: { Arn: `${Arn}-dlq` }
        }
      })
    );
  } catch (error) {
    // An immutable key prevents duplicate delivery from postponing the wake.
    if (!(error instanceof Error) || error.name !== 'ConflictException')
      throw error;
  }
}
export async function queueLaunchCheck(
  { id, revision, queueHops = 0 }: ForgeDelivery,
  delay: number,
  sourceMessageId: string
): Promise<void> {
  const limit =
    delay <= RECEIPT_POLL_SECONDS ? MAX_FAST_QUEUE_HOPS : MAX_QUEUE_HOPS;
  if (queueHops < limit) {
    await wakeDropForge(
      { id, revision, queueHops: queueHops + 1 },
      false,
      delay
    );
    return;
  }
  // A one-time Scheduler delivery starts a fresh chain. Allow time to install
  // the schedule and never shorten a longer receipt or supply backoff.
  const due =
    Math.floor(Date.now() / 1000) + Math.max(delay, SCHEDULER_LEAD_SECONDS);
  // SQS retains the message ID on redelivery even when the clock or ledger
  // advanced. A subsequent check gets its own ID, including funding at revision 0.
  await scheduleLaunch({ id, revision }, `recheck:${sourceMessageId}`, due);
}
export async function scheduleLaunchGroups(
  record: LaunchRecord,
  now: number,
  queueHops = 0
): Promise<void> {
  const groups = new Map<string, number>();
  const previewDue = record.data.phases.at(-1)!.end + POST_MINT_PREVIEW_DELAY;
  if (!record.data.post_mint_preview && previewDue > now)
    groups.set('post-mint-preview', previewDue);
  for (const action of record.data.actions) {
    if (!isLaunchActionSettled(action) && action.due > now)
      groups.set(
        launchGroup(action),
        Math.min(groups.get(launchGroup(action)) ?? Infinity, action.due)
      );
  }
  for (const [group, due] of Array.from(groups.entries())) {
    const delivery = { id: record.id, revision: 0 };
    const seconds = due - Math.floor(Date.now() / 1000);
    if (seconds <= 60 && queueHops < MAX_FAST_QUEUE_HOPS)
      await wakeDropForge(
        { ...delivery, queueHops: queueHops + 1 },
        false,
        Math.max(1, seconds)
      );
    else await scheduleLaunch(delivery, `${group}:${due}`, due);
  }
}
export async function launchWatchdog(
  delivery: ForgeDelivery,
  now: number,
  preparation = false
): Promise<string> {
  const key = `watchdog:${delivery.revision}:${delivery.step ?? 'launch'}:${randomUUID()}`;
  await scheduleLaunch(delivery, key, now + 120, preparation);
  return key;
}
export async function removeLaunchWatchdog(
  id: string,
  key: string
): Promise<void> {
  try {
    await scheduler.send(
      new DeleteScheduleCommand({
        Name: scheduleName(id, key),
        GroupName: scheduleConfig().GroupName
      })
    );
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'ResourceNotFoundException')
      throw error;
  }
}
export function launchNeedsContinuation(
  record: LaunchRecord,
  now: number,
  scheduled: boolean
): boolean {
  if (record.data.preview_retry_at !== undefined) return true;
  if (record.data.events.some(isPendingLaunchReport)) return true;
  if (pendingReceiptDelay(record, now) !== undefined) return true;
  if (
    record.data.actions.some((action) =>
      ['SIGNED', 'RESERVED'].includes(action.state)
    )
  )
    return true;
  if (
    record.data.manual_transactions?.some(
      (proof) => proof.state === 'PENDING' && proof.verification_error
    )
  )
    return false;
  if (manualResearchCheck(record, SUBMISSION_CUTOFF_SECONDS)) return true;
  return launchHasDueActions(record, now, scheduled);
}

function launchHasDueActions(
  record: LaunchRecord,
  now: number,
  scheduled: boolean
): boolean {
  return (
    scheduled &&
    ['ARMED', 'RUNNING'].includes(record.state) &&
    (record.data.actions.every(isLaunchActionSettled) ||
      record.data.actions.some(
        (action) =>
          !isLaunchActionSettled(action) &&
          action.due <= now &&
          (!action.window_reported || action.late_delivery) &&
          !action.research_review_block
      ))
  );
}
export async function continueLaunch(
  record: LaunchRecord,
  now: number,
  scheduled: boolean,
  source: { messageId: string; queueHops?: number },
  settings?: DropForgeSettingsEntity
): Promise<void> {
  const research = manualResearchCheck(record, SUBMISSION_CUTOFF_SECONDS);
  const actions = record.data.actions.flatMap((action) => {
    if (['SIGNED', 'RESERVED'].includes(action.state)) return [action];
    if (
      action === research?.action &&
      (research.waitingForSupply ||
        research.waitingForAirdrops ||
        now >= action.deadline - SUBMISSION_CUTOFF_SECONDS)
    )
      return [];
    if (settings && disabledActionReason(settings, action)) return [];
    const block = record.data.wallet_blocks?.[launchGroup(action)];
    if (!block || isLaunchActionSettled(action)) return [action];
    return block.retry_at === null
      ? []
      : [
          {
            ...action,
            retry_at: Math.max(block.retry_at, action.retry_at ?? 0)
          }
        ];
  });
  const enabled = { ...record, data: { ...record.data, actions } };
  const canContinue =
    actions.some((action) => !isLaunchActionSettled(action)) ||
    record.data.actions.every(isLaunchActionSettled);
  const reviewProofPending = record.data.manual_transactions?.some(
    (proof) => proof.state === 'PENDING' && proof.verification_error
  );
  const actionDue = launchHasDueActions(
    enabled,
    now,
    scheduled && canContinue && actions.length > 0 && !reviewProofPending
  );
  let researchDelay = Infinity;
  if (research) {
    const nextCheck = research.at - now;
    researchDelay = nextCheck > 0 ? Math.min(900, nextCheck) : 60;
    if (research.waitingForAirdrops) researchDelay = 900;
  }
  const delay = Math.min(
    pendingReceiptDelay(record, now) ?? Infinity,
    record.data.preview_retry_at === undefined
      ? Infinity
      : verificationDelay(record.data.preview_retry_at, now),
    researchDelay,
    actionDue ||
      actions.some((action) => ['SIGNED', 'RESERVED'].includes(action.state))
      ? continuationDelay(actions, now)
      : Infinity,
    record.data.events.some(isPendingLaunchReport)
      ? RECEIPT_POLL_SECONDS
      : Infinity
  );
  if (Number.isFinite(delay))
    await queueLaunchCheck(
      { id: record.id, revision: record.revision, queueHops: source.queueHops },
      delay,
      source.messageId
    );
}

function verificationDelay(retryAt: number, now: number): number {
  return retryAt > now ? Math.min(900, retryAt - now) : RECEIPT_POLL_SECONDS;
}

function pendingReceiptDelay(
  record: LaunchRecord,
  now: number
): number | undefined {
  if (record.data.manual_lease) return undefined;
  const proofs = (record.data.manual_transactions ?? []).filter(
    (proof) => proof.state === 'PENDING'
  );
  if (proofs.length === 0 || proofs.some((proof) => proof.verification_error))
    return undefined;
  return Math.min(
    ...proofs.map((proof) => {
      if (proof.verification_retry_at !== undefined)
        return verificationDelay(proof.verification_retry_at, now);
      return proof.mined || now - (proof.submitted_at ?? now) < 900
        ? RECEIPT_POLL_SECONDS
        : 120;
    })
  );
}

function continuationDelay(
  actions: LaunchRecord['data']['actions'],
  now: number
): number {
  const signed = actions
    .filter((action) => ['SIGNED', 'RESERVED'].includes(action.state))
    .map((action) =>
      action.settlement_retry_at === undefined
        ? action
        : { ...action, retry_at: action.settlement_retry_at }
    );
  const due = signed.length
    ? signed
    : actions.filter(
        (action) => !isLaunchActionSettled(action) && action.due <= now
      );
  if (
    !due.length ||
    due.some((action) => !action.retry_at || action.retry_at <= now)
  )
    return RECEIPT_POLL_SECONDS;
  return Math.min(
    900,
    Math.max(1, Math.min(...due.map((action) => action.retry_at!)) - now)
  );
}
