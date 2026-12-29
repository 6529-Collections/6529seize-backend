import { randomUUID } from 'node:crypto';
import {
  committedRange,
  committedSchedule,
  commitmentCutoff
} from './schedule';
import { SubscriptionTrial } from './trial';
import type { TrialState, TrialStore } from './trial-store';

const start = Date.parse('2026-12-28T00:00:00Z');
const cutoff = Date.parse('2026-12-31T00:00:00Z');
const selection = { seasons: 1, quantity: 1 } as const;
const wallet = '0x' + 'b'.repeat(40);

function trialAt(now = start) {
  const states = new Map<string, TrialState>();
  const store: TrialStore = {
    async get(key) {
      return states.get(key) ?? null;
    },
    async compareAndSet(key, revision, next, deadline) {
      if (now >= deadline || (states.get(key)?.revision ?? null) !== revision)
        return false;
      states.set(key, next);
      return true;
    }
  };
  const service = new SubscriptionTrial(store, () => now);
  return {
    service,
    states,
    at: (ms: number) => {
      now = ms;
    }
  };
}

function confirm(quote_id: string) {
  return {
    ...selection,
    quote_id,
    accept_terms: true,
    idempotency_key: randomUUID()
  };
}

describe('committed trial', () => {
  it.each([
    [1, 39, '2027-03-31', '2546310000000000000'],
    [4, 157, '2027-12-31', '10250530000000000000'],
    [16, 626, '2030-12-30', '40871540000000000000']
  ] as const)(
    'freezes all %i seasons, dates and wei across DST',
    async (seasons, count, end, total) => {
      const { service } = trialAt();
      const { quote } = await service.preview(wallet, { seasons, quantity: 1 });
      expect(quote.first_mint_at).toBe('2027-01-01T15:40:00.000Z');
      expect(quote.last_mint_at).toBe(end + 'T15:40:00.000Z');
      expect(quote.card_count).toBe(count);
      expect(new Set(quote.mint_dates).size).toBe(count);
      expect(
        quote.mint_dates.every(
          (d) =>
            d.endsWith('T15:40:00.000Z') &&
            [1, 3, 5].includes(new Date(d).getUTCDay())
        )
      ).toBe(true);
      expect(quote.total_wei).toBe(total);
      expect(quote.cutoff_at).toBe(new Date(cutoff).toISOString());
      const receipt = await service.confirm(wallet, {
        ...confirm(quote.quote_id),
        seasons
      });
      expect(BigInt(receipt.remaining_wei) + BigInt(total)).toBe(
        BigInt('50000000000000000000')
      );
    }
  );

  it('rejects exactly at the exclusive cutoff, even for a fresh quote', async () => {
    const { service, at } = trialAt(cutoff - 1);
    const { quote } = await service.preview(wallet, selection);
    expect(quote.expires_at).toBe(quote.cutoff_at);
    at(cutoff);
    await expect(
      service.confirm(wallet, confirm(quote.quote_id))
    ).rejects.toThrow('Refresh');
    const next = await service.preview(wallet, selection);
    expect(next.quote.first_mint_at).toBe('2027-01-04T15:40:00.000Z');
    expect(next.commitment).toBeUndefined();
  });

  it('bounds rolling terms at month ends, including leap dates', () => {
    const dates = committedSchedule(Date.parse('2028-01-29'), 1);
    expect(dates[0]).toBe('2028-01-31T15:40:00.000Z');
    expect(dates[dates.length - 1]).toBe('2028-04-28T15:40:00.000Z');
    expect(
      dates.every((date) => commitmentCutoff(date) > Date.parse('2028-01-29'))
    ).toBe(true);
    expect(() => committedSchedule(start, 17)).toThrow('seasons');
  });

  it('rejects stale, substituted, evicted and nonconsensual confirmations', async () => {
    const { service, at, states } = trialAt();
    const { quote } = await service.preview(wallet, selection);
    const request = confirm(quote.quote_id);
    const other = '0x' + 'a'.repeat(40);
    await service.preview(other, selection);
    await expect(service.confirm(other, request)).rejects.toThrow('Refresh');
    await expect(
      service.confirm(wallet, { ...request, quantity: 2 })
    ).rejects.toThrow('Refresh');
    await expect(
      service.confirm(wallet, { ...request, seasons: 4 })
    ).rejects.toThrow('Refresh');
    await expect(
      service.confirm(wallet, { ...request, accept_terms: false })
    ).rejects.toThrow('accept');
    at(start + 600_000);
    await expect(service.confirm(wallet, request)).rejects.toThrow('Refresh');
    const fresh = await service.preview(wallet, selection);
    states.clear();
    await service.preview(wallet, selection);
    await expect(
      service.confirm(wallet, confirm(fresh.quote.quote_id))
    ).rejects.toThrow('Refresh');
  });

  it('quotes the exact named season and requires a fresh choice after the last cutoff', async () => {
    const last = Date.parse('2027-03-30T00:00:00Z');
    const { service, at } = trialAt(last - 1);
    const chosen = { season_number: 18, quantity: 1 };
    const { quote } = await service.preview(wallet, chosen);
    expect(quote).toMatchObject({
      current_season: 18,
      remaining_cards: 1,
      card_count: 1,
      first_mint_at: '2027-03-31T15:40:00.000Z',
      priority: false
    });
    expect(() => committedRange(last - 1, { season_number: 19 })).toThrow(
      'unavailable'
    );
    at(last);
    await expect(
      service.confirm(wallet, {
        ...chosen,
        quote_id: quote.quote_id,
        idempotency_key: randomUUID(),
        accept_terms: true
      })
    ).rejects.toThrow('Refresh');
    await expect(service.preview(wallet, chosen)).rejects.toThrow(
      'unavailable'
    );
    const next = await service.preview(wallet, {
      season_number: 19,
      quantity: 1
    });
    expect(next.quote).toMatchObject({
      current_season: 18,
      remaining_cards: 0,
      season_number: 19,
      first_mint_at: '2027-04-02T15:40:00.000Z',
      last_mint_at: '2027-06-30T15:40:00.000Z'
    });
    expect(
      committedRange(Date.parse('2027-04-01'), { season_number: 19 })
        .current_season
    ).toBe(19);
  });

  it('sizes counts against the full rolling horizon and accepts all sixteen rolling terms', () => {
    const starts = [
      [start, 626, 39, 39, 78],
      [cutoff, 627, 38, 39, 78],
      [Date.parse('2027-02-08'), 626, 22, 38, 78],
      [Date.parse('2027-06-28'), 626, 1, 40, 79]
    ];
    for (const [now, max, remaining, one, two] of starts) {
      const range = committedRange(now, { cards: max });
      expect(range).toMatchObject({
        max_cards: max,
        remaining_cards: remaining
      });
      expect(range.mint_dates).toHaveLength(max);
      expect(() => committedRange(now, { cards: max + 1 })).toThrow('cards');
      expect(committedSchedule(now, 1)).toHaveLength(one);
      expect(committedSchedule(now, 2)).toHaveLength(two);
      for (let n = 1; n <= 16; n++) {
        const dates = committedSchedule(now, n);
        expect(dates).toEqual(range.mint_dates.slice(0, dates.length));
        expect(dates.length).toBeGreaterThanOrEqual(n * 37);
      }
    }
    for (const invalid of [
      {},
      { cards: 0 },
      { cards: 1.2 },
      { cards: 1, seasons: 1 },
      { season_number: 18, seasons: 4 },
      { seasons: NaN }
    ])
      expect(() => committedRange(start, invalid)).toThrow();
  });

  it.each([1, 38, 39, 40])(
    'determines priority per copy from %i distinct dates at confirmation',
    async (cards) => {
      const { service } = trialAt();
      const choice = { cards, quantity: 2 };
      const { quote } = await service.preview(wallet, choice);
      expect(quote.priority).toBe(cards >= 39);
      expect(quote.card_count).toBe(cards);
      expect(quote.total_wei).toBe(
        (BigInt(cards * 2) * BigInt('65290000000000000')).toString()
      );
      const request = {
        ...choice,
        quote_id: quote.quote_id,
        idempotency_key: randomUUID(),
        accept_terms: true
      };
      const receipt = await service.confirm(wallet, request);
      expect(receipt.quote).toEqual(quote);
      expect((await service.preview(wallet, selection)).commitment).toEqual(
        receipt
      );
      await expect(
        service.confirm(wallet, { ...request, cards: cards + 1 })
      ).rejects.toThrow('Refresh');
    }
  );

  it('binds the selector even when three ranges have identical dates and prices', async () => {
    const { service } = trialAt();
    const { quote } = await service.preview(wallet, { cards: 39, quantity: 1 });
    const request = {
      quote_id: quote.quote_id,
      idempotency_key: randomUUID(),
      quantity: 1,
      accept_terms: true
    };
    for (const choice of [{ season_number: 18 }, { seasons: 1 }]) {
      const other = await service.preview(wallet, { ...choice, quantity: 1 });
      expect(other.quote.mint_dates).toEqual(quote.mint_dates);
      expect(other.quote.quote_id).not.toBe(quote.quote_id);
      await expect(
        service.confirm(wallet, { ...request, ...choice })
      ).rejects.toThrow('Refresh');
    }
    await service.confirm(wallet, { ...request, cards: 39 });
    await expect(
      service.confirm(wallet, { ...request, seasons: 1 })
    ).rejects.toThrow('Refresh');
  });

  it('never consults trial credit for a flexible estimate and rejects payment against that estimate', async () => {
    const noStore = { get: jest.fn(), compareAndSet: jest.fn() };
    const reader = new SubscriptionTrial(noStore, () => start);
    const choice = { cards: 39, quantity: 999 };
    const flex = await reader.preview(wallet, { ...choice, plan: 'FLEXIBLE' });
    expect(noStore.get).not.toHaveBeenCalled();
    expect(noStore.compareAndSet).not.toHaveBeenCalled();
    expect(flex.quote).toMatchObject({
      plan: 'FLEXIBLE',
      priority: false,
      status: 'PREVIEW_ONLY'
    });
    const { service } = trialAt();
    const firm = await service.preview(wallet, choice);
    expect(firm.quote.total_wei).toBe(flex.quote.total_wei);
    expect(firm.quote.mint_dates).toEqual(flex.quote.mint_dates);
    expect(firm.quote.status).toBe('INSUFFICIENT_BALANCE');
    const affordable = await service.preview(wallet, {
      ...selection,
      plan: 'FLEXIBLE'
    });
    await expect(
      service.confirm(wallet, confirm(affordable.quote.quote_id))
    ).rejects.toThrow('Refresh');
  });

  it('recovers an earlier seasonal receipt without rewriting it and drops it on expiry', async () => {
    const { service, states, at } = trialAt();
    const { quote } = await service.preview(wallet, selection);
    const request = confirm(quote.quote_id);
    const prior = await service.confirm(wallet, request);
    for (const key of [
      'plan',
      'priority',
      'max_cards',
      'remaining_cards',
      'current_season'
    ] as const)
      delete prior.quote[key];
    const original = structuredClone(states.get(wallet));
    const view = await service.preview(wallet, { cards: 38, quantity: 1 });
    expect(view.commitment).toEqual(prior);
    expect(view.quote.status).toBe('ALREADY_COMMITTED');
    expect(await service.confirm(wallet, request)).toEqual(prior);
    expect(states.get(wallet)).toEqual(original);
    at(Date.parse(prior.expires_at));
    await expect(service.confirm(wallet, request)).rejects.toThrow('Refresh');
  });

  it('never partially funds an unaffordable term', async () => {
    const { service } = trialAt();
    const { quote } = await service.preview(wallet, {
      seasons: 16,
      quantity: 2
    });
    expect(quote.status).toBe('INSUFFICIENT_BALANCE');
    await expect(
      service.confirm(wallet, {
        ...confirm(quote.quote_id),
        seasons: 16,
        quantity: 2
      })
    ).rejects.toThrow('Refresh');
    const next = await service.preview(wallet, selection);
    expect(next.available_wei).toBe('50000000000000000000');
    expect(next.commitment).toBeUndefined();
  });
});
