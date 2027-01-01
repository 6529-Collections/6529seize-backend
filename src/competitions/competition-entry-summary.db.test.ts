import 'reflect-metadata';
import {
  CHAIN_DECISIONS_TABLE,
  COMPETITION_CAPABILITIES_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITION_WINNER_VOTES_TABLE,
  COMPETITION_DECISION_WINNERS_TABLE,
  COMPETITIONS_TABLE
} from '@/constants';
import {
  CompetitionCapability,
  CompetitionEntryStatus
} from '@/entities/ICompetition';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { CompetitionEntrySummaryDb } from './competition-entry-summary.db';
import { CompetitionDropVotesDb } from './competition-drop-votes.db';
import { CompetitionRepository } from './competition.repository';
import { CompetitionEntry } from './competition.types';

const entries: CompetitionEntry[] = [
  'active',
  'recent',
  'older',
  'missing'
].map((id, index) => ({
  id,
  competition_id: 'competition',
  wave_id: 'wave',
  drop_id: `drop-${id}`,
  submitter_id: 'artist',
  status: index ? CompetitionEntryStatus.WINNER : CompetitionEntryStatus.ACTIVE,
  config_version: 1,
  submitted_at: 10 - index,
  rank: index ? 1 : null,
  won_at: index ? 100 - index : null,
  decision_id: index ? `decision-${id}` : null
}));
describeWithSeed(
  'batched entry summaries and winner pagination',
  [
    { table: COMPETITION_ENTRIES_TABLE, rows: entries },
    {
      table: COMPETITION_LEADERBOARD_ENTRIES_TABLE,
      rows: entries.map((entry) => ({
        competition_id: entry.competition_id,
        entry_id: entry.id,
        drop_id: entry.drop_id,
        rating: 12,
        decision_rating: 18,
        real_time_rating: 24,
        submitted_at: 1,
        updated_at: 1
      }))
    },
    {
      table: COMPETITION_VOTES_TABLE,
      rows: entries.flatMap((entry) =>
        [30, -20, 0, 5, 4, 3, 2].map((value, index) => ({
          id: `${entry.id}-${index}`,
          competition_id: entry.competition_id,
          entry_id: entry.id,
          voter_profile_id: `voter-${index}`,
          value,
          credit_spent: Math.abs(value),
          created_at: 1,
          updated_at: 1
        }))
      )
    },
    {
      table: COMPETITION_WINNER_VOTES_TABLE,
      rows: [
        {
          competition_id: 'competition',
          entry_id: 'recent',
          decision_id: 'decision-recent',
          voter_profile_id: 'voter-0',
          value: 40
        },
        {
          competition_id: 'competition',
          entry_id: 'older',
          decision_id: 'decision-older',
          voter_profile_id: 'voter-0',
          value: 0
        },
        {
          competition_id: 'competition',
          entry_id: 'missing',
          decision_id: 'other-decision',
          voter_profile_id: 'voter-0',
          value: 999
        }
      ]
    },
    {
      table: COMPETITION_DECISION_WINNERS_TABLE,
      rows: entries.slice(1).map((entry) => ({
        competition_id: entry.competition_id,
        entry_id: entry.id,
        decision_id: entry.decision_id,
        rank: 1,
        final_rating: 123,
        created_at: entry.won_at
      }))
    }
  ],
  () => {
    const batch = new CompetitionEntrySummaryDb(() => sqlExecutor);
    const single = new CompetitionDropVotesDb(() => sqlExecutor);
    const repository = new CompetitionRepository(() => sqlExecutor);
    it('handles an empty batch without issuing invalid SQL', async () => {
      expect(await batch.read('competition', [], null, {})).toEqual({
        totals: new Map(),
        scores: new Map(),
        voters: []
      });
    });
    it('matches individual current and at-decision vote reads including missing and zero snapshots', async () => {
      const result = await batch.read(
        'competition',
        entries.map((entry) => entry.id),
        'voter-0',
        {}
      );
      for (const entry of entries) {
        const expected = await single.totals(entry, 'voter-0', {});
        const actual = result.totals.get(entry.id);
        expect(Number(actual?.total ?? 0)).toBe(expected.total);
        expect(Number(actual?.count ?? 0)).toBe(expected.count);
        expect(Number(actual?.user_vote ?? 0)).toBe(expected.user_vote);
        expect(
          entry.status !== 'WINNER' || Number(actual?.snapshot_rows ?? 0) > 0
        ).toBe(expected.voters_count_available);
        const voters = await single.voters(entry, 0, 5, 'DESC', {});
        expect(
          result.voters
            .filter((voter) => voter.entry_id === entry.id)
            .map(({ voter_id, vote }) => ({ voter_id, vote: Number(vote) }))
        ).toEqual(
          voters.map(({ voter_id, vote }) => ({ voter_id, vote: Number(vote) }))
        );
      }
    });
    it('matches individual score projections and keeps winner final scores immutable', async () => {
      const result = await batch.read(
        'competition',
        entries.map((entry) => entry.id),
        null,
        {}
      );
      for (const entry of entries) {
        const score = await single.score(entry, {});
        const expected = entry.status === 'WINNER' ? 123 : 18;
        expect(score?.decision_rating).toBe(expected);
        expect(Number(result.scores.get(entry.id)?.decision_rating)).toBe(
          expected
        );
      }
    });
    it('falls back to current score for an older snapshot without a projection', async () => {
      await sqlExecutor.execute(
        `update ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} set decision_rating=null where entry_id='active'`
      );
      expect(await single.score(entries[0], {})).toMatchObject({
        decision_rating: 12
      });
      const result = await batch.read('competition', ['active'], null, {});
      expect(Number(result.scores.get('active')?.decision_rating)).toBe(12);
    });
    it('returns visible membership in requested order', async () => {
      expect(
        (
          await repository.findNativeEntriesByIds(
            'competition',
            ['recent', 'active'],
            {}
          )
        ).map((entry) => entry.id)
      ).toEqual(['recent', 'active']);
    });
    it('scopes summary and membership reads to the selected competition', async () => {
      const result = await batch.read(
        'other-competition',
        ['active', 'recent'],
        'voter-0',
        {}
      );
      expect(result.totals.size).toBe(0);
      expect(result.scores.size).toBe(0);
      expect(result.voters).toEqual([]);
      expect(
        await repository.findNativeEntriesByIds(
          'other-competition',
          ['active'],
          {}
        )
      ).toEqual([]);
    });
    it('paginates by win time descending rather than submission time', async () => {
      // The earlier submission wins later.
      await sqlExecutor.execute(
        `update ${COMPETITION_ENTRIES_TABLE} set won_at=200 where id='older'`
      );
      const page = {
        direction: 'DESC' as const,
        sort: 'won_at' as const,
        offset: 0,
        limit: 1
      };
      const first = await repository.listNativeEntries(
        'competition',
        page,
        {},
        [CompetitionEntryStatus.WINNER]
      );
      const next = await repository.listNativeEntries(
        'competition',
        { ...page, offset: 1 },
        {},
        [CompetitionEntryStatus.WINNER]
      );
      expect(first.data.map((entry) => entry.id)).toEqual(['older']);
      expect(first.has_more).toBe(true);
      expect(next.data.map((entry) => entry.id)).toEqual(['recent']);
    });
  }
);

