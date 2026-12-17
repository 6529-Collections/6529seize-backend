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
function trackIndexingDelay(record: LaunchRecord, atRisk: boolean): void {
  const now = Math.floor(Date.now() / 1000);
  record.data.indexing_delay ??= { since: now };
  const delay = record.data.indexing_delay;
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

export function deferSupplyVerification(
  record: LaunchRecord,
  error: unknown,
  action?: LaunchAction,
  atRisk = false
): boolean {
  if (!(error instanceof SupplyEvidenceError)) return false;
  if (error.issue === 'INDEXING') trackIndexingDelay(record, atRisk);
  else if (error.issue === 'FINALITY') delete record.data.indexing_delay;
  else return false;
  if (action) {
    action.supply_evidence = { ...error.evidence, wait_for: error.issue };
    delete action.attempt_error;
  }
  return true;
}
