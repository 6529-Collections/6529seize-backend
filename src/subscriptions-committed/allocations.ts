import type { ApiCommittedSubscriptionReceipt as TrialReceipt } from '@/api/generated/models/ApiCommittedSubscriptionReceipt';
import { committedRange, commitmentCutoff, hasPriority } from './schedule';
import { isMintEligibleUtcDay } from '@/memes-calendar/calendar';
import { compareText } from '@/subscriptions-identity/engine/text-order';

// Staging projection only. Never use a trial receipt to create a final
// subscription, a production debit or a Drop Forge job.

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function count(n: number, min = 0, max = 0xffffffff) {
  check(Number.isSafeInteger(n) && n >= min && n <= max, 'Invalid copy count');
  return n;
}

function wei(value: string) {
  check(
    typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value),
    'Invalid wei'
  );
  return BigInt(value);
}

function unitPrice(value: string) {
  const price = wei(value);
  check(
    price > BigInt(0) && price < BigInt(1) << BigInt(96),
    'Invalid unit price'
  );
  return price;
}

function instant(iso: string) {
  const ms = Date.parse(iso);
  check(
    Number.isFinite(ms) && new Date(ms).toISOString() === iso,
    'Invalid timestamp'
  );
  return ms;
}

function checkMint(iso: string) {
  const time = instant(iso);
  check(
    iso >= '2027-01-01T15:40:00.000Z' &&
      iso.endsWith('T15:40:00.000Z') &&
      isMintEligibleUtcDay(new Date(time)),
    'Invalid mint date'
  );
}

/** Project an already authenticated trial. Do not regenerate a term from today's date. */
export function projectCommittedTerm(receipt: TrialReceipt) {
  const q = receipt.quote;
  check(
    receipt.simulation === true && q.status === 'AVAILABLE' && receipt.id,
    'Not a trial confirmation'
  );
  const cutoff = commitmentCutoff(q.first_mint_at);
  const confirmed = instant(receipt.confirmed_at);
  check(
    instant(q.cutoff_at) === cutoff && confirmed < cutoff,
    'Commitment cutoff passed'
  );
  check(confirmed < instant(q.expires_at), 'Expired quote');
  check(
    q.mint_dates.length === count(q.card_count, 1) &&
      q.mint_dates[0] === q.first_mint_at &&
      q.mint_dates[q.card_count - 1] === q.last_mint_at,
    'Term dates do not reconcile'
  );
  // The original rolling-only receipt format did not carry plan metadata.
  const legacy =
    q.plan === undefined &&
    q.priority === undefined &&
    (q.seasons === 1 || q.seasons === 4 || q.seasons === 16);
  check(
    legacy ||
      (q.plan === 'COMMITTED' && q.priority === hasPriority(q.card_count)),
    'Invalid prepaid plan or priority'
  );
  const frozen = committedRange(confirmed, q).mint_dates;
  check(
    frozen.length === q.card_count &&
      frozen.every((date, i) => date === q.mint_dates[i]),
    'Unexpected calendar dates'
  );
  const copies = count(q.quantity, 1, 999) * q.card_count;
  const price = unitPrice(q.price_wei);
  check(wei(q.total_wei) === price * BigInt(copies), 'Incorrect prepaid total');
  return {
    prepaid_wei: q.total_wei,
    remaining_wei: wei(receipt.remaining_wei).toString(),
    total_copies: copies,
    copies_per_mint: q.quantity,
    first_mint_at: q.first_mint_at,
    last_mint_at: q.last_mint_at
  };
}

/** A flexible preference is a target total. A commitment covers it first. */
export function remainingFlexible(flexible: number, committed: number) {
  return Math.max(0, count(flexible) - count(committed));
}

type Phase = 0 | 1 | 2 | 3;

/** Frozen, consolidated snapshot. TDH selection and nomination deduplication happen upstream. */
export interface CardAccount {
  accountId: string;
  wallet: string;
  deliveryAddress: string;
  basePhase: 0 | 1 | 2 | null;
  baseQuantity: number;
  seasonSets: number;
  creatorPhase1: number;
  creatorPhase2: number;
  /** A single unchanged target lot. Split histories require a richer snapshot. */
  flexible: number;
  flexibleSince: string;
  /** Available trial balance after all commitments, before any flex deliveries. */
  flexibleWei: string;
  receipt?: TrialReceipt;
}

export interface CardInput {
  mintAt: string;
  editionLimit: number;
  unitPriceWei: string;
  accounts: readonly CardAccount[];
  /** Confirmed direct transactions by phase, after separate allowance checks. */
  directMints: readonly [number, number, number, number];
}

interface Order {
  accountId: string;
  deliveryAddress: string;
  phase: Phase;
  receiptId: string | null;
  requested: number;
  priorityUntil: string;
  seniority: string;
  funding?: 'ORDINARY_PREPAID';
}

