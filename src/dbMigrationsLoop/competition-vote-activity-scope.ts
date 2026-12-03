import { promisify } from 'node:util';
import { competitionVoteActivityMigrationRepository } from '@/competitions/competition-vote-activity-migration.repository';
import {
  isDbConnectionTargetComplete,
  resolveDbConnectionTargets
} from '@/db-iam-auth';
import { DbPoolName } from '@/db-query.options';
import {
  apiDbConnection,
  apiSqlExecutor,
  createApiDbPool
} from '@/db/api-sql-executor';
import { env } from '@/env';

export const COMPETITION_VOTE_ACTIVITY_SCHEMA =
  'competition-vote-activity-schema';
export const COMPETITION_VOTE_ACTIVITY_BACKFILL =
  'competition-vote-activity-backfill';
export const COMPETITION_VOTE_ACTIVITY_ENABLE_READS =
  'competition-vote-activity-enable-reads';
export const COMPETITION_VOTE_ACTIVITY_RETIRE_WRITES =
  'competition-vote-activity-retire-writes';
export const COMPETITION_VOTE_ACTIVITY_RESUME_WRITES =
  'competition-vote-activity-resume-writes';

const operations = {
  [COMPETITION_VOTE_ACTIVITY_ENABLE_READS]: 'enable-reads',
  [COMPETITION_VOTE_ACTIVITY_RETIRE_WRITES]: 'retire-writes',
  [COMPETITION_VOTE_ACTIVITY_RESUME_WRITES]: 'resume-writes'
} as const;

export function isCompetitionVoteActivityOperation(
  scope: unknown
): scope is
  | typeof COMPETITION_VOTE_ACTIVITY_BACKFILL
  | keyof typeof operations {
  return (
    scope === COMPETITION_VOTE_ACTIVITY_BACKFILL ||
    (typeof scope === 'string' &&
      Object.prototype.hasOwnProperty.call(operations, scope))
  );
}

export async function runCompetitionVoteActivityScope(
  scope: typeof COMPETITION_VOTE_ACTIVITY_BACKFILL | keyof typeof operations
) {
  let scanned = 0;
  if (scope === COMPETITION_VOTE_ACTIVITY_BACKFILL) {
    // Each batch commits its own cursor. Leave time for the last batch and
    // Lambda response even if the table needs more than one invocation.
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      const count =
        await competitionVoteActivityMigrationRepository.backfillNext();
      if (!count) break;
      scanned += count;
    }
  } else {
    await advanceVoteActivityCutover(operations[scope]);
  }
  const { backfill_complete, reads_enabled, writes_retired } =
    await competitionVoteActivityMigrationRepository.status({});
  return { scanned, backfill_complete, reads_enabled, writes_retired };
}

async function advanceVoteActivityCutover(
  action: (typeof operations)[keyof typeof operations]
): Promise<void> {
  const migration = competitionVoteActivityMigrationRepository;
  if (action === 'resume-writes') return migration.advance(action);

  // The migration Lambda's TypeORM executor only connects to the writer.
  // Check visibility through the same read target the API uses.
  const { read } = resolveDbConnectionTargets();
  if (!isDbConnectionTargetComplete(read)) {
    throw new Error('Vote activity cutover requires a configured read pool');
  }
  const pool = createApiDbPool(read, env.getIntOrThrow('DB_PORT'), 1);
  try {
    const reader = apiSqlExecutor({
      poolFor: () => DbPoolName.READ,
      connection: () => apiDbConnection(pool, DbPoolName.READ)
    });
    await migration.advance(action, reader);
  } finally {
    await promisify(pool.end.bind(pool))();
  }
}
