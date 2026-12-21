import { profileActivityLogColumns } from '@/competitions/competition-vote-activity-history';
import {
  IDENTITY_CHAIN_MIRROR_STATE_TABLE,
  IDENTITY_CHAIN_RATING_EVENTS_TABLE
} from '@/constants';
import { DB_TEXT_COLLATION } from '@/db/db-collation';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import { HELP_BOT_CREDIT_CATEGORY } from '@/help-bot/help-bot.config';
import type { completedRatings } from '@/identity-chain-mirror/completed-ratings';
import type { ProfileLogSearchParams } from './profile-activity-logs.db';
import type { ProfileNicActivityPosition } from './profile-nic-activity.query';

type Window = NonNullable<Awaited<ReturnType<typeof completedRatings>>>;
type Query = { sql: string; params: Record<string, unknown> };

export type RatingActivity = {
  window: Window;
  target?: string;
  matter?: string;
  category?: string;
} & (
  | { profile: string; direction: 'incoming' | 'outgoing' | 'all' }
  | { profile: null; direction: 'network' }
);

/** Only identity REP and CIC have public chain history. Group searches still use the site's membership query. */
export async function ratingActivityFor(
  params: ProfileLogSearchParams,
  nic: boolean,
  load: typeof completedRatings,
  loadNetwork?: () => ReturnType<typeof completedRatings>
): Promise<RatingActivity | undefined> {
  const profile = params.profile_id || params.target_id;
  if (
    profile === '-' ||
    params.group_id ||
    (params.type?.length &&
      !params.type.includes(ProfileActivityLogType.RATING_EDIT)) ||
    (params.rating_matter && !['REP', 'CIC'].includes(params.rating_matter))
  )
    return;
  if (!profile) {
    if (
      nic ||
      params.group_id !== null ||
      params.profile_id !== undefined ||
      params.target_id !== undefined
    )
      return;
    const window = await loadNetwork?.();
    if (!window) return;
    return {
      window,
      profile: null,
      direction: 'network',
      matter: params.rating_matter,
      category: params.category
    };
  }
  const window = await load(profile);
  if (!window) return;
  const direction = params.profile_id
    ? params.includeProfileIdToIncoming
      ? 'all'
      : 'outgoing'
    : 'incoming';
  return {
    window,
    profile,
    direction,
    target: params.target_id,
    matter: nic ? 'CIC' : params.rating_matter,
    category: params.category
  };
}

function filters(scope: RatingActivity) {
  const conditions = [
    "ev.origin='OPERATION'",
    "ev.matter in ('CIC','REP')",
    'ev.rater_profile_id <> ev.target_profile_id',
    'ev.old_rating <> ev.new_rating',
    "(ev.matter <> 'REP' or lower(trim(ev.matter_category)) <> lower(:activityExcluded))"
  ];
  if (scope.direction === 'incoming')
    conditions.push('ev.target_profile_id = :activityProfile');
  if (scope.direction === 'outgoing')
    conditions.push('ev.rater_profile_id = :activityProfile');
  if (scope.direction === 'all')
    conditions.push(
      '(ev.rater_profile_id = :activityProfile or ev.target_profile_id = :activityProfile)'
    );
  if (scope.target) conditions.push('ev.target_profile_id = :activityTarget');
  if (scope.matter) conditions.push('ev.matter = :activityMatter');
  if (scope.category) conditions.push('ev.matter_category = :activityCategory');
  return conditions.join(' and ');
}

const eventColumns = [
  'height',
  'block_time_ms',
  'rater_profile_id',
  'target_profile_id',
  'matter',
  'matter_category',
  'old_rating',
  'new_rating',
  'origin'
] as const;
// JSON_TABLE otherwise inherits the client collation, which can differ from
// the indexed mirror columns even when both use utf8mb4.
const projectedText = `character set utf8mb4 collate ${DB_TEXT_COLLATION}`;
const pendingRows = `json_table(:activityPending, '$[*]' columns (
  height bigint path '$.height',
  block_time_ms bigint path '$.block_time_ms',
  rater_profile_id varchar(100) ${projectedText} path '$.rater_profile_id',
  target_profile_id varchar(100) ${projectedText} path '$.target_profile_id',
  matter varchar(50) ${projectedText} path '$.matter',
  matter_category varchar(100) ${projectedText} path '$.matter_category',
  old_rating bigint path '$.old_rating',
  new_rating bigint path '$.new_rating',
  origin varchar(32) ${projectedText} path '$.origin'
))`;

const eventId = `concat('rating-',sha2(json_array(:activityNetwork,ev.height,ev.rater_profile_id,ev.target_profile_id,ev.matter,ev.matter_category),256))`;
const eventDate = `date_add(cast('1970-01-01' as datetime),interval (ev.block_time_ms div 1000) second)`;
const selectedColumns = eventColumns.map((c) => 'ev.' + c).join(', ');
const mirrorJoin = `join ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} s
      on s.id='identity' and s.chain_id=:activityNetwork`;

