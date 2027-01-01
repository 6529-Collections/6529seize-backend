import { createHash } from 'node:crypto';
import { AbiCoder, id, isAddress, keccak256, ZeroAddress } from 'ethers';
import type { NFTFinalSubscription } from '@/api/generated/models/NFTFinalSubscription';
import { MEMES_CONTRACT } from '@/constants';
import { BadRequestException, CustomApiCompliantException } from '@/exceptions';
import { usesNetworkMuseumPolicy } from '@/minting-claims/memes-airdrop-policy';
import {
  canonicalMemePhaseName,
  MEME_EMMA_PHASES
} from './drop-forge.emma-phases';
import type { PreparationResults } from './drop-forge.preparation.repository';

export const preparationKey = (contract: string, claim: number) =>
  `${contract.toLowerCase()}:${claim}`;
export const queuePhases: readonly string[] = [...MEME_EMMA_PHASES, 'Public'];
export const usesSubscriptionQueues = (contract: string, claim: number) =>
  contract.toLowerCase() === MEMES_CONTRACT.toLowerCase() &&
  usesNetworkMuseumPolicy(claim);

type Allocation = { wallet: string; amount: number };
export interface SubscriptionQueue {
  snapshot: string;
  payers: string[];
  // Preserve gross inputs even if shadow comparison starts mid-preparation.
  shadowGross?: Allocation[];
}

function requireQueue(ok: unknown, message: string): asserts ok {
  if (!ok) throw new CustomApiCompliantException(409, message);
}

const hash = (data: unknown) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');

// 6529chain's consolidation ID breaks equal-time ties. No TDH is computed here.
function subscriber(row: NFTFinalSubscription) {
  const wallets = row.consolidation_key
    .toLowerCase()
    .split('-')
    .sort((a, b) => a.localeCompare(b));
  const time = Date.parse(row.subscribed_at ?? '');
  requireQueue(
    wallets.every(isAddress) &&
      isAddress(row.airdrop_address) &&
      row.airdrop_address.toLowerCase() !== ZeroAddress &&
      Number.isFinite(time) &&
      Number.isSafeInteger(row.subscribed_count) &&
      row.subscribed_count > 0 &&
      Number.isSafeInteger(row.id),
    'Invalid final subscription'
  );
  const payer = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'address[]'],
      [id('6529.TdhIdentity.v1'), wallets]
    )
  );
  return {
    row,
    wallets,
    payer,
    time,
    remaining: row.subscribed_count,
    allocated: 0
  };
}

export function rankedQueue(results: PreparationResults, phase?: string) {
  const filter =
    phase === undefined
      ? undefined
      : (canonicalMemePhaseName(phase) ??
        (/^public( phase)?$/i.test(phase.trim()) ? 'Public' : null));
  if (filter === null)
    throw new BadRequestException('Unknown subscription phase');
  return queuePhases.flatMap((name) => {
    if (filter !== undefined && name !== filter) return [];
    const matches = Object.values(results).filter((r) => r.phase === name);
    if (!matches.length) return [];
    const [entry] = matches;
    requireQueue(
      matches.length === 1 &&
        entry.queue &&
        entry.queue.payers.length === entry.airdrops_unconsolidated.length,
      'Incomplete subscription queue. Reset and prepare this distribution again.'
    );
    return entry.airdrops_unconsolidated.map(({ wallet, amount }) => ({
      phase: name,
      wallet,
      amount
    }));
  });
}

type Subscriber = ReturnType<typeof subscriber>;
type Delegations = readonly { from_address: string; to_address: string }[];

function buildRoster(
  rows: NFTFinalSubscription[],
  phase: string | null,
  results: PreparationResults
) {
  const index =
    phase === null ? queuePhases.length : queuePhases.indexOf(phase);
  const previous = Object.values(results);
  requireQueue(
    index === previous.length &&
      queuePhases
        .slice(0, index)
        .every((name) => previous.some((entry) => entry.phase === name)),
    'Prepare Phase 0, Phase 1, Phase 2 and Public in order. Reset before replacing a phase.'
  );
  const ordered = rows
    .map(subscriber)
    .sort((a, b) => a.time - b.time || a.payer.localeCompare(b.payer));
  const snapshot = hash(
    ordered.map(({ row, payer, time }) => [
      payer,
      time,
      row.subscribed_count,
      row.airdrop_address.toLowerCase()
    ])
  );
  const byPayer = new Map(ordered.map((s) => [s.payer, s]));
  const byWallet = new Map<string, ReturnType<typeof subscriber>>();
  for (const sub of ordered) {
    for (const wallet of sub.wallets) {
      requireQueue(!byWallet.has(wallet), 'Overlapping subscription wallets');
      byWallet.set(wallet, sub);
    }
  }
  return { ordered, snapshot, byWallet, byPayer, previous, index };
}