const CHAIN_ID = `0x${'c1'.repeat(32)}`;
function competitionRow(id: string, chainId: string | null) {
  return {
    id,
    wave_id: `${id}-wave`,
    legacy_wave_id: null,
    chain_id: chainId,
    type: 'RANK',
    lifecycle: 'PUBLISHED',
    title: id,
    participation_config: {},
    voting_config: {},
    decision_config: { time_lock_ms: 1000 },
    winner_config: {},
    outcome_config: [],
    created_at: 1,
    updated_at: 1
  };
}
function activeEntry(id: string, competitionId: string): CompetitionEntry {
  return {
    id,
    competition_id: competitionId,
    wave_id: `${competitionId}-wave`,
    drop_id: `drop-${id}`,
    submitter_id: 'artist',
    status: CompetitionEntryStatus.ACTIVE,
    config_version: 1,
    submitted_at: 1,
    rank: null,
    won_at: null,
    decision_id: null
  };
}
const chainVoted = activeEntry('chain-voted', 'chain-competition');
const chainUnvoted = activeEntry('chain-unvoted', 'chain-competition');
const chainNoRuntime = activeEntry('chain-no-runtime', 'chain-competition');
const chainWinner: CompetitionEntry = {
  ...activeEntry('chain-winner', 'chain-competition'),
  status: CompetitionEntryStatus.WINNER,
  rank: 1,
  won_at: 5,
  decision_id: 'chain-decision'
};
const siteVoted = activeEntry('site-voted', 'site-competition');
const importedVoted = activeEntry('imported-voted', 'imported-competition');
const mainStageVoted = activeEntry('main-stage-voted', 'main-competition');
// An imported decision: its chain_id column stays null.
const chainDecision = (decisionId: string, competitionId: string) => ({
  decision_id: decisionId,
  legacy_id: competitionId,
  wave_id: `0x${'e1'.repeat(32)}`,
  status: 'published',
  kind: 'rank',
  next_result_time: 0,
  due: false,
  origin: 'legacy',
  height: 1,
  generation: 1,
  data: {}
});
const vote = (entry: CompetitionEntry, voter: string, value: number) => ({
  id: `${entry.id}-${voter}`,
  competition_id: entry.competition_id,
  entry_id: entry.id,
  voter_profile_id: voter,
  value,
  credit_spent: Math.abs(value),
  created_at: 1,
  updated_at: 1
});
const runtime = (entry: CompetitionEntry, total: number) => ({
  competition_id: entry.competition_id,
  entry_id: entry.id,
  real_time_rating: total,
  last_increased_at: 1,
  updated_at: 1
});

