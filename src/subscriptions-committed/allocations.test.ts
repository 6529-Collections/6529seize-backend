import { SubscriptionTrial } from './trial';
import type { TrialState } from './trial-store';
import { ApiCommittedSubscriptionQuoteStatusEnum } from '@/api/generated/models/ApiCommittedSubscriptionQuote';
import type { ApiCommittedSubscriptionReceipt as Receipt } from '@/api/generated/models/ApiCommittedSubscriptionReceipt';
import * as fc from 'fast-check';
import {
  CardAccount,
  planCommittedCard,
  projectCommittedTerm,
  reconcileCommittedCard,
  remainingFlexible
} from './allocations';
import { committedSchedule, commitmentCutoff } from './schedule';

const price = BigInt('65290000000000000');
const first = '2027-01-01T15:40:00.000Z';
const confirmed = '2026-12-30T20:00:00.000Z';
const cutoff = '2026-12-31T00:00:00.000Z';
const wei = (n: number) => (price * BigInt(n)).toString();

// Deliberately permit larger test credit than the 50 ETH staging sandbox.
// The integration case below confirms a real trial quote instead.
function receipt(
  wallet: string,
  quantity = 1,
  seasons: 1 | 4 | 16 = 1,
  confirmedAt = confirmed
): Receipt {
  const start = Date.parse(confirmedAt);
  const dates = committedSchedule(start, seasons);
  return {
    id: 'trial-' + wallet,
    wallet,
    confirmed_at: confirmedAt,
    simulation: true,
    remaining_wei: wei(200),
    expires_at: new Date(start + 86_400_000).toISOString(),
    quote: {
      quote_id: 'quote-' + wallet,
      seasons,
      quantity,
      card_count: dates.length,
      first_mint_at: dates[0],
      last_mint_at: dates[dates.length - 1],
      cutoff_at: new Date(commitmentCutoff(dates[0])).toISOString(),
      expires_at: new Date(start + 600_000).toISOString(),
      price_wei: wei(1),
      total_wei: wei(quantity * dates.length),
      status: ApiCommittedSubscriptionQuoteStatusEnum.Available,
      mint_dates: dates
    }
  };
}
function account(id: string, updates: Partial<CardAccount> = {}): CardAccount {
  return {
    accountId: id,
    wallet: id,
    deliveryAddress: id,
    basePhase: null,
    baseQuantity: 0,
    seasonSets: 0,
    creatorPhase1: 0,
    creatorPhase2: 0,
    flexible: 0,
    flexibleSince: confirmed,
    flexibleWei: wei(200),
    ...updates
  };
}
function card(accounts: CardAccount[]) {
  return {
    mintAt: first,
    editionLimit: 310,
    unitPriceWei: wei(1),
    accounts,
    directMints: [0, 0, 0, 0] as const
  };
}
function deliveryTrace(plan: ReturnType<typeof planCommittedCard>) {
  return plan.phases.flatMap((p) =>
    p.deliveries
      .filter((o) => o.quantity)
      .map((o) => [
        o.phase,
        o.accountId,
        o.receiptId ? 'committed' : 'flex',
        o.quantity
      ])
  );
}

