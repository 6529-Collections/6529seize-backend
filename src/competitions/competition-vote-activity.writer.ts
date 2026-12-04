import {
  COMPETITION_VOTE_HISTORY_TABLE,
  PROFILE_LATEST_LOG_TABLE
} from '@/constants';
import { SqlExecutor } from '@/sql-executor';
import { RequestContext } from '@/request.context';

/** A primary vote updates profile recency only after its history projection exists. */
export async function recordNativePrimaryVoteActivity(
  db: SqlExecutor,
  params: {
    competitionId: string;
    entryId: string;
    voterProfileId: string;
    occurredAt: number;
  },
  sequence: number,
  ctx: RequestContext
): Promise<void> {
  const timerName = 'recordNativePrimaryVoteActivity';
  if (!ctx.connection) {
    throw new Error('Native vote Activity requires a transaction');
  }
  ctx.timer?.start(timerName);
  try {
    const projection = await db.oneOrNull(
      `select sequence from ${COMPETITION_VOTE_HISTORY_TABLE}
         where sequence = :sequence and competition_id = :competitionId
           and entry_id = :entryId and activity_profile_id = :voterProfileId
           and activity_wave_id is not null and activity_created_at is not null`,
      { ...params, sequence },
      { wrappedConnection: ctx.connection }
    );
    if (!projection) {
      throw new Error('Primary vote is missing its activity projection');
    }
    await db.execute(
      `INSERT INTO ${PROFILE_LATEST_LOG_TABLE} (profile_id, latest_activity)
         VALUES (:voterProfileId, DATE_ADD('1970-01-01', INTERVAL :occurredAt MICROSECOND))
         ON DUPLICATE KEY UPDATE latest_activity = GREATEST(latest_activity, VALUES(latest_activity))`,
      {
        voterProfileId: params.voterProfileId,
        occurredAt: params.occurredAt * 1000
      },
      { wrappedConnection: ctx.connection }
    );
  } finally {
    ctx.timer?.stop(timerName);
  }
}