function pendingEvents(scope: RatingActivity) {
  return `select ${selectedColumns} from ${pendingRows} ev
    ${mirrorJoin}
    where ev.height >= :activityFrom and s.events_next_height = :activityFrom
      and s.events_rebuild_height is null and ${filters(scope)}`;
}

// Slot time increases with height. An indexed prefix per direction therefore
// contains every strictly better second, but LIMIT can split a second (even one block
// can have many edits). Refill that second only, deduplicate by ledger PK, and
// leave the stable activity hash as the final tie breaker.
function durableEvents(
  scope: RatingActivity,
  order: 'ASC' | 'DESC',
  after: ProfileNicActivityPosition | null
) {
  const page = scope.direction === 'incoming' ? 'received' : 'given';
  const edge = `${page}_edge`;
  const last = order === 'ASC' ? 'max' : 'min';
  const cursor = after
    ? ` and (${eventDate} < :nicAfterTime or
        (${eventDate} = :nicAfterTime and ${eventId} < :nicAfterId))`
    : '';
  const criteria = `ev.height < s.events_next_height and ${filters(scope)}${cursor}`;
  const ledger = IDENTITY_CHAIN_RATING_EVENTS_TABLE;
  return {
    ctes: `${page} as (
      select ev.id, ev.block_time_ms from ${ledger} ev
      ${mirrorJoin}
      where ${criteria}
      order by ev.height ${order} limit :activityCandidates
    ), ${edge} as (
      select (${last}(block_time_ms) div 1000) * 1000 as first_ms
      from ${page} having count(*) = :activityCandidates
    )`,
    rows: `select ${selectedColumns} from (
      select id from ${page}
      union distinct
      select ev.id from ${ledger} ev force index (idx_identity_chain_rating_events_time)
      ${mirrorJoin}
      where ev.block_time_ms between (select first_ms from ${edge})
        and (select first_ms + 999 from ${edge})
        and ${criteria}
    ) selected straight_join ${ledger} ev on ev.id = selected.id`
  };
}

function boundary(after: ProfileNicActivityPosition | null) {
  if (!after) return '';
  return 'where created_at < :nicAfterTime or (created_at = :nicAfterTime and id < :nicAfterId)';
}

/** Use the same event key before and after the follower catches up. The mirror
 * cursor and its events are read in one SQL statement. A moved cursor discards
 * the old head overlay. Page and cursor boundaries apply to the merged stream. */
export function withRatingActivity(
  query: Query,
  scope: RatingActivity | undefined,
  order: 'ASC' | 'DESC',
  nic?: { after: ProfileNicActivityPosition | null }
): Query {
  if (!scope || nic?.after?.createdAt === null) return query;
  const offset = nic ? 0 : Number(query.params.offset);
  const size = Number(nic ? query.params.nicLimit : query.params.limit);
  const columns = profileActivityLogColumns.join(', ');
  const cursorColumn = nic
    ? ", date_format(created_at, '%Y-%m-%d %H:%i:%s') as nic_cursor_created_at"
    : '';
  const pending = scope.window.events.map((e) =>
    Object.fromEntries(eventColumns.map((key) => [key, e[key]]))
  );
  const directions: RatingActivity[] =
    scope.direction === 'all'
      ? [
          { ...scope, direction: 'outgoing' },
          { ...scope, direction: 'incoming' }
        ]
      : [scope];
  const durable = directions.map((branch) =>
    durableEvents(branch, order, nic?.after ?? null)
  );
  const sources = durable.map(({ rows }) => rows);
  if (pending.length) sources.push(pendingEvents(scope));
  return {
    sql: `with site_activity as (${query.sql}),
    ${durable.map(({ ctes }) => ctes).join(',\n    ')},
    event_rows as (${sources.join(' union all ')}),
    network_activity as (
      select ${eventId} as id,
        rater_profile_id as profile_id, target_profile_id as target_id,
        cast(json_object('old_rating',old_rating,'new_rating',new_rating,
         'rating_matter',matter,'rating_category',matter_category) as char) as contents,
        'RATING_EDIT' as type, null as proxy_id,
        ${eventDate} as created_at,
        matter as additional_data_1,matter_category as additional_data_2,null as competition_id
      from event_rows ev
    ), combined_activity as (
      select ${columns} from site_activity
      union all
      (select ${columns} from network_activity ${boundary(nic?.after ?? null)}
       order by created_at ${order}, id ${order} limit :activityCandidates)
    )
    select ${columns}${cursorColumn} from combined_activity
      order by created_at ${order}, id ${order}
      limit :activityLimit offset :activityOffset`,
    params: {
      ...query.params,
      ...(nic ? {} : { offset: 0, limit: size + offset }),
      activityNetwork: scope.window.network,
      activityFrom: scope.window.from,
      activityPending: JSON.stringify(pending),
      activityProfile: scope.profile,
      activityMatter: scope.matter,
      activityCategory: scope.category,
      activityTarget: scope.target,
      activityExcluded: HELP_BOT_CREDIT_CATEGORY,
      activityLimit: size,
      activityCandidates: size + offset,
      activityOffset: offset
    }
  };
}