function prepaid(account: CardAccount, card: CardInput) {
  const receipt = account.receipt;
  if (!receipt) return 0;
  const term = projectCommittedTerm(receipt);
  check(
    receipt.wallet.toLowerCase() === account.wallet.toLowerCase(),
    'Wrong trial owner'
  );
  if (!receipt.quote.mint_dates.includes(card.mintAt)) return 0;
  check(
    receipt.quote.price_wei === card.unitPriceWei,
    'Prepaid price mismatch'
  );
  return term.copies_per_mint;
}

function phase1Room(
  phase: CardAccount['basePhase'],
  first: number,
  season: number
) {
  if (phase === 0) return Math.max(0, season - first);
  return phase === 1 ? season : 0;
}

// A conversion preserves the old request time for the overlapping copies only.
// Any additional copies start at confirmation. A later flex change cannot
// move an existing prepayment to a later position.
function ordinaryLots(a: CardAccount, paid: number, flexible: number) {
  const lots: {
    quantity: number;
    seniority: string;
    receiptId: string | null;
  }[] = [];
  if (paid && a.receipt) {
    const { id: receiptId, confirmed_at } = a.receipt;
    const converted =
      a.flexibleSince < confirmed_at ? Math.min(a.flexible, paid) : 0;
    if (converted)
      lots.push({ quantity: converted, seniority: a.flexibleSince, receiptId });
    if (paid > converted)
      lots.push({
        quantity: paid - converted,
        seniority: confirmed_at,
        receiptId
      });
  }
  if (flexible)
    lots.push({
      quantity: flexible,
      seniority: a.flexibleSince,
      receiptId: null
    });
  return lots;
}

function routes(a: CardAccount, card: CardInput, price: bigint) {
  const paid = prepaid(a, card);
  const committed =
    a.receipt && hasPriority(a.receipt.quote.card_count) ? paid : 0;
  const ordinaryPrepaid = paid - committed;
  const target = remainingFlexible(a.flexible, paid);
  const credit = wei(a.flexibleWei);
  if (a.receipt)
    check(credit <= wei(a.receipt.remaining_wei), 'Unfunded flexible balance');
  const affordable = credit / price;
  const flexible = affordable < BigInt(target) ? Number(affordable) : target;
  check([null, 0, 1, 2].includes(a.basePhase), 'Invalid TDH phase');
  const g = count(a.baseQuantity);
  check(
    a.basePhase === 0
      ? g > 0 && g <= Math.max(1, paid + flexible)
      : g === Number(a.basePhase !== null),
    'Invalid base route'
  );
  const season = Math.max(1, count(a.seasonSets));
  const first = a.basePhase === 0 ? g : 0;
  const allowance = [
    first,
    phase1Room(a.basePhase, first, season),
    a.basePhase === 2 ? season : 0
  ];
  const guests = [0, count(a.creatorPhase1), count(a.creatorPhase2)];
  const early = Math.min(first, committed);
  const orders: Order[] = [];
  function enqueue(
    phase: Phase,
    requested: number,
    receiptId: string | null,
    seniority: string,
    priorityUntil = ''
  ) {
    if (!requested) return;
    orders.push({
      phase,
      requested,
      accountId: a.accountId,
      deliveryAddress: a.deliveryAddress,
      receiptId,
      priorityUntil,
      seniority,
      ...(receiptId && !priorityUntil
        ? { funding: 'ORDINARY_PREPAID' as const }
        : {})
    });
  }
  if (committed && a.receipt) {
    const { id, confirmed_at, quote } = a.receipt;
    enqueue(0, early, id, confirmed_at, quote.last_mint_at);
    enqueue(1, committed - early, id, confirmed_at, quote.last_mint_at);
  }
  const lots = ordinaryLots(a, ordinaryPrepaid, flexible);
  let ordinary = ordinaryPrepaid + flexible;
  function queueOrdinary(phase: Phase, quantity: number) {
    ordinary -= quantity;
    for (const lot of lots) {
      const requested = Math.min(quantity, lot.quantity);
      enqueue(phase, requested, lot.receiptId, lot.seniority);
      quantity -= requested;
      lot.quantity -= requested;
    }
  }
  const direct = allowance.map((capacity, phase) => {
    // A P2 subscription advanced to P1 still consumes its P2 entitlement.
    const used = Math.min(capacity, phase === 0 ? early : committed - early);
    const normal = Math.min(ordinary, capacity - used);
    const guest = Math.min(guests[phase], ordinary - normal);
    queueOrdinary(phase as Phase, normal + guest);
    return (
      Number(a.basePhase === phase && used + normal === 0) +
      guests[phase] -
      guest
    );
  });
  queueOrdinary(3, ordinary);
  return { committed, ordinaryPrepaid, orders, direct, first };
}

function unique(set: Set<string>, key: string) {
  check(
    key.trim() === key && key && !set.has(key),
    'Missing or duplicate subscription identity'
  );
  set.add(key);
}

function compareOrders(a: Order, b: Order) {
  return (
    compareText(b.priorityUntil, a.priorityUntil) ||
    compareText(a.seniority, b.seniority) ||
    compareText(a.accountId, b.accountId)
  );
}

