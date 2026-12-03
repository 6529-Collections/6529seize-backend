import { competitionVoteActivityMigrationRepository } from '@/competitions/competition-vote-activity-migration.repository';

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
    await competitionVoteActivityMigrationRepository.advance(operations[scope]);
  }
  const { backfill_complete, reads_enabled, writes_retired } =
    await competitionVoteActivityMigrationRepository.status({});
  return { scanned, backfill_complete, reads_enabled, writes_retired };
}
