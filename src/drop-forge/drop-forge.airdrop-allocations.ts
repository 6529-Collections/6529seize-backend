import { ZeroAddress } from 'ethers';
import type { ApiDropForgeAirdropBatch as Batch } from '@/api/generated/models/ApiDropForgeAirdropBatch';
import {
  DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM as museum,
  DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import { claimAbi } from './drop-forge.chain';
import { LaunchSafetyError, LaunchData } from './drop-forge.types';
import { matchesManualAction } from './drop-forge.manual';
import {
  RESEARCH_AIRDROP_ADDRESS,
  isResearchAirdrop
} from './drop-forge.research';
import {
  LaunchSource,
  deriveAirdropRecipients,
  subscriptionRecipients
} from './drop-forge.plan';
import type { AirdropAttempt } from './drop-forge.airdrops.repository';
import {
  isNetworkMuseumDelivery,
  usesNetworkMuseumPolicy
} from '@/minting-claims/memes-airdrop-policy';

const fixed: Record<string, string> = {
  NETWORK_MUSEUM_AIRDROP: museum,
  ARTIST_AIRDROP: DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  TEAM_AIRDROP: DISTRIBUTION_PHASE_AIRDROP_TEAM
};
const subscriptionPhases: Record<string, string> = {
  PHASE0_AIRDROP: 'Phase 0',
  PHASE1_AIRDROP: 'Phase 1',
  PHASE2_AIRDROP: 'Phase 2',
  PUBLIC_PHASE_AIRDROP: 'Public'
};
export const airdropCategories = [
  ...Object.keys(fixed),
  ...Object.keys(subscriptionPhases),
  'RESEARCH_AIRDROP'
];

function totals(rows: Batch['recipients']) {
  const map = new Map<string, number>();
  for (const { wallet, amount } of rows) {
    const key = wallet.toLowerCase();
    if (key === ZeroAddress || !Number.isSafeInteger(amount) || amount <= 0)
      throw new LaunchSafetyError('Invalid airdrop allocation');
    map.set(key, (map.get(key) ?? 0) + amount);
  }
  return map;
}

export function assertReservedTransfer(batches: Batch[], calldata: string) {
  const tx = claimAbi.parseTransaction({ data: calldata });
  if (tx?.name !== 'airdrop' || tx.args[2].length !== tx.args[3].length)
    throw new LaunchSafetyError('Expected an airdrop transaction');
  const expected = totals(batches.flatMap((b) => b.recipients));
  const actual = totals(
    (tx.args[2] as string[]).map((wallet, index) => ({
      wallet,
      amount: Number(tx.args[3][index])
    }))
  );
  if (
    actual.size !== expected.size ||
    Array.from(actual).some(
      ([address, count]) => expected.get(address) !== count
    )
  )
    throw new LaunchSafetyError(
      'Transaction does not match the reserved recipients and amounts'
    );
}

function planned(claim: number, source: LaunchSource, action: string) {
  const phase = subscriptionPhases[action];
  if (phase)
    return subscriptionRecipients(
      source,
      phase,
      usesNetworkMuseumPolicy(claim)
    );
  const rows = deriveAirdropRecipients(source.rows, [fixed[action]]);
  if (
    action === 'NETWORK_MUSEUM_AIRDROP' &&
    (!usesNetworkMuseumPolicy(claim) || !isNetworkMuseumDelivery(rows))
  )
    throw new LaunchSafetyError(
      'Network Museum recipient is missing or invalid'
    );
  if (
    action === 'TEAM_AIRDROP' &&
    (usesNetworkMuseumPolicy(claim) ||
      source.rows.some((row) => row.phase === museum))
  )
    throw new LaunchSafetyError('Team airdrops do not apply to this claim');
  return rows;
}

function outstanding(data: LaunchData, action: string) {
  return data.actions
    .filter(
      (a) =>
        a.kind === 'AIRDROP' &&
        !isResearchAirdrop(a) &&
        matchesManualAction(
          a.label,
          a.phase,
          action,
          !!data.separate_public_airdrops
        ) &&
        (a.state === 'PENDING' ||
          (a.recovery?.outcome &&
            a.recovery.outcome !== 'EXECUTED' &&
            ['FAILED', 'CANCELLED'].includes(a.state)))
    )
    .flatMap((a) => a.remaining_recipients ?? a.recipients);
}

function checkReservation(
  batch: Batch,
  attempts: AirdropAttempt[],
  requested: Map<string, number>,
  data?: LaunchData
) {
  const { action } = batch;
  for (const attempt of attempts) {
    const prior = attempt.batches.find((b) => b.action === action);
    if (prior?.recipients.some((r) => requested.has(r.wallet.toLowerCase())))
      throw new LaunchSafetyError(
        attempt.confirmed
          ? 'This airdrop batch is already completed'
          : 'This airdrop batch is already reserved. Check its transaction before retrying.'
      );
  }
  if (
    data?.manual_transactions?.some(
      (p) =>
        p.state === 'PENDING' &&
        !p.batches &&
        (p.action === action || (!p.action && p.method === 'airdrop'))
    )
  )
    throw new LaunchSafetyError(
      'Wait for the earlier manual airdrop to be verified'
    );
}

function assertRankedSplit(
  action: string,
  requested: Map<string, number>,
  remaining: Map<string, number>,
  available: Map<string, number>,
  attempts: AirdropAttempt[]
) {
  // A prior batch may have confirmed before Launch recorded the credit.
  // A pending transaction can still revert and cannot satisfy an earlier rank.
  const confirmed = totals(
    attempts
      .filter((attempt) => attempt.confirmed)
      .flatMap((attempt) => attempt.batches)
      .filter((batch) => batch.action === action)
      .flatMap((batch) => batch.recipients)
  );
  // Walk the server's ranking until the first missing or partially filled wallet.
  // No later subscriber can be part of this sellout batch.
  let included = 0;
  for (const [wallet, due] of Array.from(remaining)) {
    // Compare with the full allocation so a credited partial send cannot count twice.
    if (confirmed.get(wallet) === due && due === available.get(wallet))
      continue;
    const count = requested.get(wallet);
    if (count === undefined) break;
    included++;
    if (count < due) break;
  }
  if (included !== requested.size) throw allocationMismatch();
}

// Check the exact prefix in payer order, then compare address totals. A shared
// wallet may occur on both sides of the cutoff. Neither a pending send nor an
// omitted earlier wallet may advance it.
function checkQueuePrefix(
  action: string,
  allocations: ReturnType<typeof planned>,
  requested: Map<string, number>,
  attempts: AirdropAttempt[],
  remaining: Map<string, number>,
  available: Map<string, number>
) {
  const confirmed = totals(
    attempts
      .filter((a) => a.confirmed)
      .flatMap((a) => a.batches)
      .filter((b) => b.action === action)
      .flatMap((b) => b.recipients)
  );
  const outstanding = new Map(requested);
  let partial = false;
  for (const { address, amount } of allocations) {
    const wallet = address.toLowerCase();
    const full = available.get(wallet)!;
    if (confirmed.get(wallet) === full || !remaining.has(wallet)) continue;
    if (remaining.get(wallet) !== full || confirmed.has(wallet))
      throw allocationMismatch();
    const count = outstanding.get(wallet) ?? 0;
    if (count < amount) {
      partial = count > 0 || requested.has(wallet);
      outstanding.delete(wallet);
      break;
    }
    if (count === amount) outstanding.delete(wallet);
    else outstanding.set(wallet, count - amount);
  }
  if (outstanding.size || !requested.size) throw allocationMismatch();
  return (
    partial ||
    Array.from(requested).some(([wallet, n]) => n !== remaining.get(wallet))
  );
}

function requiresSupplyCap(
  batch: Batch,
  requested: Map<string, number>,
  remaining: Map<string, number>,
  available: Map<string, number>,
  singleBatch: boolean,
  attempts: AirdropAttempt[]
) {
  let split = false;
  for (const [wallet, count] of Array.from(requested)) {
    const due = remaining.get(wallet) ?? 0;
    if (count > due || count > (available.get(wallet) ?? 0))
      throw allocationMismatch();
    if (count < due) split = true;
  }
  if (!split) return false;
  if (!singleBatch || !subscriptionPhases[batch.action])
    throw allocationMismatch();
  assertRankedSplit(batch.action, requested, remaining, available, attempts);
  return true;
}

function allocationMismatch() {
  return new LaunchSafetyError(
    'Airdrop does not match outstanding allocations. Refresh this claim.'
  );
}

function assertResearchAllocation(
  batches: Batch[],
  requested: Map<string, number>,
  edition: number,
  data?: LaunchData
) {
  if (
    batches.length !== 1 ||
    requested.size !== 1 ||
    (requested.get(RESEARCH_AIRDROP_ADDRESS.toLowerCase()) ?? Infinity) >
      edition ||
    data?.actions.some((a) => isResearchAirdrop(a) && a.state === 'CONFIRMED')
  )
    throw new LaunchSafetyError('Invalid or completed Research airdrop');
}

export async function assertAvailableBatches(
  claim: number,
  source: LaunchSource,
  batches: Batch[],
  attempts: AirdropAttempt[],
  data?: LaunchData,
  remainingSupply?: () => Promise<number>
) {
  if (
    !batches.length ||
    new Set(batches.map((b) => b.action)).size !== batches.length
  )
    throw new LaunchSafetyError('Provide one batch per airdrop category');
  for (const batch of batches) {
    const { action, recipients } = batch;
    const requested = totals(recipients);
    checkReservation(batch, attempts, requested, data);
    if (action === 'RESEARCH_AIRDROP') {
      assertResearchAllocation(batches, requested, source.edition, data);
      continue;
    }
    const allocations = planned(claim, source, action);
    const available = totals(
      allocations.map(({ address, amount }) => ({ wallet: address, amount }))
    );
    const remaining = data
      ? totals(
          outstanding(data, action).map(({ address, amount }) => ({
            wallet: address,
            amount
          }))
        )
      : available;
    const queued =
      usesNetworkMuseumPolicy(claim) &&
      source.subscriptions &&
      subscriptionPhases[action];
    if (
      queued
        ? checkQueuePrefix(
            action,
            allocations,
            requested,
            attempts,
            remaining,
            available
          )
        : requiresSupplyCap(
            batch,
            requested,
            remaining,
            available,
            batches.length === 1,
            attempts
          )
    ) {
      const total = recipients.reduce((sum, row) => sum + row.amount, 0);
      if (
        batches.length !== 1 ||
        !remainingSupply ||
        total !== (await remainingSupply())
      )
        throw allocationMismatch();
    }
  }
}
