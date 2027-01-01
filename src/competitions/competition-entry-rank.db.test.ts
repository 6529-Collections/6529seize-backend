import 'reflect-metadata';
import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE
} from '@/constants';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { CompetitionRepository } from './competition.repository';
import { CompetitionEntry } from './competition.types';

const competitionId = 'competition';

function entry(
  id: string,
  status: CompetitionEntryStatus,
  storedRank: number | null,
  submittedAt: number
): CompetitionEntry {
  const won = status === CompetitionEntryStatus.WINNER;
  return {
    id,
    competition_id: competitionId,
    wave_id: 'wave',
    drop_id: `drop-${id}`,
    submitter_id: 'artist',
    status,
    config_version: 1,
    submitted_at: submittedAt,
    rank: storedRank,
    won_at: won ? 100 : null,
    decision_id: won ? 'decision' : null
  };
}

// The legacy migration left a stored rank on some active entries.
const entries = [
  entry('leader', CompetitionEntryStatus.ACTIVE, 9, 3),
  entry('runner', CompetitionEntryStatus.ACTIVE, null, 2),
  entry('unranked', CompetitionEntryStatus.ACTIVE, 4, 4),
  entry('winner', CompetitionEntryStatus.WINNER, 1, 1)
];

const leaderboardRanks: Record<string, number> = { leader: 1, runner: 2 };

const expectedRanks: Record<string, number | null> = {
  leader: 1,
  runner: 2,
  unranked: null,
  winner: 1
};

describeWithSeed(
  'competition entry ranks',
  [
    { table: COMPETITION_ENTRIES_TABLE, rows: entries },
    {
      table: COMPETITION_LEADERBOARD_ENTRIES_TABLE,
      rows: Object.entries(leaderboardRanks).map(([entryId, rank]) => ({
        competition_id: competitionId,
        entry_id: entryId,
        drop_id: `drop-${entryId}`,
        rating: 100 - rank,
        real_time_rating: 100 - rank,
        rank,
        submitted_at: 1,
        updated_at: 1
      }))
    }
  ],
  () => {
    const repository = new CompetitionRepository(() => sqlExecutor);

    function ranks(found: readonly CompetitionEntry[]) {
      return Object.fromEntries(found.map((it) => [it.id, it.rank]));
    }

    it('lists active entries at their leaderboard place and winners at the place they won', async () => {
      const page = await repository.listNativeEntries(
        competitionId,
        { direction: 'ASC', sort: 'submitted_at', offset: 0, limit: 10 },
        {}
      );
      expect(ranks(page.data)).toEqual(expectedRanks);
    });

    it('sorts active entries by leaderboard place, unranked last', async () => {
      const page = await repository.listNativeEntries(
        competitionId,
        { direction: 'ASC', sort: 'rank', offset: 0, limit: 10 },
        {},
        [CompetitionEntryStatus.ACTIVE]
      );
      expect(page.data.map((it) => it.id)).toEqual([
        'leader',
        'runner',
        'unranked'
      ]);
    });

    it('reads one entry with the same rank as the list', async () => {
      for (const { id } of entries) {
        const found = await repository.findNativeEntry(competitionId, id, {});
        expect(found?.rank).toBe(expectedRanks[id]);
      }
    });

    it('reads entries by ID with the same rank as the list', async () => {
      const found = await repository.findNativeEntriesByIds(
        competitionId,
        entries.map((it) => it.id),
        {}
      );
      expect(ranks(found)).toEqual(expectedRanks);
    });
  }
);
