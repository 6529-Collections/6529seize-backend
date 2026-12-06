import {
  AD_DROP_LINKS,
  AD_SOURCES
} from '@/artwork-documentation/artwork-documentation.tables';
import {
  ACTIVITY_EVENTS_TABLE,
  COMPETITIONS_TABLE,
  DELETED_DROPS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  PINNED_WAVES_TABLE,
  PROFILE_GROUPS_TABLE,
  PROFILE_PREFERENCES_TABLE,
  PROFILE_WAVES_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE,
  USER_GROUPS_TABLE,
  WAVE_CHAT_DROP_COOLDOWNS_TABLE,
  WAVE_CURATIONS_TABLE,
  WAVE_DROP_METRICS_REFRESH_REQUESTS_TABLE,
  WAVE_DROPPER_METRICS_TABLE,
  WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE,
  WAVE_METRICS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVE_RELAY_SUBSCRIPTIONS_TABLE,
  WAVE_SCORE_REFRESH_REQUESTS_TABLE,
  WAVES_ARCHIVE_TABLE,
  WAVES_METADATA_TABLE,
  WAVES_TABLE
} from '@/constants';
import { DM_WAVES_SQL } from './legacy-dm-purge.inventory';

/**
 * Inventory for the second D146 step (owner, 2026-12-04: "they should go away
 * completely, I do not want to even keep a record of who spoke to whom"):
 * deleting what the content purge kept of each unencrypted DM, the
 * conversation shell. That is the wave (named after its members), its
 * description drop, its DM group and the group's member list, every
 * per-member row keyed by the wave or the group, and the activity log rows
 * that name a DM wave (who wrote and who reacted, and the reaction).
 *
 * A DM is selected exactly as the purge selects it (DM_WAVES_SQL: both flags
 * agree). A DM group is a community group with `is_direct_message`; one
 * whose waves are all gone (or never existed) goes too, once nothing else
 * references it.
 */

/** Every DM group, including those no DM wave uses any more. */
export const DM_GROUPS_SQL = `select g.id from ${USER_GROUPS_TABLE} g where g.is_direct_message = 1`;

/**
 * A step that removes rows keyed by a list of DM wave ids. `where` binds the
 * list `bindings` times; `key` is the table's primary key. The step reads the
 * keys with a plain (lock-free) select, then deletes by key with the same
 * predicate repeated, so a row that stopped matching in between stays.
 */
export interface LegacyDmShellStep {
  readonly table: string;
  readonly where: string;
  readonly bindings: number;
  readonly key: readonly string[];
}

/** Activity log types that name a drop and its wave (additional_data_2). */
export const DM_ACTIVITY_LOG_TYPES: readonly string[] = [
  'DROP_CREATED',
  'DROP_REACTED',
  'DROP_CLAPPED',
  'DROP_VOTE_EDIT',
  'DROP_COMMENT'
];

/**
 * Rows keyed by DM wave ids; none of them is a wave or a group. The per-page
 * sweep runs them before the page's groups go and again right after, so a
 * row a live request writes in between (a read cursor, a socket's open
 * wave, a score worker's metric row) goes too.
 */
export const LEGACY_DM_SHELL_WAVE_STEPS: readonly LegacyDmShellStep[] = [
  // Who wrote and who reacted in the DM (and the reaction itself).
  {
    table: PROFILES_ACTIVITY_LOGS_TABLE,
    where: `type in ('${DM_ACTIVITY_LOG_TYPES.join("','")}') and additional_data_2 in (?)`,
    bindings: 1,
    key: ['id']
  },
  // Tombstones of drops deleted before the purge: id, wave, author, times.
  {
    table: DELETED_DROPS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['id']
  },
  {
    table: WAVE_DROPPER_METRICS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['wave_id', 'dropper_id']
  },
  {
    table: WAVE_READER_METRICS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['wave_id', 'reader_id']
  },
  {
    table: WAVE_CHAT_DROP_COOLDOWNS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['wave_id', 'profile_id']
  },
  {
    table: PINNED_WAVES_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['profile_id', 'wave_id']
  },
  {
    table: PROFILE_WAVES_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['profile_id']
  },
  {
    table: WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['identity_id', 'wave_id', 'mentioned_group']
  },
  // Follows of the DM itself, and any subscription scoped to it.
  {
    table: IDENTITY_SUBSCRIPTIONS_TABLE,
    where: `(target_type = 'WAVE' and target_id in (?)) or wave_id in (?)`,
    bindings: 2,
    key: ['id']
  },
  {
    table: WAVE_CURATIONS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['id']
  },
  {
    table: WAVES_METADATA_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['id']
  },
  // Snapshots of the shell (its name is the members' handles).
  {
    table: WAVES_ARCHIVE_TABLE,
    where: 'id in (?)',
    bindings: 1,
    key: ['archive_id']
  },
  {
    table: WAVE_METRICS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['wave_id']
  },
  {
    table: WAVE_SCORE_REFRESH_REQUESTS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['wave_id']
  },
  {
    table: WAVE_DROP_METRICS_REFRESH_REQUESTS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['wave_id']
  },
  {
    table: ACTIVITY_EVENTS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['id']
  }
];

