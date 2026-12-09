import {
  flooredWeightedNativeVote,
  NativeVotePoint
} from '@/competitions/native-competition-runtime.helpers';
import { HistoryWrite } from './waves-chain-mirror.history';
import { TargetScorePoint } from './waves-chain-mirror.types';

/**
 * Weighted ratings as the runtime computes them (native-competition-runtime
 * service: the leaderboard's decision rating, a winner's votes), from the
 * score history: 6529.io's own rows and the ones this run writes from the
 * chain's VOTE events. The runtime takes the AGGREGATE series for an
 * entry's rating and each VOTER series for a voter's vote, floored over the
 * time lock before the time asked (the value at that time without a lock).
 */
/**
 * An entry row whose chain entry was edited: its latest version and the
 * time of the edit that made it. Its votes before count for nothing from
 * then: its series restart at 0 at that time with the latest version's.
 */
export interface RatingReset {
  readonly at: number;
  readonly latest: string;
}

export class WeightedRatings {
  private readonly aggregate = new Map<string, NativeVotePoint[]>();
  private readonly voters = new Map<string, Map<string, NativeVotePoint[]>>();

  constructor(
    history: readonly TargetScorePoint[],
    planned: readonly HistoryWrite[],
    /** By entry row id. */
    private readonly resets: ReadonlyMap<string, RatingReset> = new Map(),
    /** Each planned write's chain entry (planHistory's chainEntryOf). */
    chainEntryOf: ReadonlyMap<HistoryWrite, string> = new Map()
  ) {
    resets.forEach((reset, entryRowId) => {
      // Before the latest version's first vote the row rates 0.
      this.add('AGGREGATE', entryRowId, '', {
        timestamp: reset.at,
        vote: 0,
        sequence: Number.MIN_SAFE_INTEGER
      });
    });
    for (const row of history) {
      // A stored point from before the edit, or of its block (the replaced
      // version's), is the replaced version's.
      const reset = resets.get(row.entryId);
      if (reset && row.occurredAt <= reset.at) continue;
      this.add(row.kind, row.entryId, row.voterProfileId, {
        timestamp: row.occurredAt,
        vote: row.value,
        sequence: row.sequence
      });
    }
    // Written after every stored row: ordered after them at equal times.
    planned.forEach((write, i) => {
      const reset = resets.get(write.entryRowId);
      if (
        reset &&
        (write.occurredAt < reset.at ||
          (write.occurredAt === reset.at &&
            chainEntryOf.get(write) !== reset.latest))
      ) {
        return;
      }
      const sequence = Number.MAX_SAFE_INTEGER - planned.length + i;
      this.add('AGGREGATE', write.entryRowId, '', {
        timestamp: write.occurredAt,
        vote: write.aggregate,
        sequence
      });
      if (write.voterProfileId) {
        this.add('VOTER', write.entryRowId, write.voterProfileId, {
          timestamp: write.occurredAt,
          vote: write.value,
          sequence
        });
      }
    });
  }

  private add(
    kind: string,
    entryId: string,
    voter: string,
    point: NativeVotePoint
  ) {
    if (kind === 'VOTER') {
      const byVoter = this.voters.get(entryId) ?? new Map();
      byVoter.set(voter, [...(byVoter.get(voter) ?? []), point]);
      this.voters.set(entryId, byVoter);
    } else {
      this.aggregate.set(entryId, [
        ...(this.aggregate.get(entryId) ?? []),
        point
      ]);
    }
  }

  /**
   * An entry's rating at `time`; null when its history is not here, as for
   * an edited entry's row with no point after its reset's zero (its latest
   * version's votes, if any, fell where the log has no events).
   */
  entryRating(entryRowId: string, time: number, timeLockMs: number) {
    const points = this.aggregate.get(entryRowId);
    const onlyReset = points?.length === 1 && this.resets.has(entryRowId);
    return points?.length && !onlyReset
      ? flooredWeightedNativeVote(points, time, timeLockMs)
      : null;
  }

  /**
   * Each voter's vote on an entry at `time`, by profile (zeros left out);
   * null when the entry's voter history is not here.
   */
  voterVotes(
    entryRowId: string,
    time: number,
    timeLockMs: number
  ): Map<string, number> | null {
    const byVoter = this.voters.get(entryRowId);
    // An edited entry's history is here from its edit: none since, none.
    if (!byVoter?.size) return this.resets.has(entryRowId) ? new Map() : null;
    const out = new Map<string, number>();
    byVoter.forEach((points, voter) => {
      const vote = flooredWeightedNativeVote(points, time, timeLockMs);
      if (vote !== 0) out.set(voter, vote);
    });
    return out;
  }

  /** Whether a voter has a VOTER series on an entry: a vote while mapped. */
  hasVoterSeries(entryRowId: string, voterProfileId: string): boolean {
    return this.voters.get(entryRowId)?.has(voterProfileId) ?? false;
  }
}
