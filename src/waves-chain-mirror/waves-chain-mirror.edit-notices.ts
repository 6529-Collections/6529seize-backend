import { entryVersions, ratingResets } from './waves-chain-mirror.edits';
import { PlanCounter, safeAmount } from './waves-chain-mirror.plan-support';
import {
  ChainDecisionState,
  MirrorLookups,
  TargetCompetitionState,
  TargetEntry
} from './waves-chain-mirror.types';

/**
 * The voters an edit reset, for their notice (reason AUTHOR_EDITED): one
 * release per edit, named by the entry row and the version it replaced.
 */
export interface EditCreditRelease {
  /** The entry row: the first version's, which every version shares. */
  readonly entryRowId: string;
  /** The version the edit replaced (EDITED). */
  readonly replacedEntryId: string;
  /** The edit's time: the votes on that version were reset then. */
  readonly occurredAt: number;
  /**
   * Each voter's reset votes on that version, by profile id: the votes
   * still on it, and those a RELEASE event has taken off it since (the
   * value the release took). The author's own are left out: the author
   * made the edit.
   */
  readonly recipients: readonly {
    readonly voterProfileId: string;
    readonly amount: number;
  }[];
}

/**
 * The releases of the edits whose reset 6529.io shows in this plan: those
 * of a row that still has votes from before its latest edit (they leave
 * the row now). The release of each edit is written once, live only, so a
 * later plan, a replay or a rebuild sends no second notice.
 */
export function planEditCreditReleases(input: {
  readonly chain: ChainDecisionState;
  readonly target: Pick<TargetCompetitionState, 'votes'>;
  readonly entries: ReadonlyMap<string, TargetEntry>;
  readonly lookups: MirrorLookups;
  readonly counter: PlanCounter;
}): EditCreditRelease[] {
  const { chain, target, entries, lookups, counter } = input;
  const versions = entryVersions(chain);
  const rows = new Map(Array.from(entries.values()).map((e) => [e.id, e]));
  const out: EditCreditRelease[] = [];
  ratingResets(chain, entries).forEach((reset, entryRowId) => {
    const row = rows.get(entryRowId);
    const shown = target.votes.some(
      (v) =>
        v.entryId === entryRowId && v.value !== 0 && v.updatedAt <= reset.at
    );
    if (!row || !shown) return;
    const replaced = versions
      .chainOf(versions.rootOf(reset.latest))
      .filter((id) => id !== reset.latest);
    for (const entryId of replaced) {
      const occurredAt = chain.editTimes?.get(entryId);
      if (occurredAt === undefined) continue;
      const votes = new Map(lookups.releasedVotes(entryId));
      for (const vote of chain.votes) {
        if (vote.entryId.toLowerCase() === entryId) {
          votes.set(vote.voter, vote.value);
        }
      }
      const amounts = new Map<string, number>();
      votes.forEach((value, voter) => {
        const profileId = lookups.profileOf(voter);
        const amount = safeAmount(value);
        if (!profileId || !amount || profileId === row.submitterId) return;
        amounts.set(
          profileId,
          (amounts.get(profileId) ?? 0) + Math.abs(amount)
        );
      });
      if (!amounts.size) continue;
      out.push({
        entryRowId,
        replacedEntryId: entryId,
        occurredAt,
        recipients: Array.from(amounts.entries())
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([voterProfileId, amount]) => ({ voterProfileId, amount }))
      });
      counter.change('voting_credit_releases', 'insert');
    }
  });
  return out;
}
