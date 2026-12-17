import type { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { totalKeyOf } from '@/identity-chain-mirror/rating-events';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import {
  completedRatingBlocks,
  mappedChanges
} from '@/identity-chain-mirror/completed-ratings';
import { isHelpBotCreditCategory } from '@/identity-chain-mirror/help-bot-credit-category';
import { calculateLevel } from '@/profiles/profile-level';
import { RATINGS_TABLE } from '@/constants';
import { dbSupplier } from '@/sql-executor';
import type { RepDirection } from './profile-rep-overview.db';

type Row = {
  profile_id: string;
  category: string;
  rating: number;
  modified: number;
};
type Viewer = { authenticatedProfileId: string | null };
type Pagination = { page: number; page_size: number };
// The finalized ratings key uses utf8_bin. Keep category case on every read.
const key = (row: Row) => JSON.stringify([row.profile_id, row.category]);
function paginate<T>(rows: T[], { page, page_size }: Pagination) {
  const start = (page - 1) * page_size;
  return {
    page,
    next: rows.length > start + page_size,
    data: rows.slice(start, start + page_size)
  };
}

/** Replace whole keys, including removals, before counting, sorting or paginating. */
export class ProfileRatingDisplay {
  private readonly rows: Row[];
  constructor(base: Row[], changes: Row[]) {
    const byKey = new Map([...base, ...changes].map((row) => [key(row), row]));
    this.rows = Array.from(byKey.values()).filter((row) => row.rating !== 0);
  }
  contributors(category: string | null = null) {
    const grouped = new Map<
      string,
      { profile_id: string; contribution: number; modified: number }
    >();
    for (const row of this.rows) {
      if (category && row.category !== category) continue;
      const old = grouped.get(row.profile_id);
      grouped.set(row.profile_id, {
        profile_id: row.profile_id,
        contribution: (old?.contribution ?? 0) + row.rating,
        modified: Math.max(row.modified, old?.modified ?? 0)
      });
    }
    return Array.from(grouped.values()).sort(
      (a, b) =>
        b.contribution - a.contribution ||
        a.profile_id.localeCompare(b.profile_id)
    );
  }
  total(rater: string | null, category: string | null) {
    return this.contributors(category).reduce(
      (sum, row) =>
        sum + (!rater || row.profile_id === rater ? row.contribution : 0),
      0
    );
  }
  getRepOverviewStats({ authenticatedProfileId }: Viewer) {
    return {
      total_rep: this.total(null, null),
      contributor_count: this.contributors().length,
      authenticated_user_contribution: authenticatedProfileId
        ? this.total(authenticatedProfileId, null)
        : null
    };
  }
  getCicOverviewStats(viewer: Viewer) {
    const { total_rep, ...rest } = this.getRepOverviewStats(viewer);
    return { ...rest, total_cic: total_rep };
  }
  getRepContributorsPage(params: Pagination & { category: string | null }) {
    return paginate(this.contributors(params.category), params);
  }
  getCicContributorsPage(params: Pagination) {
    return paginate(this.contributors(), params);
  }
  categories(viewer: string | null) {
    const groups = new Map<
      string,
      {
        category: string;
        total_rep: number;
        contributor_count: number;
        authenticated_user_contribution: number | null;
      }
    >();
    for (const row of this.rows) {
      const name = row.category;
      const group = groups.get(name) ?? {
        category: row.category,
        total_rep: 0,
        contributor_count: 0,
        authenticated_user_contribution: viewer ? 0 : null
      };
      group.total_rep += row.rating;
      group.contributor_count++;
      if (row.profile_id === viewer)
        group.authenticated_user_contribution = row.rating;
      groups.set(name, group);
    }
    return Array.from(groups.values());
  }
  getRepCategoriesPage(params: Pagination & Viewer) {
    return paginate(
      this.categories(params.authenticatedProfileId).sort(
        (a, b) =>
          Math.abs(b.total_rep) - Math.abs(a.total_rep) ||
          a.category.localeCompare(b.category)
      ),
      params
    );
  }
  getTopRepContributorsByCategories({
    categories,
    topContributorsLimit
  }: {
    categories: string[];
    topContributorsLimit: number;
  }) {
    return categories.flatMap((category) =>
      this.contributors(category)
        .slice(0, topContributorsLimit)
        .map((row) => ({ ...row, category }))
    );
  }
  received(viewer: string | null) {
    return this.categories(viewer)
      .map((row) => ({
        category: row.category,
        rating: row.total_rep,
        contributor_count: row.contributor_count,
        rater_contribution: row.authenticated_user_contribution
      }))
      .sort(
        (a, b) =>
          (b.rater_contribution ?? 0) - (a.rater_contribution ?? 0) ||
          b.rating - a.rating
      );
  }
}

// The validator's RatingTotal key for REP across all categories.
const REP_ALL = '0x' + 'ff'.repeat(32);

/** Request-local totals for nested contributors. Do not mutate shared profiles. */
export class ContributorScores {
  private cic: ReadonlyMap<string, number> = new Map();
  private rep: ReadonlyMap<string, number> = new Map();
  constructor(private readonly onCompleted?: () => void) {}
  readonly capture = (
    cic: ReadonlyMap<string, number>,
    rep: ReadonlyMap<string, number>
  ) => {
    this.cic = cic;
    this.rep = rep;
    this.onCompleted?.();
  };
  display(profile: ApiProfileMin): ApiProfileMin {
    if (
      profile.is_anonymous ||
      (!this.cic.has(profile.id) && !this.rep.has(profile.id))
    )
      return profile;
    const rep = this.rep.get(profile.id) ?? profile.rep;
    return {
      ...profile,
      cic: this.cic.get(profile.id) ?? profile.cic,
      rep,
      level:
        rep === profile.rep
          ? profile.level
          : calculateLevel({ tdh: profile.tdh, rep })
    };
  }
}

// Each input must fit in full. A partial base or branch changes totals,
// contributor rankings and removals even on the first page.
const MAX_DISPLAY_ROWS = 10_000;
// Outgoing REP spans many targets and categories per giver.
const MAX_OUTGOING_REP_ROWS = 25_000;

function loadRatingBase(
  profileId: string,
  incoming: boolean,
  matter: string,
  limit: number
) {
  return dbSupplier().execute<Row>(
    `select ${incoming ? 'rater_profile_id' : 'matter_target_id'} as profile_id, matter_category as category,
      rating, unix_timestamp(last_modified)*1000 as modified from ${RATINGS_TABLE}
      where ${incoming ? 'matter_target_id' : 'rater_profile_id'}=:profileId and matter=:matter and rating<>0
      limit :limitPlusOne`,
    { profileId, matter, limitPlusOne: limit + 1 }
  );
}

/** Use the ratings mirror's own cursor, independent of the history ledger. */
export async function profileRatingDisplay(
  profileId: string,
  direction: RepDirection,
  matter: string,
  onCompleted?: (
    cic: ReadonlyMap<string, number>,
    rep: ReadonlyMap<string, number>
  ) => void
) {
  if (!isIdentityOnChain()) return null;
  try {
    const state = await identityChainMirrorDb.getState();
    if (
      !state?.chain_id ||
      state.next_height === null ||
      state.sync_phase !== null ||
      state.events_rebuild_height !== null
    )
      return null;
    const blocks = await completedRatingBlocks(
      state.chain_id,
      state.next_height
    );
    if (!blocks) return null;
    let records = 0;
    for (const block of blocks) {
      records += block.records.length;
      if (records > MAX_DISPLAY_ROWS) return null;
    }
    const result = await mappedChanges(blocks);
    if (!result) return null;
    // The same branch carries target NIC totals for secondary badges.
    const cic = new Map<string, number>();
    const rep = new Map<string, number>();
    for (const change of result.changes) {
      const isRep = change.matter === 'REP';
      const id = result.mapped.get(change.target);
      const value = result.totals
        .get(change.height)
        ?.get(totalKeyOf(isRep ? { ...change, category: REP_ALL } : change));
      if (id && value !== undefined) (isRep ? rep : cic).set(id, value);
    }
    const incoming = direction === 'incoming';
    const updates: Row[] = [];
    for (const change of result.changes) {
      if (change.matter !== matter) continue;
      const context = result.mapped.get(
        incoming ? change.target : change.rater
      );
      if (context !== profileId) continue;
      const category = change.categoryId
        ? result.categoryNames.get(change.categoryId)
        : 'CIC';
      const other = result.mapped.get(incoming ? change.rater : change.target);
      if (!other || !category || change.value === null) return null;
      if (matter === 'REP' && isHelpBotCreditCategory(category)) continue;
      updates.push({
        profile_id: other,
        category,
        rating: change.value,
        modified: change.blockTimeMs
      });
    }
    const limit =
      !incoming && matter === 'REP' ? MAX_OUTGOING_REP_ROWS : MAX_DISPLAY_ROWS;
    const base = updates.length
      ? await loadRatingBase(profileId, incoming, matter, limit)
      : [];
    if (base.length > limit) return null;
    const after = await identityChainMirrorDb.getState();
    if (
      after?.chain_id !== state.chain_id ||
      after.next_height !== state.next_height ||
      after.sync_phase !== null ||
      after.events_rebuild_height !== null
    )
      return null;
    if (!updates.length) {
      onCompleted?.(cic, rep);
      return null;
    }
    const display = new ProfileRatingDisplay(
      base
        .filter(
          (row) => matter !== 'REP' || !isHelpBotCreditCategory(row.category)
        )
        .map((row) => ({
          ...row,
          rating: Number(row.rating),
          modified: Number(row.modified)
        })),
      updates
    );
    onCompleted?.(cic, rep);
    return display;
  } catch {
    return null;
  }
}
