import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { clearSettledLaunchRetries } from '@/drop-forge/drop-forge.wallet-retry';
import {
  reportActionSkip,
  reportPhaseCompletion
} from '@/drop-forge/drop-forge.groups';
import { setLaunchState } from '@/drop-forge/drop-forge.repository';
import {
  isResearchAirdrop,
  manualResearchReceiptBlock
} from '@/drop-forge/drop-forge.research';
import {
  isLaunchActionSettled,
  LaunchAction,
  LaunchRecord
} from '@/drop-forge/drop-forge.types';
import { RequestContext } from '@/request.context';
import { mintingClaimActionsDb } from '@/api/minting-claims/minting-claim-actions.db';
import { isSupportedMintingClaimActionType } from '@/minting-claims/minting-claim-actions';

export function matchesObservedProof(
  record: LaunchRecord,
  action: LaunchAction,
  proof: NonNullable<LaunchRecord['data']['manual_transactions']>[number]
): boolean {
  if (proof.state !== 'CONFIRMED') return false;
  if (isResearchAirdrop(action))
    return proof.action === 'RESEARCH_AIRDROP' && proof.method === 'airdrop';
  const method =
    action.kind === 'INITIALIZE' ? 'initializeClaim' : 'updateClaim';
  return (
    proof.phase === action.phase &&
    proof.method === method &&
    proof.metadata === (action.target_metadata ?? record.data.metadata)
  );
}

export function recordObservedCompletion(
  record: LaunchRecord,
  action: LaunchAction,
  completed: { total: number; metadata?: string }
): void {
  if (action.recovery?.outcome) {
    action.recovery_history = [
      ...(action.recovery_history ?? []),
      action.recovery
    ];
    delete action.recovery;
    delete action.signed_tx;
    delete action.hash;
    delete action.block_hash;
    delete action.block_number;
  }
  action.state = 'CONFIRMED';
  action.observed = true;
  if (action.kind === 'INITIALIZE' && completed.metadata !== undefined)
    record.data.metadata = completed.metadata;
  const proof = [...(record.data.manual_transactions ?? [])]
    .reverse()
    .find((it) => matchesObservedProof(record, action, it));
  if (proof) {
    action.hash = proof.hash;
    action.block_hash = proof.block_hash;
    action.block_number = proof.block_number;
  }
  if (action.kind === 'UPDATE') {
    action.expected_supply = completed.total;
    action.airdrop_baseline =
      completed.total -
      record.data.actions
        .filter((it) => it.phase === action.phase)
        .reduce((n, it) => n + (it.credited_tokens ?? 0), 0);
  }
  if (action.kind === 'METADATA')
    record.data.metadata = action.target_metadata!;
  if (!isResearchAirdrop(action) || !proof) reportActionSkip(record, action);
  reportPhaseCompletion(record, action);
}

export function completeLaunchIfSettled(record: LaunchRecord): boolean {
  if (!record.data.actions.every(isLaunchActionSettled)) return false;
  const research = record.data.actions.find(isResearchAirdrop);
  setLaunchState(
    record,
    'COMPLETED',
    research?.state === 'CONFIRMED' &&
      manualResearchReceiptBlock(record.data, research) > 0
      ? 'Launch complete. Final supply verified after the manual Research airdrop.'
      : 'Launch complete.'
  );
  return true;
}

function flagsForLabel(label: string, separatePublic: boolean): string[] {
  switch (label) {
    case 'Pay Artist':
      return ['PAY_ARTIST'];
    case 'Airdrop - Artist':
      return ['ARTIST_AIRDROP'];
    case 'Airdrop - Team':
      return ['TEAM_AIRDROP'];
    case DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM:
      return ['NETWORK_MUSEUM_AIRDROP'];
    case 'Research airdrop':
      return ['RESEARCH_AIRDROP'];
    default: {
      if (label.toLowerCase().includes('public'))
        return ['PUBLIC_PHASE_AIRDROP'];
      const phase = /phase\s*(\d)/i.exec(label)?.[1];
      if (!phase) return [];
      const flags = [`PHASE${phase}_AIRDROP`];
      if (phase === '2' && !separatePublic) flags.push('PUBLIC_PHASE_AIRDROP');
      return flags;
    }
  }
}

function completedFlags(record: LaunchRecord): string[] {
  const groups = new Map<string, boolean>();
  for (const action of record.data.actions) {
    if (action.kind === 'PAY_ARTIST' && action.state === 'CONFIRMED')
      groups.set('Pay Artist', true);
    if (action.kind !== 'AIRDROP' || !action.label) continue;
    groups.set(
      action.label,
      (groups.get(action.label) ?? true) &&
        action.state === 'CONFIRMED' &&
        !action.unfilled_tokens
    );
  }
  return Array.from(groups)
    .filter(([, completed]) => completed)
    .flatMap(([label]) =>
      flagsForLabel(label, !!record.data.separate_public_airdrops)
    );
}

async function mirrorFlags(
  record: LaunchRecord,
  flags: string[],
  ctx: RequestContext,
  index = 0
): Promise<void> {
  if (index >= flags.length) return;
  const flag = flags[index];
  const completed = record.data.completion_flags!;
  if (
    !completed.includes(flag) &&
    isSupportedMintingClaimActionType(record.data.contract, flag)
  ) {
    await mintingClaimActionsDb.upsertAction(
      {
        contract: record.data.contract,
        claim_id: record.data.claim_id,
        action: flag,
        completed: true,
        wallet: record.data.signer
      },
      ctx
    );
    completed.push(flag);
  }
  return mirrorFlags(record, flags, ctx, index + 1);
}

export async function mirrorCompletion(
  record: LaunchRecord,
  ctx: RequestContext
): Promise<void> {
  clearSettledLaunchRetries(record);
  record.data.completion_flags ??= [];
  await mirrorFlags(record, completedFlags(record), ctx);
}
