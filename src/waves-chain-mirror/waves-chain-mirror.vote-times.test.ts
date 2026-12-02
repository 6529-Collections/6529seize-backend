import { chainId } from '@/tests/fixtures/waves-chain-mirror.fixture';
import {
  MAX_VOTE_TIME_WAITS,
  retryIdsJson,
  retryIdsOf,
  VOTE_TIME_RETRIES,
  voteTimeWaitsOf
} from './waves-chain-mirror.db';
import {
  nextVoteTimeWait,
  VoteTimeWaits
} from './waves-chain-mirror.vote-times';

const D1 = chainId('d1');
const D2 = chainId('d2');
const D3 = chainId('d3');

describe('nextVoteTimeWait', () => {
  it('counts plans at full height that leave the same count waiting, up to the limit', () => {
    expect(VOTE_TIME_RETRIES).toBe(3);
    // An incremental plan finds it waiting: no retry counted yet.
    let wait = nextVoteTimeWait(undefined, 2, false);
    expect(wait).toEqual({ retries: 0, waiting: 2 });
    for (const retries of [1, 2, 3, 3]) {
      wait = nextVoteTimeWait(wait!, 2, true);
      expect(wait).toEqual({ retries, waiting: 2 });
    }
    // An incremental plan at the same count leaves the count as it is.
    expect(nextVoteTimeWait(wait!, 2, false)).toEqual({
      retries: 3,
      waiting: 2
    });
    // A full pass that finds it waiting counts as one.
    expect(nextVoteTimeWait(undefined, 1, true)).toEqual({
      retries: 1,
      waiting: 1
    });
  });

  it('starts again when the count changes, and has no record once none wait', () => {
    const stuck = { retries: 3, waiting: 2 };
    expect(nextVoteTimeWait(stuck, 3, false)).toEqual({
      retries: 0,
      waiting: 3
    });
    expect(nextVoteTimeWait(stuck, 1, true)).toEqual({
      retries: 1,
      waiting: 1
    });
    expect(nextVoteTimeWait(stuck, 0, true)).toBeNull();
    expect(nextVoteTimeWait(undefined, 0, false)).toBeNull();
  });
});

describe('VoteTimeWaits', () => {
  it('retries those below the limit, and names one stuck only in the run it got stuck', () => {
    const waits = new VoteTimeWaits({
      [D1]: { retries: 2, waiting: 1 },
      [D2]: { retries: 3, waiting: 4 },
      [D3]: { retries: 1, waiting: 5 }
    });
    waits.planned(D1, 1, true);
    waits.planned(D2, 4, true);
    waits.planned(D3, 0, true);
    const outcome = waits.outcome();
    expect(outcome).toEqual({
      waits: {
        [D1]: { retries: 3, waiting: 1 },
        [D2]: { retries: 3, waiting: 4 }
      },
      retryIds: [],
      stuck: [{ decisionId: D1, waiting: 1 }],
      stuckCount: 2,
      left: 0
    });
    // Next run, D1 at the same count: stuck, named no more.
    const next = new VoteTimeWaits(outcome.waits);
    next.planned(D1, 1, false);
    expect(next.outcome()).toMatchObject({ stuck: [], stuckCount: 2 });
  });

  it('keeps stored records first and at most the limit; one left out is not retried', () => {
    const stored = Object.fromEntries(
      Array.from({ length: MAX_VOTE_TIME_WAITS }, (_, i) => [
        chainId(`s${i}`),
        { retries: 3, waiting: 1 }
      ])
    );
    const waits = new VoteTimeWaits(stored);
    // A stored one planned again keeps its place; a new one goes after.
    waits.planned(chainId('s0'), 1, false);
    waits.planned(D1, 2, false);
    const outcome = waits.outcome();
    expect(Object.keys(outcome.waits)).toEqual(Object.keys(stored));
    expect(outcome.retryIds).toEqual([]);
    expect(outcome.left).toBe(1);
    expect(outcome.stuck).toEqual([]);
  });
});

describe('retry_ids with vote time waits', () => {
  const state = {
    retryIds: [D1, D2],
    voteTimeWaits: {
      [D2]: { retries: 1, waiting: 4 },
      [D3]: { retries: 3, waiting: 2 }
    }
  };

  it('saves the ids, then one object of the waits, which a reader of the ids alone leaves out', () => {
    const json = retryIdsJson(state);
    expect(JSON.parse(json)).toEqual([
      D1,
      D2,
      { voteTimeWaits: state.voteTimeWaits }
    ]);
    // A reader that keeps only the strings (as before the waits were kept).
    expect(retryIdsOf(json)).toEqual([D1, D2]);
    expect(voteTimeWaitsOf(json)).toEqual(state.voteTimeWaits);
    // With no waits, as before.
    expect(retryIdsJson({ retryIds: [D1], voteTimeWaits: {} })).toBe(
      JSON.stringify([D1])
    );
  });

  it('reads a column written before the waits were kept as none', () => {
    for (const old of [JSON.stringify([D1, D2]), '[]', null, undefined]) {
      expect(voteTimeWaitsOf(old)).toEqual({});
    }
    expect(retryIdsOf(JSON.stringify([D1, D2]))).toEqual([D1, D2]);
    expect(voteTimeWaitsOf('not json')).toEqual({});
    expect(retryIdsOf('not json')).toEqual([]);
  });

  it('leaves out a malformed wait, and reads retries past the limit as the limit', () => {
    const json = JSON.stringify([
      D1,
      {
        voteTimeWaits: {
          [D1]: { retries: 7, waiting: 2 },
          [D2]: { retries: -1, waiting: 2 },
          [D3]: { retries: 1, waiting: 0 },
          bad: 'x',
          half: { retries: 1 }
        }
      }
    ]);
    expect(voteTimeWaitsOf(json)).toEqual({
      [D1]: { retries: VOTE_TIME_RETRIES, waiting: 2 }
    });
    expect(voteTimeWaitsOf(JSON.stringify([{ voteTimeWaits: [] }]))).toEqual(
      {}
    );
  });

  it('keeps at most the limit of each', () => {
    const many = Array.from({ length: MAX_VOTE_TIME_WAITS + 5 }, (_, i) =>
      chainId(`m${i}`)
    );
    const json = retryIdsJson({
      retryIds: many,
      voteTimeWaits: Object.fromEntries(
        many.map((id) => [id, { retries: 1, waiting: 1 }])
      )
    });
    expect(retryIdsOf(json)).toHaveLength(MAX_VOTE_TIME_WAITS);
    expect(Object.keys(voteTimeWaitsOf(json))).toEqual(
      many.slice(0, MAX_VOTE_TIME_WAITS)
    );
    // Well under the TEXT column's 65,535 bytes.
    expect(Buffer.byteLength(json)).toBeLessThan(40_000);
  });
});
