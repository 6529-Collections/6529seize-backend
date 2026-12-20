import type { LoggedVote } from '@/waves-chain-mirror/waves-chain-mirror.db';
import {
  projectWeights,
  votersSlice,
  voteTotals,
  WINDOW
} from './decision-tallies';

const principal = '0x' + 'a'.repeat(64);
const second = '0x' + 'b'.repeat(64);
const one = '0x' + 'c'.repeat(64);
const two = '0x' + 'd'.repeat(64);
const ids = new Map([
  [principal, 'alice'],
  [second, 'bob']
]);
const totals = new Map([
  [one, 11],
  [two, -8]
]);
function weight(entry_id: string, value: string) {
  return {
    entry_id,
    voter: principal,
    value,
    updated_height: 4,
    generation: 1
  };
}
const indexed = [weight(one, '8'), weight(two, '-8')];
function event(
  height: number,
  actor: string,
  before: number,
  after: number
): LoggedVote {
  return {
    height,
    seq: 0,
    origin: 'OPERATION',
    blockTime: height * 1000,
    actor,
    entryId: one,
    kind: 'VOTE',
    data: {
      oldValue: before,
      newValue: after,
      entryTotalAfter: height === 5 ? 11 : 8
    }
  };
}

it('uses the indexed state once and keeps both signs even when the net is zero', () => {
  const table = projectWeights(
    totals,
    indexed,
    [event(4, principal, 3, 8)],
    [event(5, second, 0, 3)],
    5,
    1,
    2
  );
  const rows = voteTotals(table, ids, []);
  expect(rows).toEqual([
    { profile_id: 'alice', votes: 0, credit_spent: 16 },
    { profile_id: 'bob', votes: 3, credit_spent: 3 }
  ]);
  const page = { offset: 0, limit: 1, direction: 'DESC' } as const;
  const first = votersSlice(rows, page);
  expect(first).toMatchObject({ data: [rows[1]], has_more: true });
  const last = votersSlice(rows, { ...page, offset: first.data.length });
  expect(last).toMatchObject({ data: [rows[0]], has_more: false });
  expect(votersSlice(rows, { ...page, direction: 'ASC' }).data).toEqual([
    rows[0]
  ]);
});

it('withdraws the changed key only and keeps the original winner credits', () => {
  const final = new Map([
    [one, 8],
    [two, -8]
  ]);
  const table = projectWeights(
    final,
    indexed,
    [],
    [event(5, second, 0, 3), event(6, second, 3, 0)],
    5,
    1,
    2
  );
  expect(
    voteTotals(table, ids, [
      { voter_profile_id: 'bob', value: -2, credit_spent: 2 }
    ])
  ).toEqual([
    { profile_id: 'alice', votes: 0, credit_spent: 16 },
    { profile_id: 'bob', votes: -2, credit_spent: 2 }
  ]);
  expect(() =>
    voteTotals(table, ids, [
      { voter_profile_id: 'bob', value: -2, credit_spent: 1 }
    ])
  ).toThrow();
});

it('discards a whole page on duplicate, oversized, missing, released or inconsistent evidence', () => {
  const fresh = event(5, second, 0, 3);
  for (const events of [
    [],
    [fresh, fresh],
    [{ ...fresh, data: { ...fresh.data, entryTotalAfter: 13 } }],
    [event(5, second, 2, 3)],
    [{ ...fresh, origin: 'RELEASE' as const }],
    [{ ...fresh, entryId: null }]
  ]) {
    expect(() =>
      projectWeights(totals, indexed, [], events, 5, 1, 2)
    ).toThrow();
  }
  expect(() =>
    projectWeights(totals, [...indexed, indexed[1]], [], [fresh], 5, 1, 2)
  ).toThrow();
  expect(() =>
    projectWeights(
      totals,
      Array.from({ length: WINDOW + 1 }, () => indexed[0]),
      [],
      [fresh],
      5,
      1,
      2
    )
  ).toThrow();
  expect(() =>
    projectWeights(
      totals,
      indexed,
      [event(4, principal, 1, 7)],
      [fresh],
      5,
      1,
      2
    )
  ).toThrow();
  expect(() => projectWeights(totals, indexed, [], [fresh], 5, 2, 2)).toThrow();
  const table = projectWeights(totals, indexed, [], [fresh], 5, 1, 2);
  expect(() => voteTotals(table, new Map(), [])).toThrow();
});
