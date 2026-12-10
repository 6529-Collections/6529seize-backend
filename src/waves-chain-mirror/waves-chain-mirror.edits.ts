import {
  ChainDecisionState,
  ChainEntryRow,
  TargetEntry
} from './waves-chain-mirror.types';

/**
 * Submission edits (rule version 16, SUBMISSION_EDIT): an edit leaves the
 * old entry EDITED and writes a new ACTIVE entry in its place, linked by
 * EntryEditedTo (old to new, kept for good). 6529.io keeps one drop and
 * one entry row for all the versions: the first version's, whose chain id
 * is the drop's id. The row follows the latest version, whose status it
 * shows (withdrawn or won later as any entry), and its content becomes the
 * latest version's. Each edit resets the votes on the version it replaced:
 * the voters' votes there count for nothing from the edit's block.
 *
 * The index keeps on the edited entry's row the link (entryEditedTo) and
 * the edit's block (editedHeight), from the change feed's EntryEditedTo
 * record or read from chain state: the record, and the next entry's
 * IdToNumber, whose assignedHeight is the block that made it.
 */

export const EDITED = 'edited';

/** Whether the chain replaced an entry by an edit (status 5 EDITED). */
export function isEditedEntry(entry: Pick<ChainEntryRow, 'status'>): boolean {
  return entry.status === EDITED;
}

/** The entry that replaced an edited one, as the index keeps it. */
export function editedToOf(entry: Pick<ChainEntryRow, 'data'>): string | null {
  const next = entry.data.entryEditedTo;
  return typeof next === 'string' && /^0x[0-9a-fA-F]{64}$/.test(next)
    ? next.toLowerCase()
    : null;
}

/** The height of the edit that replaced an edited entry, as the index keeps it. */
export function editedHeightOf(
  entry: Pick<ChainEntryRow, 'data'>
): number | null {
  const height = Number(entry.data.editedHeight);
  return entry.data.editedHeight !== undefined &&
    entry.data.editedHeight !== null &&
    Number.isSafeInteger(height) &&
    height > 0
    ? height
    : null;
}

/** A time field (ms), or null when unset (0) or unreadable. */
function msOf(value: unknown): number | null {
  const time = Number(value);
  return Number.isSafeInteger(time) && time > 0 ? time : null;
}

/**
 * Each edit's time, by edited entry. The event log's block time at the
 * edit's height (it holds the edit's ENTRY_RELEASED whenever the index
 * followed that block); else, for a block the index never followed (a
 * fresh index, or a feed gap it read past), the replaced version's last
 * change (its tLast): every vote change sets tLast and its record is not
 * rewritten once it leaves ACTIVE, so it is no later than the edit, and
 * less than the 15-minute edit window before it. A version an edit made
 * was created at that edit's time (its tLast then), so for a version
 * edited again in a later block the bound is at least the earlier edit's
 * time plus 1 ms: block times rise with every block (a block's slot is
 * above its parent's), so the edit is still no earlier, and no two edits
 * of an entry in different blocks take the same time. When either block
 * is unknown, or both edits are in one block, the bound is tLast alone.
 * The log's times are taken first, then the bounds in version order. Both
 * come from stored state, so a rebuild takes the time a live run took.
 * Which ones are the bound is in `bounded`; an entry with neither has none
 * (it waits alone).
 */
