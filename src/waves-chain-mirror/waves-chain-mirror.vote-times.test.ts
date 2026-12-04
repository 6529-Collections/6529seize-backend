import { chainId } from '@/tests/fixtures/waves-chain-mirror.fixture';
import {
  MAX_VOTE_TIME_WAITS,
  retryIdsJson,
  retryIdsOf,
  VOTE_TIME_RETRIES,
  VoteTimeWait,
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
  it('counts plans at full height that leave the same count waiting, up to the limit, and keeps the count it got stuck at', () => {
    expect(VOTE_TIME_RETRIES).toBe(3);
    // An incremental plan finds it waiting: no retry counted yet.
    let wait = nextVoteTimeWait(undefined, 2, false);
    expect(wait).toEqual({ retries: 0, waiting: 2 });
    for (const retries of [1, 2]) {
      wait = nextVoteTimeWait(wait!, 2, true);
      expect(wait).toEqual({ retries, waiting: 2 });
    }
    wait = nextVoteTimeWait(wait!, 2, true);
    expect(wait).toEqual({ retries: 3, waiting: 2, stuckAt: 2 });
    // Another plan at the same count, either way: as it is.
    expect(nextVoteTimeWait(wait!, 2, true)).toEqual(wait);
    expect(nextVoteTimeWait(wait!, 2, false)).toEqual(wait);
    // A full pass that finds it waiting counts as one.
    expect(nextVoteTimeWait(undefined, 1, true)).toEqual({
      retries: 1,
      waiting: 1
    });
  });

  it('starts again above the count it is stuck at, stays stuck at or below it, and has no record once none wait', () => {
    const stuck = { retries: 3, waiting: 2, stuckAt: 2 };
    // More: new votes wait that no full lookup has seen.
    const more = nextVoteTimeWait(stuck, 3, false)!;
    expect(more).toEqual({ retries: 0, waiting: 3, stuckAt: 2 });
    // Back to the count it is stuck at: stuck again, not started again.
    expect(nextVoteTimeWait(more, 2, true)).toEqual(stuck);
    // Fewer: the same stuck votes, fewer of them; stuck at the lower count.
    expect(nextVoteTimeWait(stuck, 1, false)).toEqual({
      retries: 3,
      waiting: 1,
      stuckAt: 1
    });
    // Stuck at the higher count after its retries: stuck at that one.
    let wait: ReturnType<typeof nextVoteTimeWait> = more;
    for (let i = 0; i < 3; i++) wait = nextVoteTimeWait(wait!, 3, true);
    expect(wait).toEqual({ retries: 3, waiting: 3, stuckAt: 3 });
    // Never stuck: a different count starts the retries again.
    expect(nextVoteTimeWait({ retries: 2, waiting: 4 }, 1, true)).toEqual({
      retries: 1,
      waiting: 1
    });
    expect(nextVoteTimeWait(stuck, 0, true)).toBeNull();
    expect(nextVoteTimeWait(undefined, 0, false)).toBeNull();
  });
});

