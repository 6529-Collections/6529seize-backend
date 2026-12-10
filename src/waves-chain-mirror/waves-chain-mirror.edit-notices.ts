import { entryVersions, ratingResets } from './waves-chain-mirror.edits';
import type { NativeEntryWrite } from './waves-chain-mirror.native-entries';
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
 * The releases of the edits this plan shows: those of a row whose drop, in
 * 6529.io before this plan, shows a version older than the latest (the
 * plan that writes the edit), from the version it shows on. Each edit's
 * release is written once, live only, so a later plan, a replay or a
 * rebuild sends no second notice. Counted as a change with the edit's own
 * write: while the new content is held, the release goes with the run that
 * resets the votes, and adds no change to the runs after.
 */
export function planEditCreditReleases(input: {
  readonly chain: ChainDecisionState;
  readonly target: Pick<TargetCompetitionState, 'entries'>;
  readonly entries: ReadonlyMap<string, TargetEntry>;
  readonly nativeEntries: readonly NativeEntryWrite[];
  readonly lookups: MirrorLookups;
  readonly counter: PlanCounter;
}): EditCreditRelease[] {
  const { chain, target, entries, nativeEntries, lookups, counter } = input;
  const versions = entryVersions(chain);
  const rows = new Map(target.entries.map((e) => [e.id, e]));
  const edited = new Set(
    nativeEntries.filter((w) => w.edit).map((w) => w.entryRowId)
  );
  const out: EditCreditRelease[] = [];
  ratingResets(chain, entries).forEach((reset, entryRowId) => {
    const row = rows.get(entryRowId);
    // The time of the edit whose version the drop shows (null: the first).
    const shownAt = row?.dropUpdatedAt ?? null;
    if (!row || shownAt === reset.at) return;
    const replaced = versions
      .chainOf(versions.rootOf(reset.latest))
      .filter((id) => id !== reset.latest);
    for (const entryId of replaced) {
      const occurredAt = chain.editTimes?.get(entryId);
      if (occurredAt === undefined) continue;
      if (shownAt !== null && occurredAt <= shownAt) continue;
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
      if (edited.has(entryRowId)) {
        counter.change('voting_credit_releases', 'insert');
      }
    }
  });
  return out;
}
