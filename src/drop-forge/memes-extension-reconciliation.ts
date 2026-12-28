import { Interface, ZeroAddress, isHexString } from 'ethers';
import { MEMES_CONTRACT } from '@/constants';
import { extension } from './memes-extension-abi';
import type { ReleasePlan } from './memes-extension-plan';
import { address, check, Debit } from './memes-extension-subscriptions';

const core = new Interface([
  'event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)'
]);

export interface DeliveryReceipt {
  chainId: number;
  status: number;
  finalized: boolean;
  hash: string;
  blockHash: string;
  logs: readonly { address: string; topics: readonly string[]; data: string }[];
}

function evidence(plan: ReleasePlan, receipt: DeliveryReceipt) {
  check(
    receipt.chainId === 1 &&
      receipt.finalized &&
      receipt.status === 1 &&
      isHexString(receipt.hash, 32) &&
      isHexString(receipt.blockHash, 32),
    'Need successful finalized Ethereum receipt'
  );
  const events = receipt.logs.filter(
    (log) =>
      address(log.address) === plan.target &&
      log.topics[0] === extension.getEvent('Delivered')!.topicHash
  );
  check(events.length === 1, 'Expected one delivery per transaction');
  const event = extension.decodeEventLog(
    'Delivered',
    events[0].data,
    events[0].topics
  );
  const delivery = plan.deliveries.find(
    (d) => d.subject === event.subject && BigInt(d.phase) === event.phase
  );
  const batch = delivery?.batches[Number(event.index)];
  check(
    batch &&
      event.tokenId === BigInt(plan.release.tokenId) &&
      event.value === batch.send.value,
    'Unexpected delivery'
  );
  const transfers = receipt.logs
    .filter(
      (log) =>
        address(log.address) === MEMES_CONTRACT &&
        log.topics[0] === core.getEvent('TransferSingle')!.topicHash
    )
    .map((log) => core.decodeEventLog('TransferSingle', log.data, log.topics))
    .filter((t) => t.from === ZeroAddress && t.id === event.tokenId);
  check(
    event.rows.length === batch.rows.length &&
      transfers.length === batch.rows.length,
    'Missing or extra mint'
  );
  batch.rows.forEach(({ recipient, quantity }, i) => {
    const mint = transfers[i];
    check(
      event.rows[i].recipient === recipient &&
        event.rows[i].quantity === BigInt(quantity) &&
        mint.to === recipient &&
        mint.value === BigInt(quantity) &&
        mint.operator === plan.target,
      'Unexpected delivery recipient or quantity'
    );
  });
  return {
    batch,
    key: event.subject + ':' + batch.index,
    payer: address(event.payer)
  };
}

// Rebuild from a canonical journal so a duplicate import cannot spend a balance twice.
// The caller supplies verified finality and the locked current balances, never a wallet lookup.
export function reconcileSubscriptions(
  plan: ReleasePlan,
  receipts: DeliveryReceipt[],
  opening: ReadonlyMap<string, bigint>,
  payer: string
) {
  const balances = new Map(opening);
  const seen = new Map<string, string>();
  const transactions = new Set<string>();
  const redeemed = new Map<number, Debit>();
  const sponsored: string[] = [];
  let paid = BigInt(0);
  let fulfilled = 0;
  for (const receipt of receipts) {
    const entry = evidence(plan, receipt);
    const tx = receipt.hash.toLowerCase();
    const identity =
      tx + ':' + receipt.blockHash.toLowerCase() + ':' + entry.payer;
    if (seen.get(entry.key) === identity) continue;
    check(
      !transactions.has(tx) && !seen.has(entry.key),
      'Conflicting finalized receipts'
    );
    transactions.add(tx);
    seen.set(entry.key, identity);
    const { batch } = entry;
    fulfilled += batch.rows.reduce((n, r) => n + r.quantity, 0);
    if (entry.payer !== address(payer)) {
      // Execution is permissionless. Another payer does not authorize a treasury debit.
      sponsored.push(entry.key);
      continue;
    }
    for (const debit of batch.debits) {
      const balance = balances.get(debit.key);
      check(
        !redeemed.has(debit.allocation) &&
          balance !== undefined &&
          balance >= debit.wei,
        'Check subscription balance or duplicate redemption'
      );
      balances.set(debit.key, balance - debit.wei);
      paid += debit.wei;
      redeemed.set(debit.allocation, debit);
    }
  }
  const pending = plan.deliveries.flatMap((d) =>
    d.batches
      .filter((b) => !seen.has(d.subject + ':' + b.index))
      .map((b) => b.send)
  );
  return {
    reviewId: plan.reviewId,
    balances,
    redeemed,
    paid,
    fulfilled,
    sponsored,
    pending,
    complete:
      !pending.length &&
      !sponsored.length &&
      paid === plan.funding &&
      fulfilled === plan.reserved
  };
}

// Re-read every reservation at the same finalized block as the receipts. Stop for manual
// reconciliation on pause, an expired window, a replaced plan or missing indexed evidence.
export function deliveryQueue(
  plan: ReleasePlan,
  ledger: Pick<
    ReturnType<typeof reconcileSubscriptions>,
    'reviewId' | 'pending' | 'sponsored' | 'paid' | 'fulfilled'
  >,
  state: {
    now: number;
    paused: boolean;
    settled: boolean;
    hash: string;
    reserved: number;
    phases: ReadonlyMap<
      number,
      {
        subject: string;
        approved: boolean;
        remaining: number;
        delivered: readonly boolean[];
      }
    >;
  },
  treasuryWei: bigint
) {
  check(
    ledger.reviewId === plan.reviewId &&
      state.hash === plan.hash &&
      !state.paused &&
      !state.settled &&
      !ledger.sponsored.length,
    'Release or journal unavailable'
  );
  const end = plan.release.phases[plan.release.phases.length - 1].end;
  check(
    Number.isSafeInteger(state.now) && state.now < end + 7 * 86400,
    'Delivery deadline passed'
  );
  const outstanding = new Set(ledger.pending.map((call) => call.data));
  let copies = 0;
  for (const d of plan.deliveries) {
    const phase = state.phases.get(d.phase);
    check(
      phase &&
        phase.subject === d.subject &&
        phase.delivered.length === d.batches.length,
      'Plan changed'
    );
    let remaining = 0;
    for (const b of d.batches) {
      const pending = outstanding.has(b.send.data);
      check(
        phase.delivered[b.index] === !pending,
        'Receipts and delivery bitmap differ'
      );
      if (pending) remaining += b.rows.reduce((n, r) => n + r.quantity, 0);
    }
    check(
      remaining === phase.remaining &&
        (!remaining || (phase.approved && state.now >= d.manifest.opensAt)),
      'Check approval, start time and remaining copies'
    );
    copies += remaining;
  }
  check(
    copies === state.reserved && copies + ledger.fulfilled === plan.reserved,
    'Reservation mismatch'
  );
  check(
    treasuryWei >= plan.funding - ledger.paid,
    'Treasury cannot fund deliveries'
  );
  return ledger.pending;
}