describeWithSeed(
  'entry totals of decisions the 6529 chain counts',
  [
    {
      table: COMPETITIONS_TABLE,
      rows: [
        competitionRow('chain-competition', CHAIN_ID),
        competitionRow('site-competition', null),
        competitionRow('imported-competition', null),
        competitionRow('main-competition', null)
      ]
    },
    {
      table: CHAIN_DECISIONS_TABLE,
      rows: [
        chainDecision(`0x${'d1'.repeat(32)}`, 'imported-competition'),
        chainDecision(`0x${'d2'.repeat(32)}`, 'main-competition')
      ]
    },
    {
      table: COMPETITION_CAPABILITIES_TABLE,
      rows: [
        {
          capability: CompetitionCapability.MAIN_STAGE,
          competition_id: 'main-competition',
          wave_id: 'main-competition-wave',
          assigned_at: 1
        }
      ]
    },
    {
      table: COMPETITION_ENTRIES_TABLE,
      rows: [
        chainVoted,
        chainUnvoted,
        chainNoRuntime,
        chainWinner,
        siteVoted,
        importedVoted,
        mainStageVoted
      ]
    },
    {
      // Voters without a 6529.io profile have no vote row.
      table: COMPETITION_VOTES_TABLE,
      rows: [
        vote(chainVoted, 'voter-a', 30),
        vote(chainVoted, 'voter-b', -5),
        vote(chainNoRuntime, 'voter-a', 7),
        vote(chainWinner, 'voter-b', 3),
        vote(siteVoted, 'voter-a', 9),
        vote(importedVoted, 'voter-a', 6),
        vote(mainStageVoted, 'voter-a', 8)
      ]
    },
    {
      table: COMPETITION_WINNER_VOTES_TABLE,
      rows: [
        {
          competition_id: chainWinner.competition_id,
          entry_id: chainWinner.id,
          decision_id: chainWinner.decision_id,
          voter_profile_id: 'voter-a',
          value: 40
        }
      ]
    },
    {
      table: COMPETITION_DECISION_WINNERS_TABLE,
      rows: [
        {
          competition_id: chainWinner.competition_id,
          entry_id: chainWinner.id,
          decision_id: chainWinner.decision_id,
          rank: 1,
          final_rating: 123,
          created_at: 5
        }
      ]
    },
    {
      table: COMPETITION_ENTRY_RUNTIME_TABLE,
      rows: [
        runtime(chainVoted, 500),
        runtime(chainUnvoted, 64),
        runtime(chainWinner, 777),
        runtime(siteVoted, 900),
        runtime(importedVoted, 600),
        runtime(mainStageVoted, 800)
      ]
    },
    {
      table: COMPETITION_LEADERBOARD_ENTRIES_TABLE,
      rows: [
        {
          competition_id: chainVoted.competition_id,
          entry_id: chainVoted.id,
          drop_id: chainVoted.drop_id,
          rating: 12,
          decision_rating: 18,
          real_time_rating: 500,
          rank: 1,
          published_at: 2,
          submitted_at: 1,
          updated_at: 2
        }
      ]
    }
  ],
  () => {
    const batch = new CompetitionEntrySummaryDb(() => sqlExecutor);
    const single = new CompetitionDropVotesDb(() => sqlExecutor);
    async function batchTotals(entries: CompetitionEntry[]) {
      const result = await batch.read(
        entries[0].competition_id,
        entries.map((entry) => entry.id),
        'voter-a',
        {}
      );
      return Object.fromEntries(
        entries.map((entry) => {
          const row = result.totals.get(entry.id);
          return [
            entry.id,
            row && {
              total: Number(row.total),
              count: Number(row.count),
              snapshot_rows: Number(row.snapshot_rows),
              user_vote: Number(row.user_vote)
            }
          ];
        })
      );
    }

    it('shows the chain total of an ACTIVE entry and counts voters from vote rows', async () => {
      expect(await batchTotals([chainVoted, chainUnvoted])).toEqual({
        [chainVoted.id]: {
          total: 500,
          count: 2,
          snapshot_rows: 2,
          user_vote: 30
        },
        [chainUnvoted.id]: {
          total: 64,
          count: 0,
          snapshot_rows: 0,
          user_vote: 0
        }
      });
      expect(await single.totals(chainVoted, 'voter-a', {})).toEqual({
        total: 500,
        count: 2,
        user_vote: 30,
        voters_count_available: true
      });
      expect(await single.totals(chainUnvoted, 'voter-a', {})).toEqual({
        total: 64,
        count: 0,
        user_vote: 0,
        voters_count_available: true
      });
      const voters = await batch.read(
        chainVoted.competition_id,
        [chainVoted.id, chainUnvoted.id],
        null,
        {}
      );
      expect(
        voters.voters.map(({ entry_id, voter_id, vote }) => ({
          entry_id,
          voter_id,
          vote: Number(vote)
        }))
      ).toEqual([
        { entry_id: chainVoted.id, voter_id: 'voter-a', vote: 30 },
        { entry_id: chainVoted.id, voter_id: 'voter-b', vote: -5 }
      ]);
    });

    it('shows the chain total of an ACTIVE entry of a decision imported from 6529.io', async () => {
      expect(await batchTotals([importedVoted])).toEqual({
        [importedVoted.id]: {
          total: 600,
          count: 1,
          snapshot_rows: 1,
          user_vote: 6
        }
      });
      expect(await single.totals(importedVoted, 'voter-a', {})).toEqual({
        total: 600,
        count: 1,
        user_vote: 6,
        voters_count_available: true
      });
    });

    it('keeps the vote-row sum where the decision has no chain id and no chain decision', async () => {
      expect(await batchTotals([siteVoted])).toEqual({
        [siteVoted.id]: { total: 9, count: 1, snapshot_rows: 1, user_vote: 9 }
      });
      expect(await single.totals(siteVoted, 'voter-a', {})).toMatchObject({
        total: 9,
        count: 1
      });
    });

    it('keeps the vote-row sum on the Main Stage, even with a chain decision', async () => {
      expect(await batchTotals([mainStageVoted])).toEqual({
        [mainStageVoted.id]: {
          total: 8,
          count: 1,
          snapshot_rows: 1,
          user_vote: 8
        }
      });
      expect(await single.totals(mainStageVoted, 'voter-a', {})).toMatchObject({
        total: 8,
        count: 1
      });
    });

    it('falls back to the vote-row sum when the entry has no runtime row', async () => {
      expect(await batchTotals([chainNoRuntime])).toEqual({
        [chainNoRuntime.id]: {
          total: 7,
          count: 1,
          snapshot_rows: 1,
          user_vote: 7
        }
      });
      expect(await single.totals(chainNoRuntime, 'voter-a', {})).toMatchObject({
        total: 7,
        count: 1
      });
    });

    it('keeps a WINNER on its winner votes and final rating', async () => {
      expect(await batchTotals([chainWinner])).toEqual({
        [chainWinner.id]: {
          total: 40,
          count: 1,
          snapshot_rows: 1,
          user_vote: 40
        }
      });
      expect(await single.totals(chainWinner, 'voter-a', {})).toEqual({
        total: 40,
        count: 1,
        user_vote: 40,
        voters_count_available: true
      });
      const result = await batch.read(
        chainWinner.competition_id,
        [chainWinner.id],
        null,
        {}
      );
      expect(Number(result.scores.get(chainWinner.id)?.rating)).toBe(123);
      expect(await single.score(chainWinner, {})).toMatchObject({
        rating: 123,
        decision_rating: 123
      });
    });

    it('keeps time-locked ratings on the board, and off it with no board row', async () => {
      const result = await batch.read(
        chainVoted.competition_id,
        [chainVoted.id, chainUnvoted.id],
        null,
        {}
      );
      const score = result.scores.get(chainVoted.id);
      expect(Number(score?.rating)).toBe(12);
      expect(Number(score?.decision_rating)).toBe(18);
      expect(await single.score(chainVoted, {})).toMatchObject({
        rating: 12,
        decision_rating: 18
      });
      expect(Number(result.totals.get(chainVoted.id)?.total)).toBe(500);
      // No board row: the rating stays the board's absence, not the total.
      const unboarded = result.scores.get(chainUnvoted.id);
      expect(Number(unboarded?.rating)).toBe(0);
      expect(Number(unboarded?.decision_rating)).toBe(0);
      expect(await single.score(chainUnvoted, {})).toBeNull();
    });
  }
);