function replayPrior({
  previous,
  index,
  byPayer,
  snapshot
}: ReturnType<typeof buildRoster>) {
  // A shared destination is charged in first-phase, first-position order.
  // Reject A, B, A for that destination: a single balance row per payer
  // cannot represent that order without charging A for B's transfer.
  const last = new Map<string, string>();
  const seen = new Set<string>();
  const record = (payer: string, wallet: string) => {
    const key = wallet.toLowerCase();
    requireQueue(
      !seen.has(payer) || last.get(key) === payer,
      'Interleaved subscriptions to a shared destination require review'
    );
    last.set(key, payer);
    seen.add(payer);
  };
  for (const name of queuePhases.slice(0, index)) {
    const prior = previous.find((r) => r.phase === name)!;
    requireQueue(
      prior.queue?.snapshot === snapshot &&
        prior.queue.payers.length === prior.airdrops_unconsolidated.length,
      'Subscription snapshot changed. Reset and prepare this distribution again.'
    );
    for (const [i, payer] of Array.from(prior.queue.payers.entries())) {
      const sub = byPayer.get(payer);
      const { wallet, amount } = prior.airdrops_unconsolidated[i];
      requireQueue(
        sub &&
          wallet.toLowerCase() === sub.row.airdrop_address.toLowerCase() &&
          Number.isSafeInteger(amount) &&
          amount > 0 &&
          amount <= sub.remaining &&
          (seen.has(payer) ||
            (sub.row.phase === name && sub.row.phase_position === i + 1)),
        'Subscription queue does not match the final rows'
      );
      record(payer, wallet);
      sub.remaining -= amount;
    }
  }
  return { record, seen };
}

// Recheck all slices against the active final table under the preparation
// lock. Any new payer, reassignment, changed address or underfill blocks Ready.
export function verifyCompletedQueues(
  rows: NFTFinalSubscription[],
  results: PreparationResults
) {
  const roster = buildRoster(rows, null, results);
  replayPrior(roster);
  requireQueue(
    roster.ordered.every((s) => s.remaining === 0),
    'Incomplete subscription allocation'
  );
}

function assignGross(
  phase: string,
  gross: Allocation[],
  delegations: Delegations,
  byWallet: Map<string, Subscriber>
) {
  const delegates = new Map(
    delegations.map((d) => [
      d.from_address.toLowerCase(),
      d.to_address.toLowerCase()
    ])
  );
  const direct: Allocation[] = [];
  const wallets = new Set<string>();
  for (const entry of gross) {
    const wallet = entry.wallet.toLowerCase();
    requireQueue(
      phase !== 'Public' &&
        isAddress(wallet) &&
        wallet !== ZeroAddress &&
        !wallets.has(wallet) &&
        Number.isSafeInteger(entry.amount) &&
        entry.amount > 0,
      'Invalid or duplicate phase allocation'
    );
    wallets.add(wallet);
    const sub = byWallet.get(wallet);
    const copies = sub
      ? Math.min(entry.amount, sub.remaining - sub.allocated)
      : 0;
    if (sub) sub.allocated += copies;
    if (copies < entry.amount)
      direct.push({
        wallet: delegates.get(wallet) ?? wallet,
        amount: entry.amount - copies
      });
  }
  return direct;
}

// EMMA supplies gross spots per phase before mint delegation. Keep the final
// row as a single payment ceiling. Its phase and position identify the first
// delivery for the existing redemption writers. Later slices live only in the
// locked preparation and are cleared by the same reset as the distribution.
export function allocateSubscriptions(
  rows: NFTFinalSubscription[],
  phase: string,
  gross: Allocation[],
  results: PreparationResults,
  delegations: Delegations
) {
  const roster = buildRoster(rows, phase, results);
  const { record, seen } = replayPrior(roster);
  const { ordered, snapshot, byWallet } = roster;
  const direct = assignGross(phase, gross, delegations, byWallet);
  const queue: SubscriptionQueue = { snapshot, payers: [] };
  const deliveries: Allocation[] = [];
  const first: { id: number; rank: number }[] = [];
  for (const { payer, row, remaining, allocated } of ordered) {
    requireQueue(
      seen.has(payer) || !row.phase,
      'Unexpected existing subscription phase. Reset before processing.'
    );
    const amount = phase === 'Public' ? remaining : allocated;
    if (!amount) continue;
    if (!seen.has(payer))
      first.push({ id: row.id!, rank: deliveries.length + 1 });
    record(payer, row.airdrop_address);
    queue.payers.push(payer);
    deliveries.push({ wallet: row.airdrop_address, amount });
  }
  return { queue, deliveries, direct, first };
}

// The shadow can have different payers and order. Rebuild its own prior
// slices from the gross inputs without touching the live cache or balances.
export function shadowPrior(
  rows: NFTFinalSubscription[],
  prior: PreparationResults
): PreparationResults {
  const simulated = rows.map(
    (row) =>
      ({
        ...row,
        phase: undefined,
        phase_position: undefined
      }) as NFTFinalSubscription
  );
  const history: PreparationResults = {};
  for (const phase of queuePhases.slice(0, Object.keys(prior).length)) {
    const gross = Object.values(prior).find((r) => r.phase === phase)?.queue
      ?.shadowGross;
    requireQueue(gross, 'Missing shadow inputs');
    const { queue, deliveries, first } = allocateSubscriptions(
      simulated,
      phase,
      gross,
      history,
      []
    );
    for (const { id, rank } of first) {
      Object.assign(simulated.find((r) => r.id === id)!, {
        phase,
        phase_position: rank
      });
    }
    history[phase] = {
      phase,
      queue,
      airdrops: [],
      airdrops_unconsolidated: deliveries,
      allowlists: []
    };
  }
  return history;
}
