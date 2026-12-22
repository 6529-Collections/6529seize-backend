import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  WAVES_CHAIN_MIRROR_EVENTS_TABLE
} from '@/constants';
import { competitionEntryVisibleSql } from './competition-entry-visibility';
import { pageCompetitionVoteActivity } from './competition-vote-activity-time';
import { RequestContext } from '@/request.context';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import {
  COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX,
  COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX
} from '@/entities/ICompetitionRuntime';
import {
  archivedCompetitionVoteActivityByIndexSql,
  legacyVoteActivityValue
} from './competition-vote-activity-history';

export interface CompetitionVoteActivity {
  readonly sequence: number | string;
  readonly drop_id: string;
  readonly voter_profile_id: string;
  readonly submitter_id: string | null;
  readonly previous_value: number | string;
  readonly value: number | string;
  readonly occurred_at: number | string | null;
  readonly legacy_id?: string | null;
  readonly legacy_created_at?: Date | string | null;
  readonly legacy_contents?: string | null;
  readonly proxy_id?: string | null;
}

export interface VoteHistoryTail {
  readonly network: string;
  readonly from: number;
  readonly changes: readonly (CompetitionVoteActivity & {
    height: number;
    seq: number;
  })[];
  readonly included: number[];
}

// Read the committed event positions in the same snapshot as the two
// authorized history prefixes. Sequence numbers above the index are local
// to the filtered chain feed and must never match an indexed marker.
const committedPositions = `UNION ALL
  SELECT 2 AS source_order, proposed.idx AS sequence, NULL, NULL, NULL,
         NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM JSON_TABLE(:positions, '$[*]' COLUMNS (
      idx FOR ORDINALITY, h BIGINT PATH '$[0]', s INT PATH '$[1]'
    )) proposed
    JOIN ${WAVES_CHAIN_MIRROR_EVENTS_TABLE} applied
      ON applied.network=:network AND applied.height=proposed.h AND applied.seq=proposed.s
    WHERE proposed.h < :fromHeight`;

function markerPairs(tail: VoteHistoryTail) {
  // Keep the single-snapshot statement within the proxy's 16 KB limit.
  const pairs = JSON.stringify(
    tail.changes.map(({ height, seq }) => [height, seq])
  );
  if (pairs.length > 8000) throw new Error('Vote marker query budget');
  return pairs;
}

type HistoryCandidate = CompetitionVoteActivity & {
  source_order: number | string;
};

// A retained log is hidden when a native vote of the competition has its id,
// `<competition>:<sequence>`. The id names the vote's sequence, so the join
// is one primary-key lookup per log; the full comparison still decides. This
// is the exact link the backfill of these rows used. It is an outer join and
// not NOT EXISTS because MySQL may answer NOT EXISTS by first collecting every
// native vote of the competition.
const linkedNativeVoteJoinSql = `LEFT JOIN ${COMPETITION_VOTE_HISTORY_TABLE} linked
          ON linked.sequence = CASE WHEN log.id REGEXP ':[0-9]{1,19}$'
              THEN CAST(SUBSTRING_INDEX(log.id, ':', -1) AS UNSIGNED) END
            AND linked.competition_id = :competitionId
            AND linked.activity_only = 0
            AND log.id = CONCAT(linked.competition_id, ':', linked.sequence)`;

/**
 * A competition's newest retained logs, at most a page's candidates. Logs
 * that kept their original id are read newest first from the retained-time
 * index, which holds the same order, so the read stops after the candidates
 * instead of sorting the whole archive. A log without a stored id sorts by an
 * id built from its sequence, which no index holds; such logs are found
 * through the retained-id index and all of them are sorted on every read. The
 * backfill stored every log's id, so none are expected. Each part holds its
 * first candidates in the archive's order, so together they hold the
 * archive's first candidates.
 */