describe('trial projection', () => {
  it('applies exactly once to each quoted mint, never to the surrounding flex releases', () => {
    const r = receipt('a', 2);
    const term = projectCommittedTerm(r);
    expect(term.total_copies).toBe(2 * r.quote.card_count);
    expect(term.prepaid_wei).toBe(wei(term.total_copies));
    expect(term.first_mint_at).toBe(first);
    expect(remainingFlexible(1, 2)).toBe(0);
    const input = card([account('a', { receipt: r, flexible: 1 })]);
    for (const mintAt of r.quote.mint_dates) {
      expect(deliveryTrace(planCommittedCard({ ...input, mintAt }))).toEqual([
        [1, 'a', 'committed', 2]
      ]);
    }
    expect(
      deliveryTrace(
        planCommittedCard({ ...input, mintAt: '2027-04-02T15:40:00.000Z' })
      )
    ).toEqual([[3, 'a', 'flex', 1]]);
    expect(input.accounts[0].flexible).toBe(1);
    expect(() =>
      planCommittedCard({ ...input, mintAt: '2026-12-30T15:40:00.000Z' })
    ).toThrow('Invalid mint date');
  });
  it('rejects late or unavailable confirmations, date duplication and inaccurate totals', () => {
    const r = receipt('a');
    const q = r.quote;
    expect(commitmentCutoff(first)).toBe(Date.parse(cutoff));
    expect(() => projectCommittedTerm({ ...r, confirmed_at: cutoff })).toThrow(
      'cutoff'
    );
    expect(() =>
      projectCommittedTerm({ ...r, confirmed_at: q.expires_at })
    ).toThrow('Expired quote');
    expect(() =>
      projectCommittedTerm({
        ...r,
        quote: { ...q, price_wei: (BigInt(1) << BigInt(96)).toString() }
      })
    ).toThrow('unit price');
    expect(() => projectCommittedTerm({ ...r, simulation: false })).toThrow(
      'trial'
    );
    expect(() =>
      projectCommittedTerm({
        ...r,
        quote: {
          ...q,
          status: ApiCommittedSubscriptionQuoteStatusEnum.InsufficientBalance
        }
      })
    ).toThrow('trial');
    expect(() =>
      projectCommittedTerm({
        ...r,
        quote: { ...q, total_wei: String(BigInt(q.total_wei) - BigInt(1)) }
      })
    ).toThrow('prepaid total');
    expect(() =>
      projectCommittedTerm({
        ...r,
        quote: { ...q, mint_dates: [first, first, ...q.mint_dates.slice(2)] }
      })
    ).toThrow('calendar dates');
    expect(() =>
      planCommittedCard(card([account('b', { receipt: r })]))
    ).toThrow('Wrong trial owner');
    expect(() => planCommittedCard(card([account('b'), account('B')]))).toThrow(
      'duplicate'
    );
  });
});

