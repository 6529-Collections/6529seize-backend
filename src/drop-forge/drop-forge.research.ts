import { getAddress } from 'ethers';
import {
  LaunchAction,
  LaunchData,
  LaunchRecord,
  LaunchSafetyError,
  isLaunchActionSettled
} from '@/drop-forge/drop-forge.types';

export const RESEARCH_AIRDROP_ADDRESS = getAddress(
  '0xc2ce4ccef11a8171f443745cea3bceeaadd750c7'
);
export const RESEARCH_TARGET_TOTAL = 310;
export const RESEARCH_DELAY_SECONDS = 60 * 60;
export const isResearchAirdrop = (action: LaunchAction): boolean =>
  action.kind === 'AIRDROP' && action.id === 'research-airdrop';

export function hasOutstandingResearchPrerequisites(data: LaunchData): boolean {
  return data.actions.some(
    (action) =>
      action.kind === 'AIRDROP' &&
      !isResearchAirdrop(action) &&
      !isLaunchActionSettled(action)
  );
}

export function manualResearchReceiptBlock(
  data: LaunchData,
  action: LaunchAction
): number {
  let latest = 0;
  for (const proof of data.manual_transactions ?? []) {
    if (
      proof.state === 'CONFIRMED' &&
      proof.action === 'RESEARCH_AIRDROP' &&
      action.manual_hashes?.includes(proof.hash)
    )
      latest = Math.max(latest, proof.block_number ?? 0);
  }
  return latest;
}

export function awaitsManualResearchSupply(
  data: LaunchData,
  action: LaunchAction
): boolean {
  const block = outstandingManualResearchBlock(data, action);
  return block !== 0 && lacksManualResearchSupply(action, block);
}

export function blocksResearchDelivery(
  data: LaunchData,
  action: LaunchAction
): boolean {
  if (!isResearchAirdrop(action)) return false;
  if (action.research_review_block || action.research_recheck) return true;
  const block = manualResearchReceiptBlock(data, action);
  return block !== 0 && lacksManualResearchSupply(action, block);
}

function lacksManualResearchSupply(
  action: LaunchAction,
  block: number
): boolean {
  const evidence = action.supply_evidence;
  return (
    action.research_recheck?.block === block ||
    evidence?.status !== 'VERIFIED' ||
    (evidence.block_number ?? 0) < block
  );
}

function outstandingManualResearchBlock(
  data: LaunchData,
  action: LaunchAction
): number {
  if (!isResearchAirdrop(action) || action.state !== 'PENDING') return 0;
  const block = manualResearchReceiptBlock(data, action);
  return block > (action.research_review_block ?? 0) ? block : 0;
}

export function manualResearchCheck(
  record: LaunchRecord,
  submissionCutoff: number
):
  | {
      action: LaunchAction;
      block: number;
      at: number;
      waitingForAirdrops: boolean;
      waitingForSupply: boolean;
    }
  | undefined {
  if (
    !['ARMED', 'RUNNING', 'PAUSED', 'BLOCKED'].includes(record.state) ||
    record.data.manual_lease ||
    record.data.manual_transactions?.some(
      (proof) => proof.state === 'PENDING' && proof.verification_error
    )
  )
    return undefined;
  const action = record.data.actions.find(isResearchAirdrop);
  if (!action) return undefined;
  const block = outstandingManualResearchBlock(record.data, action);
  if (!block) return undefined;
  const retry = action.research_recheck;
  const waitingForSupply = awaitsManualResearchSupply(record.data, action);
  const at = Math.max(
    action.due,
    retry?.block === block ? retry.retry_at : 0,
    waitingForSupply ? 0 : action.deadline - submissionCutoff
  );
  return {
    action,
    block,
    at,
    waitingForAirdrops: hasOutstandingResearchPrerequisites(record.data),
    waitingForSupply
  };
}

export function researchAirdropAmount(total: number, edition: number): number {
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Number.isSafeInteger(edition) ||
    edition < 1 ||
    total > edition
  )
    throw new LaunchSafetyError('Invalid research supply or edition maximum');
  return Math.max(0, Math.min(RESEARCH_TARGET_TOTAL, edition) - total);
}

export function assertResearchTiming(
  data: LaunchData,
  action: LaunchAction,
  now: number
): void {
  const last = data.phases.length - 1;
  if (
    action.phase !== last ||
    action.due !== data.phases[last].end + RESEARCH_DELAY_SECONDS ||
    now < action.due
  )
    throw new LaunchSafetyError(
      'Research airdrop is only eligible one hour after the final mint window closes'
    );
}

export function verifyResearchSupply(
  data: LaunchData,
  action: LaunchAction,
  total: number,
  now: number,
  capture: boolean
): void {
  assertResearchTiming(data, action, now);
  const amount = researchAirdropAmount(total, data.edition_size);
  if (capture) {
    if (!amount)
      throw new LaunchSafetyError(
        'Research target is already satisfied; reconcile before resuming'
      );
    action.expected_supply = total;
    action.recipients = [{ address: RESEARCH_AIRDROP_ADDRESS, amount }];
    delete action.remaining_recipients;
  }
  if (action.expected_supply !== total)
    throw new LaunchSafetyError(
      'Claim supply changed before the research transaction'
    );
  const recipients = action.remaining_recipients ?? action.recipients;
  if (
    recipients.length !== 1 ||
    recipients[0].address.toLowerCase() !==
      RESEARCH_AIRDROP_ADDRESS.toLowerCase() ||
    recipients[0].amount !== amount ||
    amount === 0
  )
    throw new LaunchSafetyError(
      'Research transaction differs from the remaining target supply'
    );
}

export function creditManualResearch(
  data: LaunchData,
  allocations: Map<string, number>,
  hash: string
): void {
  const action = data.actions.find(isResearchAirdrop);
  const amount = allocations.get(RESEARCH_AIRDROP_ADDRESS.toLowerCase());
  if (
    !action ||
    (!['PENDING', 'CONFIRMED'].includes(action.state) &&
      !(action.recovery?.outcome && action.recovery.outcome !== 'EXECUTED')) ||
    allocations.size !== 1 ||
    amount === undefined ||
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    amount > data.edition_size
  )
    throw new LaunchSafetyError(
      'Manual research transaction does not match the pending research action'
    );
  action.credited_tokens = (action.credited_tokens ?? 0) + amount;
  action.manual_hashes = [...(action.manual_hashes ?? []), hash];
  if (action.state === 'CONFIRMED') return;
  if (action.recovery?.outcome) {
    action.recovery_history = [
      ...(action.recovery_history ?? []),
      action.recovery
    ];
    delete action.recovery;
    delete action.signed_tx;
    delete action.hash;
    action.state = 'PENDING';
  }
  // Research has a dynamic top-up quantity. Recompute from canonical total after
  // minting closes rather than crediting this transaction into phase batches.
  action.recipients = [];
  delete action.remaining_recipients;
  delete action.expected_supply;
}
