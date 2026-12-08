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
 * a failure, until plans that looked every time up leave the same count
 * waiting VOTE_TIME_RETRIES times. Then it is stuck at that count: logged
 * once, and not retried while it waits no more than that. A run that starts
 * a full pass plans each stuck one once more with every time looked up, as
 * the pass does every decision it reaches: at most one lookup each a full
 * pass, normally an hour. Its record goes once it waits no longer. More
 * waiting than it is stuck at starts the retries again (new votes wait that
 * no full lookup has seen); fewer is the same stuck votes, and it stays
 * stuck at the lower count.
 */

const isStuck = (wait: VoteTimeWait) => wait.retries >= VOTE_TIME_RETRIES;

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
  const lookup = fullHeight ? 1 : 0;
  const stuckAt = previous?.stuckAt;
  if (previous?.waiting === waiting) {
    return withStuckAt(
      Math.min(VOTE_TIME_RETRIES, previous.retries + lookup),
      waiting,
      stuckAt
    );
  }
  // No more than it is stuck at: the same stuck votes, or fewer of them.
  if (stuckAt !== undefined && waiting <= stuckAt) {
    return { retries: VOTE_TIME_RETRIES, waiting, stuckAt: waiting };
  }
  // New, or more waiting than it is stuck at: the retries start again.
  return withStuckAt(lookup, waiting, stuckAt);
}

/** Stuck at more than it was stuck at before: stuck at this count now. */
function withStuckAt(
  retries: number,
  waiting: number,
  stuckAt: number | undefined
): VoteTimeWait {
  if (retries >= VOTE_TIME_RETRIES && (stuckAt ?? 0) < waiting) {
    return { retries, waiting, stuckAt: waiting };
  }
  return stuckAt === undefined
    ? { retries, waiting }
    : { retries, waiting, stuckAt };
}

/** It became stuck at a count above any it was stuck at (one log line). */
function newlyStuck(
  previous: VoteTimeWait | undefined,
  next: VoteTimeWait
): boolean {
  return (
    isStuck(next) &&
    next.stuckAt !== undefined &&
    next.stuckAt > (previous?.stuckAt ?? 0)
  );
}

export interface VoteTimeOutcome {
  /** The records to keep, at most MAX_VOTE_TIME_WAITS, oldest stuck first. */
  readonly waits: Record<string, VoteTimeWait>;
  /** Decisions to retry next run: their times looked up from height 0. */
  readonly retryIds: string[];
  /** Decisions that became stuck this run, each with its count. */
  readonly stuck: { readonly decisionId: string; readonly waiting: number }[];
  /** Decisions kept as stuck, this run's among them. */
  readonly stuckCount: number;
  /** Stuck records dropped to make room for waiting decisions. */
  readonly dropped: number;
  /** Waiting decisions turned away for want of room: not retried. */
  readonly left: number;
}

/** A write run's vote time waits: those stored, and the run's plans. */
export class VoteTimeWaits {
  private readonly waits: Map<string, VoteTimeWait>;
  private readonly storedIds: ReadonlySet<string>;
  private readonly plannedIds = new Set<string>();

  constructor(private readonly stored: Readonly<Record<string, VoteTimeWait>>) {
    // A stored record keeps its place; a new one goes after them.
    this.waits = new Map(Object.entries(stored));
    this.storedIds = new Set(Object.keys(stored));
  }

  /**
   * The stored stuck decisions: a run that starts a full pass plans them
   * with every vote's time looked up.
   */
  stuckIds(): string[] {
    return Array.from(this.waits)
      .filter(([, wait]) => isStuck(wait))
      .map(([id]) => id);
  }

  /** A decision planned (or skipped): `waiting` 0 when none waits. */
  planned(decisionId: string, waiting: number, fullHeight: boolean): void {
    this.plannedIds.add(decisionId);
    const previous = this.waits.get(decisionId);
    const next = nextVoteTimeWait(previous, waiting, fullHeight);
    if (!next) {
      this.waits.delete(decisionId);
      return;
    }
    // Newly stuck: last in the order, so the oldest stuck come first.
    if (newlyStuck(previous, next)) this.waits.delete(decisionId);
    this.waits.set(decisionId, next);
  }

  /**
   * The records to keep. Past MAX_VOTE_TIME_WAITS, stuck records make room
   * first, oldest stuck first: one whose decision this run didn't plan (it
   * is planned again at most once a full pass), and, in a run that starts
   * a full pass, any. A stuck decision planned every run is dropped only
   * then, so it can't come back and be retried run after run. Then new
   * waiting decisions are turned away, newest first: those already stored
   * keep their place.
   */
  outcome(fullPassStarted: boolean): VoteTimeOutcome {
    const all = Array.from(this.waits);
    let excess = all.length - MAX_VOTE_TIME_WAITS;
    const out = new Set<string>();
    let dropped = 0;
    for (const [id, wait] of all) {
      if (excess <= 0) break;
      if (isStuck(wait) && (fullPassStarted || !this.plannedIds.has(id))) {
        out.add(id);
        dropped++;
        excess--;
      }
    }
    let left = 0;
    for (let i = all.length - 1; i >= 0 && excess > 0; i--) {
      const [id] = all[i];
      if (out.has(id) || this.storedIds.has(id)) continue;
      out.add(id);
      left++;
      excess--;
    }
    const kept = all
      .filter(([id]) => !out.has(id))
      .slice(0, MAX_VOTE_TIME_WAITS);
    return {
      waits: Object.fromEntries(kept),
      retryIds: kept.filter(([, w]) => !isStuck(w)).map(([id]) => id),
      stuck: kept
        .filter(([id, w]) => newlyStuck(this.stored[id], w))
        .map(([decisionId, w]) => ({ decisionId, waiting: w.waiting })),
      stuckCount: kept.filter(([, w]) => isStuck(w)).length,
      dropped,
      left
    };
  }
}
