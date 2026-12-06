import {
  ACTIVITY_EVENTS_TABLE,
  DELETED_DROPS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  PINNED_WAVES_TABLE,
  PROFILE_GROUPS_TABLE,
  PROFILE_PREFERENCES_TABLE,
  PROFILE_WAVES_TABLE,
  USER_GROUPS_TABLE,
  VIEWER_GROUP_SET_MEMBERS_TABLE,
  WAVE_CHAT_DROP_COOLDOWNS_TABLE,
  WAVE_CURATIONS_TABLE,
  WAVE_DROPPER_METRICS_TABLE,
  WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE,
  WAVE_METRICS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVES_ARCHIVE_TABLE,
  WAVES_METADATA_TABLE,
  WAVES_TABLE,
  WS_CONNECTIONS_TABLE
} from '@/constants';
import { DM_WAVES_SQL } from './legacy-dm-purge.inventory';

/**
 * Inventory for the second D146 step (owner, 2026-12-04: "they should go away
 * completely, I do not want to even keep a record of who spoke to whom"):
 * deleting what the content purge kept of each unencrypted DM, the
 * conversation shell. That is the wave (named after its members), its
 * description drop, its DM group and the group's member list, and every
 * per-member row keyed by the wave or the group.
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
 * list `bindings` times; `key` is the table's primary key, which the step
 * deletes by after a plain read (as LEGACY_DM_DELETE_BY_KEY in the purge):
 * several of these tables have no index leading with the wave column.
 */
export interface LegacyDmShellStep {
  readonly table: string;
  readonly where: string;
  readonly bindings: number;
  readonly key: readonly string[];
}

/** Per-member and per-wave rows of DM waves; none of them is content. */
export const LEGACY_DM_SHELL_WAVE_STEPS: readonly LegacyDmShellStep[] = [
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
  // Follows of the DM itself.
  {
    table: IDENTITY_SUBSCRIPTIONS_TABLE,
    where: `target_type = 'WAVE' and target_id in (?)`,
    bindings: 1,
    key: ['id']
  },
  {
    table: WS_CONNECTIONS_TABLE,
    where: 'wave_id in (?) or open_wave_id in (?)',
    bindings: 2,
    key: ['connection_id', 'identity_id']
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
    table: ACTIVITY_EVENTS_TABLE,
    where: 'wave_id in (?)',
    bindings: 1,
    key: ['id']
  }
];

/**
 * Rows keyed by a DM group id (the group restricted who saw them). The
 * content purge removed these by wave; these catch any left by group.
 */
export const LEGACY_DM_SHELL_GROUP_STEPS: readonly LegacyDmShellStep[] = [
  {
    table: ACTIVITY_EVENTS_TABLE,
    where: 'visibility_group_id in (?)',
    bindings: 1,
    key: ['id']
  }
];

/** Columns of `waves` that hold a group id (checked against the schema). */
export const WAVE_GROUP_COLUMNS: readonly string[] = [
  'chat_group_id',
  'visibility_group_id',
  'admin_group_id',
  'participation_group_id',
  'voting_group_id'
];

/**
 * References that make a DM group stay: the shell deletion refuses a group
 * anything outside DM waves still points at, and the plan counts them. Each
 * `sql` counts, over every DM group, the rows that would block.
 */
export const LEGACY_DM_SHELL_GROUP_REFERENCES: readonly {
  name: string;
  table: string;
  column: string;
}[] = [
  {
    name: 'wave curations using a DM group',
    table: WAVE_CURATIONS_TABLE,
    column: 'community_group_id'
  },
  {
    name: 'direct-message preference groups that are DM groups',
    table: PROFILE_PREFERENCES_TABLE,
    column: 'direct_message_group_id'
  },
  {
    name: 'viewer group set members (deleted, counted)',
    table: VIEWER_GROUP_SET_MEMBERS_TABLE,
    column: 'group_id'
  }
];

/** Reference tables that block (all of the above except the viewer sets). */
export const BLOCKING_GROUP_REFERENCES =
  LEGACY_DM_SHELL_GROUP_REFERENCES.filter(
    (ref) => ref.table !== VIEWER_GROUP_SET_MEMBERS_TABLE
  );

/** Non-DM waves that use a DM group in any group column (must be 0). */
export const nonDmWavesUsingDmGroupsSql = (columns: readonly string[]) =>
  `select count(*) as c from ${WAVES_TABLE} w
   where w.id not in (${DM_WAVES_SQL})
     and (${columns.map((c) => `w.${c} in (${DM_GROUPS_SQL})`).join(' or ')})`;

/** DM waves using a group in any column that is not their chat group (must be 0). */
export const dmWavesWithForeignGroupsSql = (columns: readonly string[]) =>
  `select count(*) as c from ${WAVES_TABLE} w
   where w.id in (${DM_WAVES_SQL})
     and (${columns
       .filter((c) => c !== 'chat_group_id')
       .map((c) => `(w.${c} is not null and w.${c} <> w.chat_group_id)`)
       .join(' or ')})`;

/** Member lists of DM groups that another, non-DM group also uses (must be 0). */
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
  viewer_group_sets:
    'Headers keyed by a hash of group ids, no viewer id; the DM group is removed from each set (its member row), the header stays and ages out unused after 14 days',
  profile_group_changes: 'A profile id and a time, no group or wave',
  'redis wave caches':
    'Version stamps and short-TTL (<= 15 min) aggregates keyed by wave id; no names or members'
};
