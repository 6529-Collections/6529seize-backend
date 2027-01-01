import { inspect } from 'node:util';
import { PageSortDirection } from '@/api/page-request';
import {
  profileActivityLogColumns,
  voteActivityProjectionColumnsSql
} from '@/competitions/competition-vote-activity-history';
import {
  COMPETITION_VOTE_HISTORY_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE
} from '@/constants';
import { DbPoolName } from '@/db-query.options';
import {
  PROFILE_ACTIVITY_LOG_WAVE_INDEX,
  ProfileActivityLogType
} from '@/entities/IProfileActivityLog';
import { Logger } from '@/logging';
import { SqlExecutor } from '@/sql-executor';
import { Time } from '@/time';

const logger = Logger.get('WAVE_LOG_INDEX');
const RECHECK_MS = Time.minutes(1).toMillis();
const NEVER_CHECKED = { usable: false, checkedAt: Number.NEGATIVE_INFINITY };

let known = NEVER_CHECKED;
let checking: Promise<boolean> | undefined;
// Counts the times the index was forgotten, so a check that started before
// the latest one cannot bring the index back.
let forgotten = 0;

interface IndexColumn {
  readonly column_name: string;
  readonly is_visible: string;
}

async function indexVisible(db: SqlExecutor): Promise<boolean> {
  const rows = await db.execute<IndexColumn>(
    `select column_name as column_name, is_visible as is_visible
     from information_schema.statistics
     where table_schema = database() and table_name = :table and index_name = :index
     order by seq_in_index`,
    {
      table: PROFILES_ACTIVITY_LOGS_TABLE,
      index: PROFILE_ACTIVITY_LOG_WAVE_INDEX.name
    },
    { forcePool: DbPoolName.READ }
  );
  const { columns } = PROFILE_ACTIVITY_LOG_WAVE_INDEX;
  return (
    rows.length === columns.length &&
    rows.every(
      (row, position) =>
        row.column_name === columns[position] && row.is_visible === 'YES'
    )
  );
}

/**
 * Whether the (wave, type, created_at) index on the activity log is there to
 * use. dbMigrationsLoop builds it online in its own scope, so this code can
 * deploy before or after the build. A usable index is remembered for the
 * process; a missing one is looked for again at most once a minute, on the
 * read pool. The check only picks the faster read, so a failed check counts
 * as "not usable" and never fails the caller.
 */
export function waveLogIndexUsable(
  db: SqlExecutor,
  now: number = Time.currentMillis()
): Promise<boolean> {
  if (known.usable) return Promise.resolve(true);
  if (now - known.checkedAt < RECHECK_MS) return Promise.resolve(false);
  checking ??= checkIndex(db, now);
  return checking;
}

function checkIndex(db: SqlExecutor, now: number): Promise<boolean> {
  const startedAfter = forgotten;
  return indexVisible(db)
    .catch((error: unknown) => {
      logger.warn('wave_log_index_check_failed', {
        error: error instanceof Error ? error.message : inspect(error)
      });
      return false;
    })
    .then((usable) => {
      // The index was forgotten while this check ran: what it saw is older
      // than the refused read, so it changes nothing. The forget cleared
      // `checking` already; by now it may hold a newer check.
      if (startedAfter !== forgotten) return false;
      known = { usable, checkedAt: now };
      checking = undefined;
      // Once per process: shows when a running API starts using the index.
      if (usable) logger.info('wave_log_index_in_use');
      return usable;
    });
}

/**
 * The index went away under a running process: look for it again later. A
 * check still running started before the read was refused, so its answer is
 * dropped.
 */
export function forgetWaveLogIndex(now: number = Time.currentMillis()): void {
  forgotten += 1;
  checking = undefined;
  known = { usable: false, checkedAt: now };
}

/** MySQL refused a FORCE INDEX that names an index the table does not have. */
export function isMissingHintedIndex(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ER_KEY_DOES_NOT_EXITS'
  );
}

/** Test seam: forget the check, or pin its result. */
export function resetWaveLogIndexUsable(usable?: boolean): void {
  known =
    usable === undefined
      ? NEVER_CHECKED
      : { usable, checkedAt: Time.currentMillis() };
  checking = undefined;
  forgotten += 1;
}

export interface WaveLogsPage {
  readonly wave_id: string;
  readonly log_types: readonly string[];
  readonly sort_direction: PageSortDirection;
  readonly offset: number;
  readonly limit: number;
}

/**
 * A wave's logs, one branch per requested type. Each branch reads at most
 * offset + limit rows in order from an index: the activity log's
 * (wave, type, created_at) index, or vote history's (wave, created_at) index
 * for vote edits. Only those rows are merged and paged, so the cost no longer
 * grows with the wave's history.
 *
 * Rows of one second are ordered by source, then by vote sequence or log id.
 * Each branch orders its own rows the same way, so a branch's first
 * offset + limit rows always hold its share of the merged page.
 *
 * Both tie-breakers are the tables' primary keys (the log's id; vote
 * history's sequence, one auto-increment across all competitions), which
 * InnoDB keeps as the last column of each index. So every branch's order is
 * its index's order and names each row once: no branch sorts, and none reads
 * past its limit.
 */
export function waveLogsByTypeSql(
  page: WaveLogsPage,
  budgetMs: number
): { sql: string; params: Record<string, unknown> } {
  const direction = page.sort_direction;
  const columns = profileActivityLogColumns.join(', ');
  const params: Record<string, unknown> = {
    wave_id: page.wave_id,
    limit: page.limit,
    offset: page.offset,
    branch_limit: Math.min(page.offset + page.limit, Number.MAX_SAFE_INTEGER)
  };
  const branches = Array.from(new Set(page.log_types)).map((type, index) => {
    if (type === ProfileActivityLogType.DROP_VOTE_EDIT) {
      return `(select${voteActivityProjectionColumnsSql},
          1 activity_source, h.sequence activity_sequence
        from ${COMPETITION_VOTE_HISTORY_TABLE} h
        where h.activity_wave_id = :wave_id
        order by h.activity_created_at ${direction}, h.sequence ${direction}
        limit :branch_limit)`;
    }
    params[`log_type_${index}`] = type;
    return `(select ${columns}, 0 activity_source, 0 activity_sequence
        from ${PROFILES_ACTIVITY_LOGS_TABLE} force index (${PROFILE_ACTIVITY_LOG_WAVE_INDEX.name})
        where additional_data_2 = :wave_id and type = :log_type_${index}
        order by created_at ${direction}, id ${direction}
        limit :branch_limit)`;
  });
  return {
    sql: `select /*+ MAX_EXECUTION_TIME(${budgetMs}) */ ${columns} from (
        ${branches.join('\n        union all\n        ')}
      ) activity
      order by created_at ${direction}, activity_source ${direction},
        activity_sequence ${direction}, id ${direction}
      limit :limit offset :offset`,
    params
  };
}
