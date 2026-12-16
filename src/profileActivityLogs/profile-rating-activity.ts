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

export interface RatingActivity {
  window: Window;
  profile: string;
  direction: 'incoming' | 'outgoing' | 'all';
  target?: string;
  matter?: string;
  category?: string;
}

/** Only identity REP and CIC have public chain history. Group searches still use the site's membership query. */
export async function ratingActivityFor(
  params: ProfileLogSearchParams,
  nic: boolean,
  load: typeof completedRatings
): Promise<RatingActivity | undefined> {
  const profile = params.profile_id || params.target_id;
  if (
    !profile ||
    profile === '-' ||
    params.group_id ||
    (params.type?.length &&
      !params.type.includes(ProfileActivityLogType.RATING_EDIT)) ||
    (params.rating_matter && !['REP', 'CIC'].includes(params.rating_matter))
  )
    return;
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

function events(scope: RatingActivity, pending: boolean) {
  const table = pending ? pendingRows : IDENTITY_CHAIN_RATING_EVENTS_TABLE;
  const condition = pending
    ? 'ev.height >= :activityFrom and s.events_next_height = :activityFrom and s.events_rebuild_height is null'
    : 'ev.height < s.events_next_height';
  return `select ${eventColumns.map((c) => 'ev.' + c).join(', ')}
    from ${table} ev
    join ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} s on s.id='identity' and s.chain_id=:activityNetwork
    where ${condition} and ${filters(scope)}`;
}

function boundary(after: ProfileNicActivityPosition | null) {
  if (!after) return '';
  if (after.createdAt === null) return 'where false';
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
  if (!scope) return query;
  const offset = nic ? 0 : Number(query.params.offset);
  const size = Number(nic ? query.params.nicLimit : query.params.limit);
  const columns = profileActivityLogColumns.join(', ');
  const cursorColumn = nic
    ? ", date_format(created_at, '%Y-%m-%d %H:%i:%s') as nic_cursor_created_at"
    : '';
  const pending = scope.window.events.map((e) =>
    Object.fromEntries(eventColumns.map((key) => [key, e[key]]))
  );
  const sources = [events(scope, false)];
  if (pending.length) sources.push(events(scope, true));
  return {
    sql: `with site_activity as (${query.sql}),
    event_rows as (${sources.join(' union all ')}),
    network_activity as (
      select concat('rating-',sha2(json_array(:activityNetwork,height,rater_profile_id,target_profile_id,matter,matter_category),256)) as id,
        rater_profile_id as profile_id, target_profile_id as target_id,
        cast(json_object('old_rating',old_rating,'new_rating',new_rating,
         'rating_matter',matter,'rating_category',matter_category) as char) as contents,
        'RATING_EDIT' as type, null as proxy_id,
        date_add(cast('1970-01-01' as datetime),interval (block_time_ms div 1000) second) as created_at,
        matter as additional_data_1,matter_category as additional_data_2,null as competition_id
      from event_rows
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