describe('trial card allocation', () => {
  it('protects commitments even if every Phase 0 spot sells', () => {
    const a = account('a', { receipt: receipt('a', 230), flexible: 1 });
    const holders = Array.from({ length: 59 }, (_, i) =>
      account('s' + i, { basePhase: 0, baseQuantity: 1 })
    );
    const input = card([a, ...holders]);
    const plan = planCommittedCard({ ...input, directMints: [59, 0, 0, 0] });
    expect(plan.phase0Budget).toBe(59);
    expect(plan.phases[1].remaining).toBe(0);
    expect(deliveryTrace(plan)).toEqual([[1, 'a', 'committed', 230]]);
    expect(() =>
      planCommittedCard(
        card([
          ...input.accounts,
          account('z', { basePhase: 0, baseQuantity: 1 })
        ])
      )
    ).toThrow('capacity');
    expect(() =>
      planCommittedCard({ ...input, directMints: [60, 0, 0, 0] })
    ).toThrow('direct');
  });
  it('orders commitments by last covered mint, then confirmation time, then ID', () => {
    const ordered = ['a', 'b', 'c', 'd'].map((id) =>
      account(id, { receipt: receipt(id, 1, id === 'd' ? 4 : 1) })
    );
    ordered[2].receipt!.confirmed_at = '2026-12-30T19:59:00.000Z';
    const plan = planCommittedCard(card(ordered.reverse()));
    expect(plan.phases[1].deliveries.map((d) => d.accountId)).toEqual([
      'd',
      'c',
      'a',
      'b'
    ]);
  });

  it('prioritizes a later last mint even when the overlapping term is shorter and newer', () => {
    const year = receipt('a', 1, 4);
    const autumn = '2027-10-29T20:00:00.000Z';
    const season = receipt('b', 1, 1, autumn);
    const laterYear = receipt('c', 1, 4, autumn);
    const mintAt = '2027-11-01T15:40:00.000Z';
    expect(year.quote.last_mint_at).toBe('2027-12-31T15:40:00.000Z');
    expect(season.quote.first_mint_at).toBe(mintAt);
    expect(season.quote.last_mint_at).toBe('2028-01-31T15:40:00.000Z');
    const accounts = [year, season, laterYear].map((r) =>
      account(r.wallet, { receipt: r })
    );
    const plan = planCommittedCard({ ...card(accounts), mintAt });
    expect(plan.phases[1].deliveries.map((d) => d.accountId)).toEqual([
      'c',
      'b',
      'a'
    ]);
  });

  it('rejects a phase count wider than the V3 delivery field', () => {
    const maximum = 0xffffffff;
    const a = account('a', { flexible: maximum, flexibleWei: wei(maximum) });
    expect(planCommittedCard(card([a])).phases[3].deliveries[0].quantity).toBe(
      289
    );
    expect(() =>
      planCommittedCard(card([a, account('b', { flexible: 1 })]))
    ).toThrow('copy count');
  });
  it('debits an accelerated P2 base exactly once and retains additive creator spots', () => {
    const plan = planCommittedCard(
      card([
        account('a', {
          receipt: receipt('a', 3),
          basePhase: 2,
          baseQuantity: 1,
          seasonSets: 2,
          flexible: 4,
          creatorPhase1: 1,
          creatorPhase2: 1
        })
      ])
    );
    expect(deliveryTrace(plan)).toEqual([
      [1, 'a', 'committed', 3],
      [1, 'a', 'flex', 1]
    ]);
    expect(plan.allowances[0].direct).toEqual([0, 0, 1]);
  });
  it('uses the Janus priority example, including partial final row and shared address', () => {
    const a = account('a', {
      basePhase: 0,
      baseQuantity: 1,
      seasonSets: 6,
      flexible: 10,
      receipt: receipt('a', 3),
      creatorPhase1: 1
    });
    const b = account('b', {
      receipt: receipt('b', 206, 16),
      flexible: 207,
      creatorPhase1: 1,
      creatorPhase2: 1
    });
    const c = account('c', {
      basePhase: 0,
      baseQuantity: 1,
      seasonSets: 20,
      flexible: 200,
      receipt: receipt('c', 10, 4),
      flexibleSince: '2026-12-11T10:00:00.000Z'
    });
    const d = account('d', {
      basePhase: 0,
      baseQuantity: 51,
      seasonSets: 80,
      flexible: 80,
      deliveryAddress: 'a'
    });
    const plan = planCommittedCard(card([d, c, b, a]));
    expect(plan.phase0Budget).toBe(70);
    expect(deliveryTrace(plan)).toEqual([
      [0, 'c', 'committed', 1],
      [0, 'a', 'committed', 1],
      [0, 'd', 'flex', 51],
      [1, 'b', 'committed', 206],
      [1, 'c', 'committed', 9],
      [1, 'a', 'committed', 2],
      [1, 'c', 'flex', 10],
      [1, 'a', 'flex', 4],
      [1, 'b', 'flex', 1],
      [1, 'd', 'flex', 4]
    ]);
    const last = plan.phases[1].deliveries.at(-1)!;
    expect(last.requested).toBe(29);
    expect(
      reconcileCommittedCard(plan, [
        { key: last.key, outcome: 'DELIVERED' }
      ]).at(-1)
    ).toMatchObject({ accountId: 'd', flexibleDebitWei: price * BigInt(4) });
    expect(deliveryTrace(planCommittedCard(card([a, b, c, d])))).toEqual(
      deliveryTrace(plan)
    );
  });
});

