import {
  AD_DROP_LINKS,
  AD_SOURCES
} from '@/artwork-documentation/artwork-documentation.tables';
import {
  ACTIVITY_EVENTS_TABLE,
  ART_CURATION_TOKEN_WATCH_DROPS_TABLE,
  ART_CURATION_TOKEN_WATCHES_TABLE,
  ATTACHMENTS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  CONTENT_MODERATION_AUDIT_LOG_TABLE,
  CONTENT_MODERATION_DROP_STATES_TABLE,
  CONTENT_MODERATION_EVALUATIONS_TABLE,
  CONTENT_MODERATION_HIDDEN_DROPS_TABLE,
  CONTENT_MODERATION_ITEMS_TABLE,
  CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE,
  CONTENT_MODERATION_REPORTS_TABLE,
  DELETED_DROPS_TABLE,
  DEVICE_SIGNED_EVENTS_TABLE,
  DROP_ATTACHMENTS_TABLE,
  DROP_AUTHOR_SIGNATURES_TABLE,
  DROP_BOOKMARKS_TABLE,
  DROP_BOOSTS_TABLE,
  DROP_CLIENT_IDS_TABLE,
  DROP_CURATIONS_TABLE,
  DROP_FORGE_FUNDING_TABLE,
  DROP_FORGE_JOBS_TABLE,
  DROP_FORGE_READINESS_TABLE,
  DROP_MEDIA_TABLE,
  DROP_WRITE_OUTBOX_TABLE,
  DROP_MEDIA_UPLOADS_TABLE,
  DROP_MENTIONED_GROUPS_TABLE,
  DROP_MENTIONED_WAVES_TABLE,
  DROP_METADATA_TABLE,
  DROP_NFT_LINKS_TABLE,
  DROP_POLL_OPTIONS_TABLE,
  DROP_POLL_VOTES_TABLE,
  DROP_POLLS_TABLE,
  DROP_QUICKVOTE_SKIPS_TABLE,
  DROP_REACTIONS_TABLE,
  DROP_REFERENCED_NFTS_TABLE,
  DROP_RELATIONS_TABLE,
  DROPS_MENTIONS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  HELP_BOT_INTERACTIONS_TABLE,
  IDENTITY_NOTIFICATIONS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  OFFICIAL_WAVES_TABLE,
  PINNED_WAVES_TABLE,
  PROFILE_WAVES_TABLE,
  PUSH_NOTIFICATION_CANCELLATIONS_TABLE,
  UNVERIFIED_MINT_PRICING_ALERTS_TABLE,
  USER_GROUPS_TABLE,
  WAVE_CHAT_DROP_COOLDOWNS_TABLE,
  WAVE_CURATIONS_TABLE,
  WAVE_DROP_METRICS_REFRESH_REQUESTS_TABLE,
  WAVE_DROPPER_METRICS_TABLE,
  WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE,
  WAVE_METRICS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVE_RELAY_EVENTS_TABLE,
  WAVE_RELAY_REJECTS_TABLE,
  WAVE_RELAY_SUBSCRIPTIONS_TABLE,
  WAVE_SCORE_REFRESH_REQUESTS_TABLE,
  WAVES_ARCHIVE_TABLE,
  WAVES_METADATA_TABLE,
  WAVES_TABLE,
  WS_CONNECTIONS_TABLE
} from '@/constants';

/**
 * Inventory of everything 6529.io stores about an unencrypted DM, for the
 * D146 deletion (2026-12-01). A DM is a wave with `waves.is_direct_message`
 * whose chat group is a DM group (`community_groups.is_direct_message`);
 * both flags must agree before anything is touched.
 *
 * `legacy-dm-purge.inventory.test.ts` reads every entity file and fails when
 * a table that carries a drop or wave reference is in neither list, so a new
 * table cannot silently keep DM content after the deletion.
 */

/** Selects the ids of DM waves whose two flags agree. */
export const DM_WAVES_SQL = `select w.id from ${WAVES_TABLE} w
  join ${USER_GROUPS_TABLE} g on g.id = w.chat_group_id
  where w.is_direct_message = 1 and g.is_direct_message = 1`;

