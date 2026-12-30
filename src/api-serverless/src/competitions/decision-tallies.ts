import type {
  CompetitionPageRequest,
  CompetitionVoter
} from '@/competitions/competition.types';
import type { LoggedVote } from '@/waves-chain-mirror/waves-chain-mirror.db';
import { integer, word } from '@/api/waves/wave-completed-display';
import type { VoteSnapshot } from './completed-entry-votes';

export const WINDOW = 500;

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unverified decision display');
}

export function amount(value: unknown) {
  const n = integer(value);
  check(n !== null);
  return n;
}

export interface Weight {
  entry_id: string;
  voter: string;
  value: string;
  generation: string | number;
  updated_height: number | string;
}

export interface FinalWeight {
  voter_profile_id: string;
  value: number | string;
  credit_spent: number | string;
}

export type Ballots = Map<string, Map<string, number>>;

function add(
  rows: Map<string, CompetitionVoter>,
  profile: string,
  votes: number,
  credits: number
) {
  const row = rows.get(profile);
  const net = amount((row?.votes ?? 0) + votes);
  const absolute = amount((row?.credit_spent ?? 0) + credits);
  // The decision sidebar computes both (absolute +/- net)/2.
  check(
    absolute >= Math.abs(net) &&
      Number.isSafeInteger(absolute + Math.abs(net)) &&
      (absolute - Math.abs(net)) % 2 === 0
  );
  rows.set(profile, {
    profile_id: profile,
    votes: net,
    credit_spent: absolute
  });
}

export function voteTotals(
  ballots: Ballots,
  profiles: ReadonlyMap<string, string>,
  winners: FinalWeight[]
) {
  const rows = new Map<string, CompetitionVoter>();
  for (const table of Array.from(ballots.values())) {
    for (const [principal, value] of Array.from(table)) {
      const profile = profiles.get(principal);
      check(profile && Number.isSafeInteger(value));
      if (value !== 0) add(rows, profile, value, Math.abs(value));
    }
  }
  for (const winner of winners) {
    const value = amount(winner.value);
    check(
      winner.voter_profile_id && amount(winner.credit_spent) === Math.abs(value)
    );
    add(rows, winner.voter_profile_id, value, Math.abs(value));
  }
  return Array.from(rows.values());
}

export function votersSlice(
  rows: CompetitionVoter[],
  { direction, offset, limit }: CompetitionPageRequest
) {
  const sign = direction === 'DESC' ? -1 : 1;
  const sorted = [...rows].sort(
    (a, b) =>
      sign * (a.votes - b.votes) ||
      a.profile_id.localeCompare(b.profile_id, 'en')
  );
  return {
    data: sorted.slice(offset, offset + limit),
    has_more: sorted.length > offset + limit,
    next_cursor: null
  };
}

// Each block contains one final state change per key. Verify continuity in
// reverse from the index for logged changes and forward for newer blocks.
export function projectWeights(
  totals: ReadonlyMap<string, number>,
  weights: Weight[],
  logged: LoggedVote[],
  branch: LoggedVote[],
  from: number,
  trustFrom: number,
  generation: number
) {
  check(weights.length <= WINDOW && logged.length + branch.length <= WINDOW);
  const table: Ballots = new Map();
  for (const key of Array.from(totals.keys())) table.set(key, new Map());
  for (const weight of weights) {
    const votes = table.get(weight.entry_id);
    const height = amount(weight.updated_height);
    const seen = amount(weight.generation);
    check(
      votes &&
        word(weight.voter) &&
        !votes.has(weight.voter) &&
        height >= 0 &&
        height < from &&
        seen >= trustFrom &&
        seen <= generation
    );
    votes.set(weight.voter, amount(weight.value));
  }
  const tail = new Map<string, number>();
  const keys = new Set<string>();
  const places = new Set<string>();
  function walk(edit: LoggedVote, reverse: boolean) {
    const { height, seq, actor, entryId, data, origin } = edit;
    check(
      word(actor) &&
        word(entryId) &&
        edit.kind === 'VOTE' &&
        (origin === 'OPERATION' || origin === 'SCAN' || origin === 'AMBIGUOUS')
    );
    const votes = table.get(entryId);
    const key = entryId + actor;
    const position = height + ':' + seq;
    const touched = height + ':' + key;
    check(
      votes &&
        Number.isSafeInteger(height) &&
        height > 0 &&
        height < from === reverse &&
        Number.isSafeInteger(seq) &&
        seq >= 0 &&
        !places.has(position) &&
        !keys.has(touched)
    );
    keys.add(touched);
    places.add(position);
    const old = amount(data.oldValue);
    const value = amount(data.newValue);
    check(
      old !== value &&
        integer(data.entryTotalAfter) !== null &&
        Number.isSafeInteger(edit.blockTime) &&
        edit.blockTime > 0
    );
    const current = votes.get(actor) ?? 0;
    if (reverse) {
      check((tail.get(key) ?? current) === value);
      tail.set(key, old);
    } else {
      check(current === old);
      votes.set(actor, value);
    }
  }
  for (const edit of [...logged].reverse()) walk(edit, true);
  for (const edit of branch) walk(edit, false);
  const lastTotals = new Map<string, number>();
  for (const event of [...logged, ...branch]) {
    check(event.entryId);
    lastTotals.set(event.entryId, amount(event.data.entryTotalAfter));
  }
  for (const [key, latest] of Array.from(lastTotals))
    check(latest === totals.get(key));
  for (const [key, votes] of Array.from(table)) {
    const total = Array.from(votes.values()).reduce(
      (sum, n) => sum + BigInt(n),
      BigInt(0)
    );
    check(total === BigInt(totals.get(key)!));
  }
  return table;
}

// Totals alone would miss equal and opposite substitutions. Independently
// check the complete anchor vote list from the existing public entry reader.
export function checkAnchor(
  table: Ballots,
  snapshot: VoteSnapshot,
  profiles: ReadonlyMap<string, string>
) {
  const expected = new Map(snapshot.votes.map((v) => [v.voter_id, v.vote]));
  const votes = table.get(snapshot.scope.entry);
  check(votes);
  for (const [principal, value] of Array.from(votes)) {
    if (value === 0) continue;
    const profile = profiles.get(principal);
    check(profile && expected.get(profile) === value);
    expected.delete(profile);
  }
  check(expected.size === 0);
}