describe('trial settlement', () => {
  it('runs a trial quote and confirmation through a split delivery and terminal credit', async () => {
    let state: TrialState | null = null;
    const trial = new SubscriptionTrial(
      {
        async get() {
          return state;
        },
        async compareAndSet(_wallet, revision, next) {
          if ((state?.revision ?? null) !== revision) return false;
          state = next;
          return true;
        }
      },
      () => Date.parse(confirmed)
    );
    const { quote } = await trial.preview('a', { seasons: 1, quantity: 3 });
    const body = {
      quote_id: quote.quote_id,
      seasons: 1 as const,
      quantity: 3,
      accept_terms: true,
      idempotency_key: '74f59ba8-a3f7-48e2-88c1-39328c75677f'
    };
    const r = await trial.confirm('a', body);
    expect(await trial.confirm('a', body)).toEqual(r);
    expect(
      BigInt(r.remaining_wei) + BigInt(projectCommittedTerm(r).prepaid_wei)
    ).toBe(BigInt('50000000000000000000'));
    const snapshot = card([
      account('a', {
        receipt: r,
        basePhase: 0,
        baseQuantity: 1,
        flexible: 4,
        flexibleWei: r.remaining_wei
      })
    ]);
    const plan = planCommittedCard(snapshot);
    const [firstRow, secondRow, flex] = reconcileCommittedCard(plan, []);
    expect(firstRow.status).toBe('PENDING');
    expect(firstRow.simulatedCreditWei).toBe(BigInt(0));
    const events = [
      { key: firstRow.key, outcome: 'DELIVERED' },
      { key: secondRow.key, outcome: 'FAILED_FINAL' },
      { key: flex.key, outcome: 'DELIVERED' }
    ] as const;
    const result = reconcileCommittedCard(plan, [...events, ...events]);
    expect(result).toEqual(
      reconcileCommittedCard(planCommittedCard(snapshot), events)
    );
    expect(result[0]).toMatchObject({
      deliveredWei: price,
      flexibleDebitWei: BigInt(0)
    });
    expect(result[1]).toMatchObject({
      simulatedCreditWei: price * BigInt(2),
      deliveredWei: BigInt(0)
    });
    expect(result[2]).toMatchObject({
      deliveredWei: price,
      flexibleDebitWei: price
    });
    expect(() =>
      reconcileCommittedCard(plan, [
        ...events,
        { key: firstRow.key, outcome: 'FAILED_FINAL' }
      ])
    ).toThrow('Conflicting');
    expect(() =>
      reconcileCommittedCard(plan, [
        { key: 'different card', outcome: 'DELIVERED' }
      ])
    ).toThrow('Unknown');
    expect(
      (await trial.preview('a', { seasons: 1, quantity: 3 })).available_wei
    ).toBe(r.remaining_wei);
  });

  it('preserves funded flex orders, exact wei and capacity under clipping', () => {
    const order = fc.record({
      requested: fc.integer({ min: 0, max: 350 }),
      balance: fc.integer({ min: 1, max: 250 }),
      short: fc.boolean()
    });
    fc.assert(
      fc.property(
        fc.array(order, { minLength: 1, maxLength: 15 }),
        (requests) => {
          const accounts = requests.map(({ requested, balance, short }, i) =>
            account('w' + String(i).padStart(2, '0'), {
              flexible: requested,
              flexibleWei: (
                price * BigInt(balance) -
                BigInt(Number(short))
              ).toString()
            })
          );
          const rows = planCommittedCard(card(accounts)).phases[3];
          let remaining = 289;
          for (let i = 0; i < requests.length; i++) {
            const { balance, short, requested } = requests[i];
            const expected = Math.min(
              remaining,
              requested,
              balance - Number(short)
            );
            const row = rows.deliveries.find(
              (d) => d.accountId === accounts[i].accountId
            );
            expect(row?.quantity ?? 0).toBe(expected);
            remaining -= expected;
          }
          expect(rows.remaining).toBe(remaining);
        }
      ),
      { seed: 6529, numRuns: 256 }
    );
  });
});
