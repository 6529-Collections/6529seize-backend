import type { NFTFinalSubscription } from '@/api/generated/models/NFTFinalSubscription';
import { MEMES_CONTRACT } from '@/constants';
import {
  allocateSubscriptions,
  verifyCompletedQueues,
  shadowPrior,
  rankedQueue,
  queuePhases,
  usesSubscriptionQueues
} from './drop-forge.subscription-queue';
import type { PreparationResults } from './drop-forge.preparation.repository';

const address = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const row = (n: number, count: number): NFTFinalSubscription => ({
  id: n,
  contract: MEMES_CONTRACT,
  token_id: 595,
  consolidation_key: address(n),
  airdrop_address: address(n + 100),
  balance: 2,
  subscribed_count: count,
  subscribed_at: new Date(Date.UTC(2026, 2, n)).toISOString()
});
const gross = (n: number, amount: number) => ({ wallet: address(n), amount });
function rehearsal(rows: NFTFinalSubscription[]) {
  const cache: PreparationResults = {};
  const next = (index: number, entries: ReturnType<typeof gross>[]) => {
    const phase = queuePhases[index];
    const result = allocateSubscriptions(rows, phase, entries, cache, [
      { from_address: address(1), to_address: address(99) }
    ]);
    for (const { id, rank } of result.first)
      Object.assign(rows.find((r) => r.id === id)!, {
        phase,
        phase_position: rank
      });
    cache[phase] = {
      phase,
      queue: result.queue,
      airdrops: result.deliveries,
      airdrops_unconsolidated: result.deliveries,
      allowlists: result.direct
    };
    return result;
  };
  return { next, cache };
}

it('keeps one payment ceiling and exactly conserves paid orders and direct slots at each boundary', () => {
  for (const count of [1, 2, 5, 12, 67]) {
    for (const limit of [1, 2, 5, 12, 65]) {
      const payer = row(1, count);
      const { next, cache } = rehearsal([payer]);
      const p0 = next(0, [gross(1, limit)]);
      expect(p0.direct).toEqual(
        limit > count ? [gross(99, limit - count)] : []
      );
      const p1 = next(1, [gross(1, 3)]);
      next(2, []);
      next(3, []);
      const actual = rankedQueue(cache);
      expect(actual.reduce((sum, r) => sum + r.amount, 0)).toBe(count);
      expect(actual[0].amount).toBe(Math.min(limit, count));
      expect(p1.direct.reduce((sum, r) => sum + r.amount, 0)).toBe(
        3 - Math.min(3, Math.max(0, count - limit))
      );
      expect(
        rankedQueue(cache, 'Public').reduce((sum, r) => sum + r.amount, 0)
      ).toBe(Math.max(0, count - limit - 3));
      expect(payer).toMatchObject({
        phase: 'Phase 0',
        phase_position: 1,
        subscribed_count: count
      });
    }
  }
});

it('keeps an additive nomination when the earlier phase used the funded copy', () => {
  const { next } = rehearsal([row(1, 1)]);
  next(0, [gross(1, 1)]);
  expect(next(1, [gross(1, 20)])).toMatchObject({
    direct: [gross(99, 20)],
    deliveries: []
  });
});

it('orders ties independently of database and EMMA row order', () => {
  const a = row(1, 5),
    b = row(2, 1);
  b.subscribed_at = a.subscribed_at;
  const first = allocateSubscriptions(
    [a, b],
    'Phase 0',
    [gross(1, 2), gross(2, 1)],
    {},
    []
  );
  const second = allocateSubscriptions(
    [b, a],
    'Phase 0',
    [gross(2, 1), gross(1, 2)],
    {},
    []
  );
  expect(first).toEqual(second);
  expect(first.first.map((r) => r.rank)).toEqual([1, 2]);
});

it('rejects inconsistent snapshots, overlapping keys, repeated phases and unrepresentable redemption order', () => {
  const a = row(1, 5),
    b = row(2, 1);
  b.airdrop_address = a.airdrop_address;
  const { next } = rehearsal([a, b]);
  expect(() => next(1, [])).toThrow('in order');
  expect(() => next(0, [gross(1, 1), gross(1, 2)])).toThrow('duplicate');
  expect(() => next(0, [gross(1, 1.5)])).toThrow('Invalid');
  next(0, [gross(1, 1), gross(2, 1)]);
  expect(() => next(0, [])).toThrow('in order');
  expect(() => next(1, [gross(1, 2)])).toThrow('Interleaved');
  b.subscribed_count++;
  expect(() => next(1, [])).toThrow('snapshot changed');
  b.consolidation_key = a.consolidation_key;
  expect(() => next(1, [])).toThrow('Overlapping');
});

it('keeps historical mints and other collections on their original path', () => {
  expect(usesSubscriptionQueues(MEMES_CONTRACT, 594)).toBe(false);
  expect(usesSubscriptionQueues(MEMES_CONTRACT, 595)).toBe(true);
  expect(usesSubscriptionQueues(address(1), 595)).toBe(false);
});

it('revalidates the last slice, snapshot, and positions at freeze', () => {
  const payer = row(5, 4);
  const { next, cache } = rehearsal([payer]);
  next(0, [gross(5, 1)]);
  next(1, []);
  next(2, []);
  expect(() => verifyCompletedQueues([payer], cache)).toThrow('in order');
  next(3, []);
  verifyCompletedQueues([payer], cache);
  expect(rankedQueue(cache, 'phase 0')).toEqual(rankedQueue(cache, 'P0'));
  expect(rankedQueue(cache, 'public')).toEqual(rankedQueue(cache, 'Public'));
  expect(() => rankedQueue(cache, 'Phase 5')).toThrow('Unknown');
  for (const edit of [
    { airdrop_address: address(8) },
    { subscribed_count: 5 },
    { phase_position: 9 }
  ]) {
    expect(() =>
      verifyCompletedQueues([{ ...payer, ...edit }], cache)
    ).toThrow();
  }
  cache.Public!.airdrops_unconsolidated[0]!.amount--;
  expect(() => verifyCompletedQueues([payer], cache)).toThrow('Incomplete');
});

it('replays a different shadow roster without comparing legacy payer hashes', () => {
  const legacy = rehearsal([row(1, 3)]);
  const shadow = row(2, 5);
  const independent = rehearsal([shadow]);
  for (const [i, g] of Array.from(
    [[gross(1, 1), gross(2, 2)], [gross(2, 1)], [], []].entries()
  )) {
    const prior = shadowPrior([shadow], legacy.cache);
    const phase = queuePhases[i]!;
    const actual = allocateSubscriptions([shadow], phase, g, prior, [
      { from_address: address(1), to_address: address(99) }
    ]);
    const expected = independent.next(i, g);
    expect(actual).toEqual(expected);
    legacy.next(i, g).queue.shadowGross = g;
  }
  expect(rankedQueue(independent.cache, 'Public')[0]?.amount).toBe(2);
  expect(rankedQueue(legacy.cache, 'Public')[0]?.wallet).toBe(address(101));
});