function collect(card: CardInput, price: bigint) {
  const accounts = new Set<string>();
  const wallets = new Set<string>();
  const receipts = new Set<string>();
  const queues: Order[][] = [[], [], [], []];
  const permits = [0, 0, 0];
  let first = 0;
  let committed = 0;
  let ordinaryPrepaid = 0;
  let nominations1 = 0;
  let nominations2 = 0;
  const allowances = card.accounts.map((a) => {
    unique(accounts, a.accountId.toLowerCase());
    unique(wallets, a.wallet.toLowerCase());
    if (a.receipt) unique(receipts, a.receipt.id);
    check(a.deliveryAddress.trim(), 'Missing delivery destination');
    instant(a.flexibleSince);
    const route = routes(a, card, price);
    first += route.first;
    committed += route.committed;
    ordinaryPrepaid += route.ordinaryPrepaid;
    nominations1 += a.creatorPhase1;
    nominations2 += a.creatorPhase2;
    for (const order of route.orders) queues[order.phase].push(order);
    route.direct.forEach((grant, i) => {
      permits[i] += grant;
    });
    return { accountId: a.accountId, direct: route.direct };
  });
  check(nominations1 <= 50 && nominations2 <= 200, 'Creator quota exceeded');
  return { first, committed, ordinaryPrepaid, queues, permits, allowances };
}

export function planCommittedCard(card: CardInput) {
  checkMint(card.mintAt);
  const price = unitPrice(card.unitPriceWei);
  const paid = count(card.editionLimit, 310) - 21;
  const { first, committed, ordinaryPrepaid, queues, permits, allowances } =
    collect(card, price);
  const phase0Budget = Math.min(Math.floor(paid / 2), paid - committed);
  check(first <= phase0Budget, 'Insufficient capacity for commitments');
  let inventory = paid;
  const phases = queues.map((queue, i) => {
    count(queue.reduce((n, row) => n + row.requested, 0));
    queue.sort(compareOrders);
    const deliveries = queue.map((row) => {
      const quantity = Math.min(inventory, row.requested);
      inventory -= quantity;
      const key = JSON.stringify([
        card.mintAt,
        row.accountId,
        row.phase,
        row.receiptId,
        row.deliveryAddress,
        quantity,
        card.unitPriceWei,
        ...(row.funding ? [row.funding, row.seniority, row.requested] : [])
      ]);
      return { ...row, quantity, key };
    });
    const direct = count(card.directMints[i]);
    check(
      direct <= inventory && (i === 3 || direct <= permits[i]),
      'Invalid confirmed direct count'
    );
    inventory -= direct;
    return { deliveries, direct, remaining: inventory };
  });
  return {
    mintAt: card.mintAt,
    phase0Budget,
    committed,
    ...(ordinaryPrepaid ? { ordinaryPrepaid } : {}),
    allowances,
    phases,
    price
  };
}

type TrialPlan = ReturnType<typeof planCommittedCard>;
type TrialOutcome = 'DELIVERED' | 'FAILED_FINAL';

/**
 * Recompute a whole statement, never apply a delta. A missing observation
 * remains pending. A rejected transaction alone is not a terminal failure.
 * Only a final, reconciled sellout can settle clipped prepaid copies.
 * The caller supplies that attestation and all funded delivery outcomes.
 */
export function reconcileCommittedCard(
  plan: TrialPlan,
  observations: readonly { key: string; outcome: TrialOutcome }[],
  options?: { final: boolean }
) {
  const settled = options?.final === true;
  const final = new Map<string, TrialOutcome>();
  for (const { key, outcome } of observations) {
    check(
      outcome === 'DELIVERED' || outcome === 'FAILED_FINAL',
      'Invalid delivery outcome'
    );
    check(
      !final.has(key) || final.get(key) === outcome,
      'Conflicting delivery outcomes'
    );
    final.set(key, outcome);
  }
  const statement = plan.phases.flatMap((phase) =>
    phase.deliveries
      .filter(
        (d) => d.quantity > 0 || (settled && d.funding === 'ORDINARY_PREPAID')
      )
      .map((d) => {
        const status =
          d.quantity === 0 ? 'UNFILLED' : (final.get(d.key) ?? 'PENDING');
        check(!settled || status !== 'PENDING', 'Unsettled delivery');
        if (d.quantity > 0) final.delete(d.key);
        const clipped =
          settled && d.funding === 'ORDINARY_PREPAID'
            ? d.requested - d.quantity
            : 0;
        const amount = BigInt(d.quantity) * plan.price;
        const prepaid = d.receiptId !== null;
        return {
          key: d.key,
          accountId: d.accountId,
          receiptId: d.receiptId,
          status,
          ...(d.funding ? { funding: d.funding, clipped } : {}),
          quantity: d.quantity,
          deliveredWei: status === 'DELIVERED' ? amount : BigInt(0),
          flexibleDebitWei:
            !prepaid && status === 'DELIVERED' ? amount : BigInt(0),
          simulatedCreditWei:
            BigInt(clipped) * plan.price +
            (prepaid && status === 'FAILED_FINAL' ? amount : BigInt(0))
        };
      })
  );
  check(!final.size, 'Unknown or unfilled delivery');
  return statement;
}