/** Tables deleted by `drop_id in (batch)`. Order matters only for readability. */
export const LEGACY_DM_DROP_ID_TABLES: readonly string[] = [
  DROPS_PARTS_TABLE,
  DROPS_MENTIONS_TABLE,
  DROP_MENTIONED_WAVES_TABLE,
  DROP_MENTIONED_GROUPS_TABLE,
  DROP_MEDIA_TABLE,
  DROP_ATTACHMENTS_TABLE,
  DROP_REFERENCED_NFTS_TABLE,
  DROP_METADATA_TABLE,
  DROP_REACTIONS_TABLE,
  DROP_POLL_VOTES_TABLE,
  DROP_POLL_OPTIONS_TABLE,
  DROP_POLLS_TABLE,
  DROP_BOOKMARKS_TABLE,
  DROP_BOOSTS_TABLE,
  DROP_NFT_LINKS_TABLE,
  DROP_CURATIONS_TABLE,
  DROP_WRITE_OUTBOX_TABLE,
  DROP_CLIENT_IDS_TABLE,
  DROP_QUICKVOTE_SKIPS_TABLE,
  ART_CURATION_TOKEN_WATCH_DROPS_TABLE,
  DROP_AUTHOR_SIGNATURES_TABLE,
  DROP_MEDIA_UPLOADS_TABLE,
  CONTENT_MODERATION_REPORTS_TABLE,
  CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE,
  CONTENT_MODERATION_HIDDEN_DROPS_TABLE,
  CONTENT_MODERATION_DROP_STATES_TABLE
];

/**
 * A purge step for one batch of DM drop ids. `where` uses `?` placeholders,
 * each bound to the batch's id list; `selfTable` is the table rows leave.
 */
export interface LegacyDmDropStep {
  readonly table: string;
  readonly where: string;
  /** How many times the id list is bound. */
  readonly bindings: number;
}

const MODERATION_ITEM_FOR_DROPS = `subject_type = 'DROP' and (subject_id in (?) or published_subject_id in (?))`;
const MODERATION_ITEM_FOR_WAVE = `subject_type = 'DROP' and json_unquote(json_extract(scope, '$.wave_id')) = ?`;

/** The evaluations of exactly the items an items predicate selects. */
export const moderationEvaluationsOf = (itemsWhere: string) =>
  `item_id in (select id from ${CONTENT_MODERATION_ITEMS_TABLE} where ${itemsWhere})`;

/**
 * Tables `execute` deletes by primary key (its columns, in key order). It
 * reads the keys under the step's predicate, or `drop_id in (?)`, with a
 * plain select, then deletes by key. The predicates still define which rows
 * go, and the plan counts by them.
 *
 * Each of these predicates reads far more rows than it matches, so a delete
 * under it would lock every row it reads in its write transaction. Live
 * writes to the table would then wait on the purge or deadlock with it.
 * The note on each entry gives what the production plan (2026-12) read.
 */
export const LEGACY_DM_DELETE_BY_KEY: Readonly<
  Record<string, readonly string[]>
> = {
  // An OR across subject_id and published_subject_id, or the scope's JSON
  // wave id, uses only the subject_type prefix of
  // moderation_items_published_idx: every DROP item. Publishing a drop
  // updates items, and deadlocked with the purge.
  [CONTENT_MODERATION_ITEMS_TABLE]: ['id'],
  // Through the items predicate above.
  [CONTENT_MODERATION_EVALUATIONS_TABLE]: ['id'],
  // No index on target_drop_id: a full scan.
  [CONTENT_MODERATION_AUDIT_LOG_TABLE]: ['id'],
  // Only trigger_drop_id is indexed, so the three-column OR scans.
  [HELP_BOT_INTERACTIONS_TABLE]: ['id'],
  // No index on wave_id: the wave step scans every signed event.
  [DEVICE_SIGNED_EVENTS_TABLE]: ['id'],
  // No index leads with drop_id: full index scans.
  [DROP_BOOKMARKS_TABLE]: ['identity_id', 'drop_id'],
  [DROP_QUICKVOTE_SKIPS_TABLE]: ['identity_id', 'wave_id', 'drop_id'],
  // No index on wave (the relay step's `wave in (?)`): a full scan. The
  // drop index's ingest writes rejects.
  [WAVE_RELAY_REJECTS_TABLE]: ['id']
};

/** Steps beyond the plain `drop_id` tables, applied to the same batch. */
export const LEGACY_DM_DROP_STEPS: readonly LegacyDmDropStep[] = [
  {
    table: CONTENT_MODERATION_EVALUATIONS_TABLE,
    where: moderationEvaluationsOf(MODERATION_ITEM_FOR_DROPS),
    bindings: 2
  },
  {
    table: CONTENT_MODERATION_ITEMS_TABLE,
    where: MODERATION_ITEM_FOR_DROPS,
    bindings: 2
  },
  {
    table: CONTENT_MODERATION_AUDIT_LOG_TABLE,
    where: 'target_drop_id in (?)',
    bindings: 1
  },
  { table: ACTIVITY_EVENTS_TABLE, where: 'drop_id in (?)', bindings: 1 },
  {
    table: ACTIVITY_EVENTS_TABLE,
    where: `target_type = 'DROP' and target_id in (?)`,
    bindings: 1
  },
  {
    table: IDENTITY_SUBSCRIPTIONS_TABLE,
    where: `target_type = 'DROP' and target_id in (?)`,
    bindings: 1
  },
  {
    table: DROP_RELATIONS_TABLE,
    where: 'parent_id in (?) or child_id in (?)',
    bindings: 2
  },
  { table: DEVICE_SIGNED_EVENTS_TABLE, where: 'drop_id in (?)', bindings: 1 },
  {
    table: HELP_BOT_INTERACTIONS_TABLE,
    where:
      'trigger_drop_id in (?) or target_drop_id in (?) or bot_reply_drop_id in (?)',
    bindings: 3
  }
];

