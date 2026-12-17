import { addLaunchEvent } from '@/drop-forge/drop-forge.repository';
import {
  LaunchAction,
  LaunchRecord,
  SupplyEvidenceError
} from '@/drop-forge/drop-forge.types';

export const VERIFICATION_RETRY_SECONDS = 60;
const INDEXING_ALERT_SECONDS = 10 * 60;

// Ethereum can advance finality by more than five minutes between successive
// scans. Measure how long verification actually waits, across worker invocations.
function trackIndexingDelay(
  record: LaunchRecord,
  atRisk: boolean,
  minimumBlock: number
): void {
  const now = Math.floor(Date.now() / 1000);
  record.data.indexing_delay ??= { since: now };
  const delay = record.data.indexing_delay;
  // A lower-block preview cannot prove that a settlement is indexed yet.
  if (minimumBlock > (delay.minimum_block ?? 0))
    delay.minimum_block = minimumBlock;
  const overdue = now - delay.since >= INDEXING_ALERT_SECONDS;
  if (delay.alerted || (!overdue && !atRisk)) return;
  delay.alerted = true;
  const reason = overdue
    ? 'Transaction indexing has delayed verification for at least 10 minutes.'
    : 'Transaction indexing is delaying verification near the execution deadline.';
  addLaunchEvent(
    record,
    `${reason} Check the Memes transaction indexer. Verification will retry automatically. Do not resend a submitted transaction.`,
    true
  );
}

export function isSupplyWait(error: unknown): error is SupplyEvidenceError & {
  issue: 'INDEXING' | 'FINALITY';
} {
  return (
    error instanceof SupplyEvidenceError &&
    (error.issue === 'INDEXING' || error.issue === 'FINALITY')
  );
}

export function deferSupplyVerification(
  record: LaunchRecord,
  error: unknown,
  action?: LaunchAction,
  atRisk = false
): boolean {
  if (!isSupplyWait(error)) return false;
  if (error.issue === 'INDEXING')
    trackIndexingDelay(record, atRisk, error.minimumBlock);
  if (action) {
    action.supply_evidence = { ...error.evidence, wait_for: error.issue };
    delete action.attempt_error;
  }
  return true;
}