function retainedLogsSql(storedId: boolean): string {
  const index = storedId
    ? COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX
    : COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX;
  return `(SELECT 0 AS source_order, 0 AS sequence, log.target_id AS drop_id,
          log.profile_id AS voter_profile_id, log.additional_data_1 AS submitter_id,
          0 AS previous_value, 0 AS value,
          0 AS occurred_at,
          log.id AS legacy_id, log.created_at AS legacy_created_at, CAST(log.contents AS CHAR) AS legacy_contents, log.proxy_id
        FROM (${archivedCompetitionVoteActivityByIndexSql(index.name)}) log
        ${linkedNativeVoteJoinSql}
        WHERE log.competition_id = :competitionId AND log.type = :logType
          AND log.stored_id IS ${storedId ? 'NOT NULL' : 'NULL'}
          AND linked.sequence IS NULL
        ORDER BY log.created_at DESC, ${storedId ? 'log.stored_id' : 'log.id'} DESC LIMIT :candidateLimit)`;
}

export function combineHistory(
  candidates: HistoryCandidate[],
  tail: VoteHistoryTail
) {
  const marked = new Set(
    candidates
      .filter((row) => Number(row.source_order) === 2)
      .map((row) => Number(row.sequence))
  );
  const extra = tail.changes.filter((_, i) => {
    if (marked.has(i + 1)) return false;
    tail.included.push(i);
    return true;
  });
  return [
    ...extra.reverse(),
    ...candidates.filter((row) => Number(row.source_order) !== 2)
  ];
}

export class CompetitionVoteActivityRepository extends LazyDbAccessCompatibleService {
  public async list(
    competitionId: string,
    offset: number,
    limit: number,
    ctx: RequestContext,
    tail?: VoteHistoryTail
  ): Promise<CompetitionVoteActivity[]> {
    const timerName = `${this.constructor.name}->list`;
    try {
      ctx.timer?.start(timerName);
      // Exclude exact linked IDs before pagination, including hidden entries.
      const candidates = await this.db.execute<HistoryCandidate>(
        `SELECT activity.* FROM (
        (SELECT 1 AS source_order, history.sequence,
          COALESCE(entry.drop_id,history.drop_id,history.activity_target_id) AS drop_id,
          history.voter_profile_id,
          COALESCE(entry.submitter_id,history.submitter_id,history.activity_author_id) AS submitter_id,
          history.previous_value, history.value, history.occurred_at,
          NULL AS legacy_id, NULL AS legacy_created_at,
          CASE
            WHEN history.legacy_activity IS NOT NULL
              THEN ${legacyVoteActivityValue('history', 'contents')}
            WHEN history.activity_wave_id IS NOT NULL
              THEN CAST(JSON_REMOVE(history.contents, '$.chain') AS CHAR)
            ELSE CAST(history.contents AS CHAR)
          END AS legacy_contents,
          COALESCE(history.activity_proxy_id, history.proxy_id) AS proxy_id
        FROM ${COMPETITION_VOTE_HISTORY_TABLE} history
        LEFT JOIN ${COMPETITION_ENTRIES_TABLE} entry
          ON entry.competition_id = history.competition_id AND entry.id = history.entry_id
        WHERE history.competition_id = :competitionId AND history.activity_only = 0
          AND (${competitionEntryVisibleSql('entry')}
          OR (entry.id IS NULL AND COALESCE(history.drop_id,history.activity_target_id) IS NOT NULL))
        ORDER BY history.occurred_at DESC, history.sequence DESC LIMIT :candidateLimit)
        UNION ALL
        ${retainedLogsSql(true)}
        UNION ALL
        ${retainedLogsSql(false)}
        ${tail?.changes.length ? committedPositions : ''}
      ) activity
      ORDER BY activity.source_order DESC, activity.sequence DESC, activity.legacy_id DESC`,
        {
          competitionId,
          logType: ProfileActivityLogType.DROP_VOTE_EDIT,
          candidateLimit: offset + limit,
          ...(tail?.changes.length
            ? {
                network: tail.network,
                fromHeight: tail.from,
                positions: markerPairs(tail)
              }
            : {})
        },
        { wrappedConnection: ctx.connection }
      );
      return pageCompetitionVoteActivity(
        tail ? combineHistory(candidates, tail) : candidates,
        offset,
        limit
      );
    } finally {
      ctx.timer?.stop(timerName);
    }
  }
}

export const competitionVoteActivityRepository =
  new CompetitionVoteActivityRepository(dbSupplier);
