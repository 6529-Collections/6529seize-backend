import {
  COMPETITION_VOTE_HISTORY_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE
} from '@/constants';

export const profileActivityLogColumns = [
  'id',
  'profile_id',
  'target_id',
  'contents',
  'type',
  'proxy_id',
  'created_at',
  'additional_data_1',
  'additional_data_2',
  'competition_id'
];

/** Match the DATETIME stored by the original activity writer. */
export const voteActivityDateSql =
  "date_add('1970-01-01', interval (:occurredAt * 1000) microsecond)";

export const voteActivityColumns = `activity_wave_id, activity_created_at,
  activity_profile_id, activity_target_id, activity_proxy_id, activity_author_id`;

export function voteActivityValuesSql(proxy: ':proxyId' | 'null'): string {
  const fields = [
    voteActivityDateSql,
    ':voterProfileId',
    ':dropId',
    proxy,
    ':submitterId'
  ];
  return [
    ':activityWaveId',
    ...fields.map((field) => `if(:activityWaveId is null, null, ${field})`)
  ].join(', ');
}

export function legacyVoteActivityValue(alias: string, column: string): string {
  const legacyValue = `json_extract(${alias}.legacy_activity,'$.${column}')`;
  return `case
    when json_type(${legacyValue}) = 'NULL' then null
    else json_unquote(${legacyValue})
  end`;
}

function activityValue(column: string, nativeValue: string): string {
  return `case when h.legacy_activity is null then ${nativeValue}
    else ${legacyVoteActivityValue('h', column)} end`;
}

/**
 * The old wave and profile log shape for vote activity. Historical log fields
 * come from the original record. New events use the accepted vote mutation.
 */
export const voteActivityProjectionColumnsSql = `
    coalesce(h.legacy_activity_id, concat(h.competition_id, ':', h.sequence)) id,
    h.activity_profile_id profile_id,
    h.activity_target_id target_id,
    ${activityValue(
      'contents',
      "cast(json_remove(h.contents, '$.chain') as char)"
    )} contents,
    'DROP_VOTE_EDIT' type,
    h.activity_proxy_id proxy_id,
    h.activity_created_at created_at,
    h.activity_author_id additional_data_1,
    h.activity_wave_id additional_data_2,
    ${activityValue('competition_id', 'h.competition_id')} competition_id`;

const voteActivityProjectionSql = `
  select${voteActivityProjectionColumnsSql}
  from ${COMPETITION_VOTE_HISTORY_TABLE} h`;

export const competitionVoteActivityLogsSql = `${voteActivityProjectionSql}
  where h.activity_wave_id is not null`;

const archivedCompetitionVoteActivityRowsSql = `
  from ${COMPETITION_VOTE_HISTORY_TABLE} h
  where h.activity_only = 1 and h.competition_id = :competitionId`;

export const archivedCompetitionVoteActivitySql = `
  select${voteActivityProjectionColumnsSql}${archivedCompetitionVoteActivityRowsSql}`;

/**
 * The same rows with the id as stored, read through one of the retained-log
 * indexes, which hold that column. MySQL ignores the hint while the index is
 * missing, so the read works before the index is built.
 */
export function archivedCompetitionVoteActivityByIndexSql(
  index: string
): string {
  return `
  select /*+ INDEX(h ${index}) */${voteActivityProjectionColumnsSql},
    h.legacy_activity_id stored_id${archivedCompetitionVoteActivityRowsSql}`;
}

export const profileActivityWithVoteHistorySql = `(
  select ${profileActivityLogColumns.join(', ')} from ${PROFILES_ACTIVITY_LOGS_TABLE}
  where type <> 'DROP_VOTE_EDIT'
  union all
  ${competitionVoteActivityLogsSql}
)`;
