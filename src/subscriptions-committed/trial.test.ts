import { randomUUID } from 'node:crypto';
import { committedSchedule, commitmentCutoff } from './schedule';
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
    expect(() => committedSchedule(start, 2)).toThrow('seasons');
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