export function editTimesOf(
  entries: readonly ChainEntryRow[],
  logTime: (height: number) => number | null
): { times: Map<string, number>; bounded: string[] } {
  const edited = entries.filter((e) => isEditedEntry(e) && editedToOf(e));
  // The edited entry whose edit made each version, by the version's id.
  const madeBy = new Map<string, ChainEntryRow>();
  for (const entry of edited) {
    const next = editedToOf(entry);
    if (next) madeBy.set(next, entry);
  }
  const found = new Map<string, number>();
  for (const entry of edited) {
    const height = editedHeightOf(entry);
    const logged = height === null ? null : logTime(height);
    if (logged !== null) found.set(entry.entryId.toLowerCase(), logged);
  }
  const bounds = new Set<string>();
  const timeOf = (entry: ChainEntryRow, seen: Set<string>): number | null => {
    const entryId = entry.entryId.toLowerCase();
    const known = found.get(entryId);
    if (known !== undefined) return known;
    // A loop, which the chain can't make, stops where it closes.
    if (seen.has(entryId)) return null;
    seen.add(entryId);
    let bound = msOf(entry.data.tLast) ?? msOf(entry.data.createdMs);
    if (bound === null) return null;
    const previous = madeBy.get(entryId);
    const height = editedHeightOf(entry);
    const previousHeight = previous ? editedHeightOf(previous) : null;
    if (
      previous &&
      height !== null &&
      previousHeight !== null &&
      height > previousHeight
    ) {
      const madeAt = timeOf(previous, seen);
      if (madeAt !== null) bound = Math.max(bound, madeAt + 1);
    }
    found.set(entryId, bound);
    bounds.add(entryId);
    return bound;
  };
  const times = new Map<string, number>();
  const bounded: string[] = [];
  for (const entry of edited) {
    const entryId = entry.entryId.toLowerCase();
    const time = timeOf(entry, new Set());
    if (time === null) continue;
    times.set(entryId, time);
    if (bounds.has(entryId)) bounded.push(entryId);
  }
  return { times, bounded };
}

export interface EntryVersions {
  /** The first version of an entry's edits (itself when never edited). */
  rootOf(entryId: string): string;
  /** The version an edit replaced with this one; undefined for a first one. */
  previousOf(entryId: string): string | undefined;
  /** Whether an entry is the newest version of its edits. */
  isLatest(entryId: string): boolean;
  /** The versions of a root's edits, first to latest. */
  chainOf(rootId: string): readonly string[];
  /**
   * The block time of the edit that made this version: null for a first
   * version, undefined while that time is unknown (`editTimes` lacks it).
   */
  madeAt(entryId: string): number | null | undefined;
}

/**
 * A decision's entry versions from its entries' links. A link to an entry
 * outside the decision is left out (an edit keeps the decision); a loop,
 * which the chain can't make, stops where it closes.
 */
export function entryVersions(
  chain: Pick<ChainDecisionState, 'entries' | 'editTimes'>
): EntryVersions {
  const byId = new Set(chain.entries.map((e) => e.entryId.toLowerCase()));
  const previous = new Map<string, string>();
  const next = new Map<string, string>();
  for (const entry of chain.entries) {
    if (!isEditedEntry(entry)) continue;
    const to = editedToOf(entry);
    const from = entry.entryId.toLowerCase();
    if (!to || to === from || !byId.has(to) || previous.has(to)) continue;
    previous.set(to, from);
    next.set(from, to);
  }
  const rootOf = (entryId: string): string => {
    let id = entryId.toLowerCase();
    const seen = new Set<string>([id]);
    for (;;) {
      const before = previous.get(id);
      if (!before || seen.has(before)) return id;
      seen.add(before);
      id = before;
    }
  };
  return {
    rootOf,
    previousOf: (entryId) => previous.get(entryId.toLowerCase()),
    isLatest: (entryId) => !next.has(entryId.toLowerCase()),
    chainOf: (rootId) => {
      const out = [rootId.toLowerCase()];
      const seen = new Set(out);
      for (;;) {
        const to = next.get(out[out.length - 1]);
        if (!to || seen.has(to)) return out;
        seen.add(to);
        out.push(to);
      }
    },
    madeAt: (entryId) => {
      const before = previous.get(entryId.toLowerCase());
      if (!before) return null;
      return chain.editTimes?.get(before);
    }
  };
}

/**
 * The rating resets of a decision's rows whose entry was edited: each
 * row's latest version and the time of the edit that made it. The row's
 * votes before count for nothing from then, in every rating. Each edit
 * has its time from the log, or else its bound (editTimesOf).
 */
export function ratingResets(
  chain: Pick<ChainDecisionState, 'entries' | 'editTimes'>,
  entries: ReadonlyMap<string, TargetEntry>
): Map<string, { readonly at: number; readonly latest: string }> {
  const versions = entryVersions(chain);
  const out = new Map<
    string,
    { readonly at: number; readonly latest: string }
  >();
  for (const entry of chain.entries) {
    if (entry.legacyId !== null || isEditedEntry(entry)) continue;
    const row = entries.get(entry.entryId);
    const at = versions.madeAt(entry.entryId);
    if (row && typeof at === 'number') {
      out.set(row.id, { at, latest: entry.entryId.toLowerCase() });
    }
  }
  return out;
}
