import {
  MAX_VOTE_TIME_WAITS,
  VOTE_TIME_RETRIES,
  VoteTimeWait
} from './waves-chain-mirror.db';

/**
 * Votes waiting for their block's time (votes.ts: `vote_without_time`).
 *
 * A vote 6529.io has no row of is written with its block's time. A run
 * looks times up only for votes set above the index height of the run
 * before, so a vote below it (its voter mapped after it was cast, or its
 * time not found in the run that first read it) waits. A decision planned
 * every run (a live one) is never planned by the full pass, so only a retry,
 * which looks every vote's time up, writes such a vote.
 *
 * So a decision whose plan leaves votes waiting is retried next run, not as
 * a failure, until a plan that looked every time up leaves the same count
 * waiting VOTE_TIME_RETRIES times. Then it is stuck: logged once and not
 * retried while that count stays. Its record goes once it waits no longer;
 * a different count starts the retries again (new votes wait that no full
 * lookup has seen, or the last lookup found times). Only a change in what
 * waits restarts them, so a decision where nothing changes is retried at
 * most VOTE_TIME_RETRIES times.
 */

/**
 * A decision's record after a plan that left `waiting` votes waiting for
 * their block's time: null when none waits. `fullHeight`: the plan looked
 * every vote's time up (from height 0).
 */
export function nextVoteTimeWait(
  previous: VoteTimeWait | undefined,
  waiting: number,
  fullHeight: boolean
): VoteTimeWait | null {
  if (waiting <= 0) return null;
  const kept = previous?.waiting === waiting ? previous.retries : 0;
  return {
    retries: Math.min(VOTE_TIME_RETRIES, kept + (fullHeight ? 1 : 0)),
    waiting
  };
}

export interface VoteTimeOutcome {
  /** The records to keep, at most MAX_VOTE_TIME_WAITS, oldest first. */
  readonly waits: Record<string, VoteTimeWait>;
  /** Decisions to retry next run: their times looked up from height 0. */
  readonly retryIds: string[];
  /** Decisions that became stuck this run, each with its count. */
  readonly stuck: { readonly decisionId: string; readonly waiting: number }[];
  /** Decisions kept as stuck, this run's among them. */
  readonly stuckCount: number;
  /** Decisions left out: past MAX_VOTE_TIME_WAITS, not retried. */
  readonly left: number;
}

/** A write run's vote time waits: those stored, and the run's plans. */
export class VoteTimeWaits {
  private readonly waits: Map<string, VoteTimeWait>;
  private readonly stored: Readonly<Record<string, VoteTimeWait>>;

  constructor(stored: Readonly<Record<string, VoteTimeWait>>) {
    this.stored = stored;
    // A stored record keeps its place; a new one goes after them.
    this.waits = new Map(Object.entries(stored));
  }

  /** A decision planned (or skipped): `waiting` 0 when none waits. */
  planned(decisionId: string, waiting: number, fullHeight: boolean): void {
    const next = nextVoteTimeWait(
      this.waits.get(decisionId),
      waiting,
      fullHeight
    );
    if (next) this.waits.set(decisionId, next);
    else this.waits.delete(decisionId);
  }

  outcome(): VoteTimeOutcome {
    const all = Array.from(this.waits);
    const kept = all.slice(0, MAX_VOTE_TIME_WAITS);
    const stuck = kept
      .filter(
        ([id, w]) =>
          w.retries >= VOTE_TIME_RETRIES &&
          (this.stored[id]?.retries ?? 0) < VOTE_TIME_RETRIES
      )
      .map(([decisionId, w]) => ({ decisionId, waiting: w.waiting }));
    return {
      waits: Object.fromEntries(kept),
      retryIds: kept
        .filter(([, w]) => w.retries < VOTE_TIME_RETRIES)
        .map(([id]) => id),
      stuck,
      stuckCount: kept.filter(([, w]) => w.retries >= VOTE_TIME_RETRIES).length,
      left: all.length - kept.length
    };
  }
}
