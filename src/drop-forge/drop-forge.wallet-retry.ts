import type { DropForgeConfig } from '@/drop-forge/drop-forge.config';
import { launchGroup } from '@/drop-forge/drop-forge.groups';
import { launchPreparationSeconds } from '@/drop-forge/drop-forge.plan';
import { launchActionConfirmations } from '@/drop-forge/drop-forge.policy';
import { blocksResearchDelivery } from '@/drop-forge/drop-forge.research';
import {
  LaunchAction,
  LaunchRecord,
  WalletBlockReason,
  isLaunchActionSettled
} from '@/drop-forge/drop-forge.types';

const PHASE_ZERO_RETRY_LEAD_SECONDS = 40 * 60;
const MINIMUM_WALLET_RETRY_DELAY_SECONDS = 60;

export function clearSettledLaunchRetries(record: LaunchRecord): void {
  const outstanding = new Set<string>();
  for (const action of record.data.actions) {
    if (isLaunchActionSettled(action)) {
      delete action.retry_at;
      delete action.attempt_error;
    } else {
      outstanding.add(launchGroup(action));
    }
  }
  for (const group of Object.keys(record.data.wallet_blocks ?? {})) {
    if (!outstanding.has(group)) delete record.data.wallet_blocks?.[group];
  }
}

export function latestWalletRetry(
  record: LaunchRecord,
  action: LaunchAction,
  config: Pick<DropForgeConfig, 'confirmations'>
): number {
  const group = launchGroup(action);
  const outstanding = record.data.actions.filter(
    (candidate) =>
      launchGroup(candidate) === group && !isLaunchActionSettled(candidate)
  );
  const confirmations = Math.max(
    ...outstanding.map((candidate) =>
      launchActionConfirmations(candidate.kind, config.confirmations)
    )
  );
  return (
    Math.min(...outstanding.map((candidate) => candidate.deadline)) -
    launchPreparationSeconds({ confirmations }, outstanding.length)
  );
}

export function recordWalletBlock(
  record: LaunchRecord,
  action: LaunchAction,
  config: DropForgeConfig,
  reason: WalletBlockReason,
  now: number
) {
  const group = launchGroup(action);
  const blocks = (record.data.wallet_blocks ??= {});
  const previous = blocks[group];
  const repeated = previous?.reason === reason;
  const attempts = Math.min((previous?.attempts ?? 0) + 1, 2);
  const latest = latestWalletRetry(record, action, config);
  const earliest = now + MINIMUM_WALLET_RETRY_DELAY_SECONDS;
  const target =
    group === 'phase-0'
      ? record.data.phases[0].start - PHASE_ZERO_RETRY_LEAD_SECONDS
      : latest;
  const retry_at =
    attempts === 1 && latest > earliest
      ? Math.min(latest, Math.max(earliest, target))
      : null;
  blocks[group] = { reason, attempts, retry_at };
  if (retry_at === null) blocks[group].exhaustion_reported = true;
  return {
    retryAt: retry_at,
    report: !repeated || (retry_at === null && !previous?.exhaustion_reported)
  };
}

export function canRetryWalletBlock(
  record: LaunchRecord,
  action: LaunchAction,
  config: Pick<DropForgeConfig, 'confirmations'>,
  now: number
): boolean {
  return (
    ['ARMED', 'RUNNING'].includes(record.state) &&
    ['PENDING', 'SIGNED'].includes(action.state) &&
    !blocksResearchDelivery(record.data, action) &&
    action.due <= now &&
    !!record.data.wallet_blocks?.[launchGroup(action)] &&
    latestWalletRetry(record, action, config) + 60 > now
  );
}
