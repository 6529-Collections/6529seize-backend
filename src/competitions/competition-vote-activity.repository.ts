import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE
} from '@/constants';
import { competitionEntryVisibleSql } from './competition-entry-visibility';
import { pageCompetitionVoteActivity } from './competition-vote-activity-time';
import { RequestContext } from '@/request.context';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import {
  archivedCompetitionVoteActivitySql,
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

export class CompetitionVoteActivityRepository extends LazyDbAccessCompatibleService {
  public async list(
    competitionId: string,
    offset: number,
    limit: number,
    ctx: RequestContext
  ): Promise<CompetitionVoteActivity[]> {
    const timerName = `${this.constructor.name}->list`;
    try {
      ctx.timer?.start(timerName);
      // Exclude exact linked IDs before pagination, including hidden entries.
      const candidates = await this.db.execute<CompetitionVoteActivity>(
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
        (SELECT 0 AS source_order, 0 AS sequence, log.target_id AS drop_id,
          log.profile_id AS voter_profile_id, log.additional_data_1 AS submitter_id,
          0 AS previous_value, 0 AS value,
          0 AS occurred_at,
          log.id AS legacy_id, log.created_at AS legacy_created_at, CAST(log.contents AS CHAR) AS legacy_contents, log.proxy_id
        FROM (${archivedCompetitionVoteActivitySql}) log
        WHERE log.competition_id = :competitionId AND log.type = :logType
          AND NOT EXISTS (
            SELECT 1 FROM ${COMPETITION_VOTE_HISTORY_TABLE} linked
            WHERE linked.competition_id = :competitionId
              AND linked.activity_only = 0
              AND log.id = CONCAT(linked.competition_id, ':', linked.sequence)
          )
        ORDER BY log.created_at DESC, log.id DESC LIMIT :candidateLimit)
      ) activity
      ORDER BY activity.source_order DESC, activity.sequence DESC, activity.legacy_id DESC`,
        {
          competitionId,
          logType: ProfileActivityLogType.DROP_VOTE_EDIT,
          candidateLimit: offset + limit
        },
        { wrappedConnection: ctx.connection }
      );
      return pageCompetitionVoteActivity(candidates, offset, limit);
    } finally {
      ctx.timer?.stop(timerName);
    }
  }
}

export const competitionVoteActivityRepository =
  new CompetitionVoteActivityRepository(dbSupplier);