/** Notifications that point at a batch's drops (cancelled, then deleted). */
export const NOTIFICATIONS_FOR_DROPS =
  'related_drop_id in (?) or related_drop_2_id in (?)';

/**
 * Wave-level steps, run once per DM wave after its drops are gone. Each
 * `where` binds the wave id once. They catch rows that never had a drop:
 * pre-publication evidence of rejected drafts, unattached uploads, and
 * notifications or events keyed only by wave.
 */
export const LEGACY_DM_WAVE_STEPS: readonly LegacyDmDropStep[] = [
  {
    table: CONTENT_MODERATION_EVALUATIONS_TABLE,
    where: moderationEvaluationsOf(MODERATION_ITEM_FOR_WAVE),
    bindings: 1
  },
  {
    table: CONTENT_MODERATION_ITEMS_TABLE,
    where: MODERATION_ITEM_FOR_WAVE,
    bindings: 1
  },
  { table: DEVICE_SIGNED_EVENTS_TABLE, where: 'wave_id = ?', bindings: 1 },
  // Relay events the drop index read for the wave (it names it in `wave`).
  // By wave only, not by drop: an edit, delete or reaction names its drop
  // in drop_id, and one in another wave that names a DM drop is that other
  // wave's, which stays.
  { table: WAVE_RELAY_EVENTS_TABLE, where: 'wave = ?', bindings: 1 },
  { table: HELP_BOT_INTERACTIONS_TABLE, where: 'wave_id = ?', bindings: 1 },
  { table: DROP_MEDIA_UPLOADS_TABLE, where: 'wave_id = ?', bindings: 1 },
  { table: ACTIVITY_EVENTS_TABLE, where: 'wave_id = ?', bindings: 1 },
  { table: DROP_REACTIONS_TABLE, where: 'wave_id = ?', bindings: 1 }
];

/**
 * A purge step for the drop index's relay copies, run once per DM wave
 * after the wave steps. A relay can name a wave by its id in any case, by
 * its id without dashes, or by the derived id a subscription to every wave
 * uses (relayWaveKey), which `wave = ?` alone misses. `?` binds a list:
 * `keys`, the waves' relay keys; `names`, every name a relay may give
 * them (the id, without dashes, and the key).
 */
export interface LegacyDmRelayStep {
  readonly table: string;
  readonly where: string;
  readonly binds: 'keys' | 'names';
}

export const LEGACY_DM_RELAY_STEPS: readonly LegacyDmRelayStep[] = [
  // Every event the drop index read for the wave carries its key.
  { table: WAVE_RELAY_EVENTS_TABLE, where: 'wave_key in (?)', binds: 'keys' },
  // Rejected copies, kept whole, under the name the relay gave the wave.
  { table: WAVE_RELAY_REJECTS_TABLE, where: 'wave in (?)', binds: 'names' }
];

/** The fixed text every DM description drop is created with. */
export const DM_DESCRIPTION_DEFAULT_CONTENT = 'gm! :gm1:';

/**
 * Tables the description drop keeps: its row and its first part, reset to
 * the default text. Every other drop-keyed row of it is deleted.
 */
export const DESCRIPTION_DROP_KEPT_TABLES: readonly string[] = [
  DROPS_TABLE,
  DROPS_PARTS_TABLE
];

/**
 * Tables that reference DM drops or waves and are deliberately kept, with
 * the reason. None holds message content. Whether the owner also wants this
 * metadata gone is an open question of D146.
 */