/** Columns of `waves` that may hold a group id (checked against the schema). */
export const WAVE_GROUP_COLUMNS: readonly string[] = [
  'chat_group_id',
  'visibility_group_id',
  'admin_group_id',
  'participation_group_id',
  'voting_group_id'
];

/** JSON columns holding `$.group_id` (checked against the schema). */
export const GROUP_JSON_REFERENCES: readonly {
  table: string;
  column: string;
}[] = [
  { table: COMPETITIONS_TABLE, column: 'participation_config' },
  { table: COMPETITIONS_TABLE, column: 'voting_config' },
  { table: WAVES_TABLE, column: 'hub_participation_config' },
  { table: WAVES_TABLE, column: 'hub_voting_config' }
];

/**
 * Plain references that make a DM group stay, outside DM waves' own rows.
 * `where` restricts to the rows that are not the DM waves' own.
 */
export const BLOCKING_GROUP_REFERENCES: readonly {
  name: string;
  table: string;
  column: string;
  where: string;
}[] = [
  {
    name: 'wave curations of non-DM waves using a DM group',
    table: WAVE_CURATIONS_TABLE,
    column: 'community_group_id',
    where: `wave_id not in (${DM_WAVES_SQL})`
  },
  {
    name: 'direct-message preference groups that are DM groups',
    table: PROFILE_PREFERENCES_TABLE,
    column: 'direct_message_group_id',
    where: '1 = 1'
  }
];

/** Member lists of DM groups that a non-DM group also uses (must be 0). */
export const SHARED_MEMBER_LISTS_SQL = `select count(*) as c from ${USER_GROUPS_TABLE} o
  join ${USER_GROUPS_TABLE} g on g.is_direct_message = 1 and o.id <> g.id
    and (o.profile_group_id in (g.profile_group_id, g.excluded_profile_group_id)
      or o.excluded_profile_group_id in (g.profile_group_id, g.excluded_profile_group_id))
  where o.is_direct_message = 0`;

/** Profile-group rows (members) of DM groups' member lists. */
export const DM_MEMBER_ROWS_SQL = `select count(*) as c from ${PROFILE_GROUPS_TABLE} p
  where p.profile_group_id in (
    select g.profile_group_id from ${USER_GROUPS_TABLE} g where g.is_direct_message = 1 and g.profile_group_id is not null
    union select g.excluded_profile_group_id from ${USER_GROUPS_TABLE} g where g.is_direct_message = 1 and g.excluded_profile_group_id is not null)`;

/**
 * Kept, with the reason: nothing here names a DM member or conversation once
 * the rows above are gone.
 */
export const LEGACY_DM_SHELL_KEPT: Readonly<Record<string, string>> = {
  [WAVE_RELAY_SUBSCRIPTIONS_TABLE]:
    "The drop index's cursor per relay and wave (relay id, wave id, sequence); deleting one makes the index replay that relay's log, which could store device-signed DM events again",
  viewer_group_sets:
    'Headers keyed by a hash of group ids, no viewer id; the DM group is removed from each set (its member row), the header stays and ages out unused after 14 days',
  profile_group_changes: 'A profile id and a time, no group or wave',
  [AD_DROP_LINKS]:
    "An author's own import of their drop into artwork documentation (with ad_sources); counted, kept pending the owner's call",
  [AD_SOURCES]:
    "The imported copies those links point at: the author's own, kept with them pending the owner's call",
  'redis wave caches':
    'Version stamps and short-TTL (<= 15 min) aggregates keyed by wave id; no names or members'
};