describe('VoteTimeWaits', () => {
  const many = (prefix: string, wait: { retries: number; waiting: number }) =>
    Object.fromEntries(
      Array.from({ length: MAX_VOTE_TIME_WAITS }, (_, i) => [
        chainId(`${prefix}${i}`),
        wait.retries >= VOTE_TIME_RETRIES
          ? { ...wait, stuckAt: wait.waiting }
          : wait
      ])
    );

  it('retries those below the limit, names one stuck only in the run it got stuck, and puts it last', () => {
    const waits = new VoteTimeWaits({
      [D1]: { retries: 2, waiting: 1 },
      [D2]: { retries: 3, waiting: 4, stuckAt: 4 },
      [D3]: { retries: 1, waiting: 5 }
    });
    expect(waits.stuckIds()).toEqual([D2]);
    waits.planned(D1, 1, true);
    waits.planned(D2, 4, true);
    waits.planned(D3, 0, true);
    const outcome = waits.outcome(false);
    expect(outcome).toEqual({
      waits: {
        [D2]: { retries: 3, waiting: 4, stuckAt: 4 },
        [D1]: { retries: 3, waiting: 1, stuckAt: 1 }
      },
      retryIds: [],
      stuck: [{ decisionId: D1, waiting: 1 }],
      stuckCount: 2,
      dropped: 0,
      left: 0
    });
    // Oldest stuck first.
    expect(Object.keys(outcome.waits)).toEqual([D2, D1]);
    // Next run, D1 at the same count: stuck, named no more.
    const next = new VoteTimeWaits(outcome.waits);
    next.planned(D1, 1, false);
    expect(next.outcome(false)).toMatchObject({ stuck: [], stuckCount: 2 });
  });

  it('names the same stuck votes once: X, then X + 1, then X again', () => {
    let stored: Record<string, VoteTimeWait> = {
      [D1]: { retries: 3, waiting: 2, stuckAt: 2 }
    };
    const stuckNamed: unknown[] = [];
    for (const [waiting, fullHeight] of [
      [3, false],
      [2, true],
      [2, false]
    ] as const) {
      const waits = new VoteTimeWaits(stored);
      waits.planned(D1, waiting, fullHeight);
      const outcome = waits.outcome(false);
      stuckNamed.push(...outcome.stuck);
      stored = outcome.waits;
    }
    expect(stuckNamed).toEqual([]);
    expect(stored).toEqual({ [D1]: { retries: 3, waiting: 2, stuckAt: 2 } });
  });

  it('makes room past the most kept with the oldest stuck record a run did not plan, and otherwise turns the newest waiting decision away', () => {
    // Stuck decisions this run didn't plan: the oldest stuck goes.
    const stuck = many('s', { retries: 3, waiting: 1 });
    const room = new VoteTimeWaits(stuck);
    room.planned(D1, 2, false);
    const made = room.outcome(false);
    expect(Object.keys(made.waits)).toEqual([
      ...Object.keys(stuck).slice(1),
      D1
    ]);
    expect(made).toMatchObject({
      retryIds: [D1],
      stuckCount: MAX_VOTE_TIME_WAITS - 1,
      dropped: 1,
      left: 0
    });

    // Stuck decisions this run planned (live ones): kept, unless the run
    // starts a full pass, so a dropped one can't be back next run.
    const planned = () => {
      const waits = new VoteTimeWaits(stuck);
      for (const id of Object.keys(stuck)) waits.planned(id, 1, false);
      waits.planned(D1, 2, false);
      return waits;
    };
    const kept = planned().outcome(false);
    expect(Object.keys(kept.waits)).toEqual(Object.keys(stuck));
    expect(kept).toMatchObject({ retryIds: [], dropped: 0, left: 1 });
    const hourly = planned().outcome(true);
    expect(hourly.waits[chainId('s0')]).toBeUndefined();
    expect(hourly).toMatchObject({ retryIds: [D1], dropped: 1, left: 0 });

    // Decisions being retried: those stored keep their place; the newest
    // waiting one is turned away, and not retried.
    const retried = many('r', { retries: 1, waiting: 1 });
    const full = new VoteTimeWaits(retried);
    full.planned(D2, 1, false);
    full.planned(D1, 1, false);
    const turned = full.outcome(true);
    expect(Object.keys(turned.waits)).toEqual(Object.keys(retried));
    expect(turned.retryIds).not.toContain(D1);
    expect(turned).toMatchObject({ dropped: 0, left: 2 });
  });
});

describe('retry_ids with vote time waits', () => {
  const state = {
    retryIds: [D1, D2],
    voteTimeWaits: {
      [D2]: { retries: 1, waiting: 4, stuckAt: 2 },
      [D3]: { retries: 3, waiting: 2, stuckAt: 2 },
      [D1]: { retries: 0, waiting: 1 }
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
    // Read back as written, in the order written.
    const read = voteTimeWaitsOf(json);
    expect(read).toEqual(state.voteTimeWaits);
    expect(Object.keys(read)).toEqual([D2, D3, D1]);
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

  it('leaves out a malformed wait, reads retries past the limit as the limit, and keeps a stuck count only where it can hold', () => {
    const json = JSON.stringify([
      D1,
      {
        voteTimeWaits: {
          [D1]: { retries: 7, waiting: 2 },
          [D2]: { retries: -1, waiting: 2 },
          [D3]: { retries: 1, waiting: 0 },
          bad: 'x',
          half: { retries: 1 },
          // Stuck below what it waits: stuck at what it waits.
          low: { retries: 3, waiting: 5, stuckAt: 2 },
          // Not stuck, with a stuck count at or above what it waits, or
          // not a count: none kept.
          high: { retries: 1, waiting: 2, stuckAt: 2 },
          odd: { retries: 1, waiting: 2, stuckAt: 'x' }
        }
      }
    ]);
    expect(voteTimeWaitsOf(json)).toEqual({
      [D1]: { retries: VOTE_TIME_RETRIES, waiting: 2, stuckAt: 2 },
      low: { retries: 3, waiting: 5, stuckAt: 5 },
      high: { retries: 1, waiting: 2 },
      odd: { retries: 1, waiting: 2 }
    });
    expect(voteTimeWaitsOf(JSON.stringify([{ voteTimeWaits: [] }]))).toEqual(
      {}
    );
  });

  it('keeps at most the limit of each', () => {
    const many = Array.from({ length: MAX_VOTE_TIME_WAITS + 5 }, (_, i) =>
      chainId(`m${i}`)
    );
    // The largest a record gets: every count a safe integer's 16 digits.
    const big = Number.MAX_SAFE_INTEGER;
    const json = retryIdsJson({
      retryIds: many,
      voteTimeWaits: Object.fromEntries(
        many.map((id) => [id, { retries: 3, waiting: big, stuckAt: big }])
      )
    });
    expect(retryIdsOf(json)).toHaveLength(MAX_VOTE_TIME_WAITS);
    expect(Object.keys(voteTimeWaitsOf(json))).toEqual(
      many.slice(0, MAX_VOTE_TIME_WAITS)
    );
    // Under the TEXT column's 65,535 bytes.
    expect(Buffer.byteLength(json)).toBeLessThan(50_000);
  });
});