export const LEGACY_DM_KEPT_TABLES: Readonly<Record<string, string>> = {
  [WAVES_TABLE]:
    'The conversation shell (name from member handles, group, creator, times); links keep resolving and show the history as deleted',
  [WAVES_ARCHIVE_TABLE]: 'Snapshots of the wave shell; no message content',
  [WAVES_METADATA_TABLE]: 'Wave settings; no message content',
  [USER_GROUPS_TABLE]: 'The DM membership group; no message content',
  [DELETED_DROPS_TABLE]:
    'Tombstones (id, wave, author, times) of drops deleted earlier; no content',
  [WAVE_METRICS_TABLE]: 'Counters; decremented by the purge',
  [WAVE_DROPPER_METRICS_TABLE]: 'Per-author counters; decremented by the purge',
  [WAVE_READER_METRICS_TABLE]: 'Read cursors and unread state; no content',
  [WAVE_CHAT_DROP_COOLDOWNS_TABLE]: 'Slow-mode timestamps; no content',
  [PINNED_WAVES_TABLE]: 'A member pinned the DM; no content',
  [PROFILE_WAVES_TABLE]: 'Profile wave pins; no content',
  [WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE]:
    'Notification preferences; no content',
  [WS_CONNECTIONS_TABLE]: 'Live socket subscriptions; no content',
  [IDENTITY_NOTIFICATIONS_TABLE]:
    'Deleted by drop and by wave through push cancellation, not by a plain step',
  [PUSH_NOTIFICATION_CANCELLATIONS_TABLE]:
    'Receives the cancelled notification ids so queued pushes are dropped',
  [DROP_FORGE_FUNDING_TABLE]:
    'Operational-wallet funding receipts and report acknowledgements; no message content, retained to prevent duplicate processing',
  [DROP_FORGE_JOBS_TABLE]:
    'Distribution job checkpoints and report acknowledgements; no message content, retained to prevent duplicate processing',
  [DROP_FORGE_READINESS_TABLE]:
    'Mint readiness checkpoints and Ops report acknowledgements; retained to prevent duplicate processing',
  [UNVERIFIED_MINT_PRICING_ALERTS_TABLE]:
    'On-chain mint pricing alert receipts retain deduplication history and contain blockchain references and delivery metadata only',
  [ATTACHMENTS_TABLE]:
    'Deleted only when no remaining drop links the attachment (shared assets survive)',
  [DROPS_TABLE]: 'Deleted by id after every drop-owned row is gone',
  [COMPETITION_ENTRIES_TABLE]:
    'DM waves are chat-only; any entry makes the purge refuse to run',
  [ART_CURATION_TOKEN_WATCHES_TABLE]:
    'Wave-level watch; any watch on a DM wave makes the purge refuse to run',
  [OFFICIAL_WAVES_TABLE]: 'Official wave registry; DMs are never official',
  [WAVE_CURATIONS_TABLE]: 'Curation group definitions; entries are purged',
  [WAVE_DROP_METRICS_REFRESH_REQUESTS_TABLE]:
    'Metrics refresh queue; no content',
  [WAVE_SCORE_REFRESH_REQUESTS_TABLE]: 'Score refresh queue; no content',
  [AD_SOURCES]:
    "An author's own deliberate import of their drop into artwork documentation; counted by the plan, kept pending the owner's call",
  [AD_DROP_LINKS]: 'Links of those imports; kept with them',
  [WAVE_RELAY_SUBSCRIPTIONS_TABLE]:
    "The drop index's place in each relay's log of a wave; no content"
};

/** DM waves with an open moderation report (reported before any purge). */
export const WAVES_WITH_OPEN_REPORTS_SQL = `select count(distinct d.wave_id) as c
  from ${CONTENT_MODERATION_REPORTS_TABLE} r
  join ${DROPS_TABLE} d on d.id = r.drop_id
  where r.status = 'OPEN' and d.wave_id in (${DM_WAVES_SQL})`;

/** Author-imported copies of DM drops in artwork documentation (reported). */
export const DOCUMENTATION_IMPORTS_SQL = `select count(*) as c from ${AD_SOURCES} s
  join ${AD_DROP_LINKS} l on l.drop_id = s.drop_id
  where l.wave_id in (${DM_WAVES_SQL})`;

/** Rows that must not exist in DM waves; the purge refuses while any do. */
export const LEGACY_DM_BLOCKERS: readonly { name: string; sql: string }[] = [
  {
    name: 'competition entries in DM waves',
    sql: `select count(*) as c from ${COMPETITION_ENTRIES_TABLE} where wave_id in (${DM_WAVES_SQL})`
  },
  {
    name: 'art curation watches on DM waves',
    sql: `select count(*) as c from ${ART_CURATION_TOKEN_WATCHES_TABLE} where wave_id in (${DM_WAVES_SQL})`
  },
  {
    name: 'waves whose parent is a DM wave',
    sql: `select count(*) as c from ${WAVES_TABLE} where parent_wave_id in (${DM_WAVES_SQL})`
  }
];

/** DM-flagged waves whose group flag disagrees; reported, never touched. */
export const INCONSISTENT_DM_WAVES_SQL = `select count(*) as c from ${WAVES_TABLE} w
  left join ${USER_GROUPS_TABLE} g on g.id = w.chat_group_id
  where (w.is_direct_message = 1) <> (coalesce(g.is_direct_message, 0) = 1)
    and (w.is_direct_message = 1 or g.is_direct_message = 1)`;
