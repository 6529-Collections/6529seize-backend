import {
  legacyCompetitionId,
  legacyCompetitionEntryId,
  legacyCompetitionDecisionId
} from '@/competitions/competition-id';
import { seedNativeOriginalPrimaryFixture } from '@/tests/fixtures/native-competition.fixture';
import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITION_SCORE_HISTORY_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITION_DECISIONS_TABLE,
  COMPETITION_DECISION_WINNERS_TABLE,
  COMPETITION_WINNER_VOTES_TABLE
} from '@/constants';
import { CompetitionRepository } from '@/competitions/competition.repository';
import 'reflect-metadata';
import fc from 'fast-check';
import {
  CHAIN_DECISIONS_TABLE,
  COMPETITION_CAPABILITIES_TABLE,
  COMPETITIONS_TABLE,
  DROP_RANK_TABLE,
  DROP_REAL_VOTE_IN_TIME_TABLE,
  DROP_VOTER_STATE_TABLE,
  DROPS_TABLE,
  WAVE_LEADERBOARD_ENTRIES_TABLE,
  WAVES_DECISION_WINNER_DROPS_TABLE,
  WINNER_DROP_VOTER_VOTES_TABLE
} from '@/constants';
import { DropType } from '@/entities/IDrop';
import { CompetitionCapability } from '@/entities/ICompetition';
import { WaveType } from '@/entities/IWave';
import { Time } from '@/time';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { DropVotingDb } from './drop-voting.db';

describe('DropVotingDb.getDropV2SubmissionVotingSummaries', () => {
  function createSummaryRow(overrides: Record<string, unknown>) {
    return {
      drop_id: 'drop-1',
      status: DropType.PARTICIPATORY,
      wave_type: 'APPROVE',
      winning_min_threshold: 100,
      time_lock_ms: null,
      is_open: 1,
      over_threshold_since_ms: null,
      won_at: null,
      total_votes_given: 99,
      current_calculated_vote: 99,
      predicted_final_vote: 99,
      voters_count: 1,
      place: 1,
      forbid_negative_votes: 0,
      ...overrides
    };
  }

  it('does not query real vote history when no drop is currently over threshold', async () => {
    const execute = jest.fn().mockResolvedValueOnce([createSummaryRow({})]);
    const service = new DropVotingDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await service.getDropV2SubmissionVotingSummaries(
      ['drop-1'],
      {}
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).not.toContain(
      DROP_REAL_VOTE_IN_TIME_TABLE
    );
    expect(result['drop-1']?.over_threshold_since_ms).toBeNull();
  });

  it('queries real vote history only for current over-threshold candidates', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([
        createSummaryRow({
          drop_id: 'over-threshold-drop',
          total_votes_given: 101
        }),
        createSummaryRow({
          drop_id: 'below-threshold-drop',
          total_votes_given: 99
        })
      ])
      .mockResolvedValueOnce([
        {
          drop_id: 'over-threshold-drop',
          over_threshold_since_ms: 1234
        }
      ]);
    const service = new DropVotingDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await service.getDropV2SubmissionVotingSummaries(
      ['over-threshold-drop', 'below-threshold-drop'],
      {}
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1][1]).toMatchObject({
      dropIds: ['over-threshold-drop']
    });
    expect(result['over-threshold-drop']?.over_threshold_since_ms).toBe(1234);
    expect(result['below-threshold-drop']?.over_threshold_since_ms).toBeNull();
  });
});

const repo = new DropVotingDb(() => sqlExecutor);
const ctx: RequestContext = { timer: undefined };

const realtimeWave = aWave(
  {
    type: WaveType.APPROVE,
    voting_period_start: 1,
    voting_period_end: 9999999999999,
    winning_min_threshold: 100,
    forbid_negative_votes: true
  },
  { id: 'summary-realtime-wave', serial_no: 1, name: 'Realtime Summary' }
);

const timeLockedWave = aWave(
  {
    type: WaveType.RANK,
    voting_period_start: 1,
    voting_period_end: 9999999999999,
    time_lock_ms: 1000
  },
  { id: 'summary-time-locked-wave', serial_no: 2, name: 'Weighted Summary' }
);

const winnerWave = aWave(
  {
    type: WaveType.APPROVE,
    voting_period_start: 1,
    voting_period_end: 9999999999999
  },
  { id: 'summary-winner-wave', serial_no: 3, name: 'Winner Summary' }
);

const otherTimeLockedWave = aWave(
  { type: WaveType.RANK, time_lock_ms: 1000 },
  { id: 'summary-other-weighted-wave', serial_no: 4, name: 'Other Weighted' }
);

async function insertDrop({
  id,
  waveId,
  dropType,
  createdAt
}: {
  id: string;
  waveId: string;
  dropType: DropType;
  createdAt: number;
}) {
  await sqlExecutor.execute(
    `
      insert into ${DROPS_TABLE} (
        id,
        wave_id,
        author_id,
        created_at,
        updated_at,
        title,
        parts_count,
        reply_to_drop_id,
        reply_to_part_id,
        drop_type,
        signature,
        hide_link_preview
      )
      values (
        :id,
        :waveId,
        'summary-author',
        :createdAt,
        null,
        null,
        1,
        null,
        null,
        :dropType,
        null,
        false
      )
    `,
    { id, waveId, createdAt, dropType }
  );
  const competitionId = legacyCompetitionId(waveId);
  await sqlExecutor.execute(
    `insert into ${COMPETITION_ENTRIES_TABLE} (id,competition_id,wave_id,drop_id,submitter_id,status,config_version,submitted_at) values (:entryId,:competitionId,:waveId,:id,'summary-author',:status,1,:createdAt)`,
    {
      entryId: legacyCompetitionEntryId(competitionId, id),
      competitionId,
      waveId,
      id,
      createdAt,
      status: dropType === DropType.WINNER ? 'WINNER' : 'ACTIVE'
    }
  );
}

async function insertDropRank({
  dropId,
  waveId,
  vote,
  lastIncreased
}: {
  dropId: string;
  waveId: string;
  vote: number;
  lastIncreased: number;
}) {
  const competitionId = legacyCompetitionId(waveId);
  await sqlExecutor.execute(
    `insert into ${COMPETITION_ENTRY_RUNTIME_TABLE} (competition_id,entry_id,real_time_rating,last_increased_at,updated_at) values (:competitionId,:entryId,:vote,:lastIncreased,:lastIncreased)`,
    {
      competitionId,
      entryId: legacyCompetitionEntryId(competitionId, dropId),
      vote,
      lastIncreased
    }
  );
}

async function insertVoteState({
  voterId,
  dropId,
  waveId,
  votes
}: {
  voterId: string;
  dropId: string;
  waveId: string;
  votes: number;
}) {
  const competitionId = legacyCompetitionId(waveId);
  await sqlExecutor.execute(
    `insert into ${COMPETITION_VOTES_TABLE} (id,competition_id,entry_id,voter_profile_id,value,credit_spent,created_at,updated_at) values (uuid(),:competitionId,:entryId,:voterId,:votes,abs(:votes),1,1)`,
    {
      competitionId,
      entryId: legacyCompetitionEntryId(competitionId, dropId),
      voterId,
      votes
    }
  );
}

async function insertRealVote({
  dropId,
  waveId,
  timestamp,
  vote
}: {
  dropId: string;
  waveId: string;
  timestamp: number;
  vote: number;
}) {
  const competitionId = legacyCompetitionId(waveId);
  const [row] = await sqlExecutor.execute<{ sequence: number }>(
    `select coalesce(max(sequence),0)+1 as sequence from ${COMPETITION_SCORE_HISTORY_TABLE} where competition_id=:competitionId and kind='AGGREGATE'`,
    { competitionId }
  );
  await sqlExecutor.execute(
    `insert into ${COMPETITION_SCORE_HISTORY_TABLE} (competition_id,kind,sequence,entry_id,drop_id,voter_profile_id,value,occurred_at) values (:competitionId,'AGGREGATE',:sequence,:entryId,:dropId,'',:vote,:timestamp)`,
    {
      competitionId,
      sequence: row.sequence,
      entryId: legacyCompetitionEntryId(competitionId, dropId),
      dropId,
      vote,
      timestamp
    }
  );
}

async function insertLeaderboardEntry({
  dropId,
  waveId,
  vote,
  timestamp,
  voteOnDecisionTime
}: {
  dropId: string;
  waveId: string;
  vote: number;
  timestamp: number;
  voteOnDecisionTime: number;
}) {
  const competitionId = legacyCompetitionId(waveId);
  await sqlExecutor.execute(
    `insert into ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} (competition_id,entry_id,drop_id,rating,real_time_rating,submitted_at,updated_at,ordering_time,decision_rating,published_at) values (:competitionId,:entryId,:dropId,:vote,0,1,:timestamp,:timestamp,:voteOnDecisionTime,:timestamp)`,
    {
      competitionId,
      entryId: legacyCompetitionEntryId(competitionId, dropId),
      dropId,
      vote,
      timestamp,
      voteOnDecisionTime
    }
  );
}

async function insertWinner(
  dropId: string,
  waveId: string,
  rank: number,
  value: number
) {
  const competitionId = legacyCompetitionId(waveId),
    entryId = legacyCompetitionEntryId(competitionId, dropId),
    decisionId = legacyCompetitionDecisionId(competitionId, 1000);
  await sqlExecutor.execute(
    `insert ignore into ${COMPETITION_DECISIONS_TABLE} (id,competition_id,scheduled_at,decided_at,status,execution_key,created_at) values (:decisionId,:competitionId,1000,1000,'COMPLETED',:decisionId,1000)`,
    { decisionId, competitionId }
  );
  await sqlExecutor.execute(
    `insert into ${COMPETITION_DECISION_WINNERS_TABLE} (decision_id,entry_id,competition_id,\`rank\`,final_rating,created_at) values (:decisionId,:entryId,:competitionId,:rank,:value,1000)`,
    { decisionId, entryId, competitionId, rank, value }
  );
  await sqlExecutor.execute(
    `update ${COMPETITION_ENTRIES_TABLE} set status='WINNER',won_at=1000,decision_id=:decisionId,\`rank\`=:rank where id=:entryId`,
    { decisionId, rank, entryId }
  );
}
async function insertWinnerVoter(
  dropId: string,
  waveId: string,
  voter: string,
  value: number
) {
  const competitionId = legacyCompetitionId(waveId);
  await sqlExecutor.execute(
    `insert into ${COMPETITION_WINNER_VOTES_TABLE} (competition_id,decision_id,entry_id,voter_profile_id,value) values (:competitionId,:decisionId,:entryId,:voter,:value)`,
    {
      competitionId,
      decisionId: legacyCompetitionDecisionId(competitionId, 1000),
      entryId: legacyCompetitionEntryId(competitionId, dropId),
      voter,
      value
    }
  );
}
describeWithSeed(
  'DropVotingDb.getDropV2SubmissionVotingSummaries',
  withWaves([realtimeWave, timeLockedWave, winnerWave, otherTimeLockedWave]),
  () => {
    beforeEach(async () => {
      for (const wave of [
        realtimeWave,
        timeLockedWave,
        winnerWave,
        otherTimeLockedWave
      ])
        await seedNativeOriginalPrimaryFixture(wave);
    });

    it('ranks subsets independently across multiple time-locked waves', async () => {
      for (const wave of [timeLockedWave, otherTimeLockedWave]) {
        for (const [index, vote] of Array.from([10, 5, 5].entries())) {
          const dropId = `${wave.id}-peer-${index}`;
          await insertDrop({
            id: dropId,
            waveId: wave.id,
            dropType: DropType.PARTICIPATORY,
            createdAt: 100
          });
          await insertLeaderboardEntry({
            dropId,
            waveId: wave.id,
            vote,
            timestamp: 1000,
            voteOnDecisionTime: vote
          });
        }
      }
      const requested = [
        `${timeLockedWave.id}-peer-1`,
        `${otherTimeLockedWave.id}-peer-0`
      ];
      const result = await sqlExecutor.executeNativeQueriesInTransaction(
        (connection) =>
          repo.getTimeLockedDropsWeightedVotes(requested, { connection })
      );
      expect(result).toEqual({ [requested[0]]: 2, [requested[1]]: 1 });
    });

    it('returns no weighted ranks when every requested wave has realtime voting', async () => {
      await insertDrop({
        id: 'realtime-only',
        waveId: realtimeWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 100
      });
      await insertDrop({
        id: 'unrequested-weighted',
        waveId: timeLockedWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 100
      });
      await insertLeaderboardEntry({
        dropId: 'unrequested-weighted',
        waveId: timeLockedWave.id,
        vote: 50,
        timestamp: 1000,
        voteOnDecisionTime: 50
      });

      await expect(
        repo.getTimeLockedDropsWeightedVotes(
          ['realtime-only', 'missing-drop'],
          ctx
        )
      ).resolves.toEqual({});
    });
    it('keeps ranks scoped to each wave in a mixed submission and winner batch', async () => {
      for (const wave of [realtimeWave, timeLockedWave]) {
        for (const [index, vote] of Array.from([5, 10, 5].entries())) {
          const dropId = `${wave.id}-mixed-${index}`;
          await insertDrop({
            id: dropId,
            waveId: wave.id,
            dropType: DropType.PARTICIPATORY,
            createdAt: 100 + index
          });
          // Realtime and weighted orders intentionally disagree.
          await insertDropRank({
            dropId,
            waveId: wave.id,
            vote: -vote,
            lastIncreased: 1000
          });
          await insertLeaderboardEntry({
            dropId,
            waveId: wave.id,
            vote,
            timestamp: 1000,
            voteOnDecisionTime: vote + 1
          });
        }
      }
      await insertDrop({
        id: 'mixed-winner',
        waveId: winnerWave.id,
        dropType: DropType.WINNER,
        createdAt: 100
      });
      await insertWinner('mixed-winner', winnerWave.id, 7, 42);
      const ids = [
        `${realtimeWave.id}-mixed-0`,
        `${realtimeWave.id}-mixed-1`,
        `${realtimeWave.id}-mixed-2`,
        `${timeLockedWave.id}-mixed-0`,
        `${timeLockedWave.id}-mixed-1`,
        `${timeLockedWave.id}-mixed-2`,
        'mixed-winner'
      ];
      const summaries = await repo.getDropV2SubmissionVotingSummaries(ids, ctx);
      // Exact score/time ties share a rank, including the resulting rank gap.
      expect(ids.map((id) => summaries[id].place)).toEqual([
        1, 3, 1, 2, 1, 2, 7
      ]);
      expect(summaries[ids[0]].current_calculated_vote).toBe(5);
      expect(summaries[ids[0]].predicted_final_vote).toBe(6);
      expect(summaries[ids[3]].current_calculated_vote).toBe(5);
      expect(summaries[ids[3]].predicted_final_vote).toBe(6);
      expect(summaries['mixed-winner'].current_calculated_vote).toBe(42);
      const weightedRanks = await repo.getTimeLockedDropsWeightedVotes(
        [ids[0], ids[3], ids[4], 'mixed-winner', 'missing-drop'],
        ctx
      );
      expect(weightedRanks).toEqual({ [ids[3]]: 2, [ids[4]]: 1 });
    });

    it.each([WaveType.RANK, WaveType.APPROVE])(
      'uses creation-time ranks before a time-locked %s wave has a leaderboard',
      async (waveType) => {
        await sqlExecutor.execute(
          `update ${COMPETITIONS_TABLE} set type = :waveType where id = :id`,
          { waveType, id: legacyCompetitionId(timeLockedWave.id) }
        );
        const createdAt = [300, 100, 100];
        const ids = createdAt.map(
          (_, index) => `unpublished-weighted-${index}`
        );
        for (const [index, dropId] of Array.from(ids.entries())) {
          await insertDrop({
            id: dropId,
            waveId: timeLockedWave.id,
            dropType: DropType.PARTICIPATORY,
            createdAt: createdAt[index]
          });
          // Live scores must not replace the absent weighted snapshot.
          await insertDropRank({
            dropId,
            waveId: timeLockedWave.id,
            vote: 100 - index,
            lastIncreased: 1000 + index
          });
        }
        const summaries = await repo.getDropV2SubmissionVotingSummaries(
          ids,
          ctx
        );
        expect(ids.map((id) => summaries[id].place)).toEqual([3, 1, 1]);
        const weightedRanks = await repo.getTimeLockedDropsWeightedVotes(
          ids,
          ctx
        );
        expect(ids.map((id) => weightedRanks[id])).toEqual([3, 1, 1]);
        expect(ids.map((id) => summaries[id].current_calculated_vote)).toEqual([
          0, 0, 0
        ]);
      }
    );

    it.each([false, true])(
      'preserves numeric ranks, exact ties and missing scores (weighted=%s)',
      async (weighted) => {
        const wave = weighted ? timeLockedWave : realtimeWave;
        await fc.assert(
          fc.asyncProperty(
            fc.array(
              fc.record({
                vote: fc.integer({ min: -12, max: 12 }),
                timestamp: fc.integer({ min: 100, max: 103 }),
                scored: fc.boolean()
              }),
              { minLength: 2, maxLength: 8 }
            ),
            async (entries) => {
              for (const table of [
                COMPETITION_ENTRY_RUNTIME_TABLE,
                COMPETITION_LEADERBOARD_ENTRIES_TABLE,
                COMPETITION_ENTRIES_TABLE,
                DROPS_TABLE
              ]) {
                await sqlExecutor.execute(`delete from ${table}`);
              }
              for (const [index, entry] of Array.from(entries.entries())) {
                const dropId = `generated-rank-${index}`;
                await insertDrop({
                  id: dropId,
                  waveId: wave.id,
                  dropType: DropType.PARTICIPATORY,
                  createdAt: entry.timestamp
                });
                if (!entry.scored) continue;
                await insertDropRank({
                  dropId,
                  waveId: wave.id,
                  vote: entry.vote,
                  lastIncreased: entry.timestamp
                });
                if (weighted) {
                  await insertLeaderboardEntry({
                    dropId,
                    waveId: wave.id,
                    vote: entry.vote,
                    timestamp: entry.timestamp,
                    voteOnDecisionTime: entry.vote
                  });
                }
              }
              // Request a subset: unrequested competitors must still affect rank.
              const requested = [0, entries.length - 1];
              const summaries = await repo.getDropV2SubmissionVotingSummaries(
                requested.map((index) => `generated-rank-${index}`),
                ctx
              );
              const weightedRanks = weighted
                ? await repo.getTimeLockedDropsWeightedVotes(
                    requested.map((index) => `generated-rank-${index}`),
                    ctx
                  )
                : {};
              for (const index of requested) {
                const entry = entries[index];
                const vote = entry.scored ? entry.vote : 0;
                const expectedRank =
                  1 +
                  entries.filter((other) => {
                    const otherVote = other.scored ? other.vote : 0;
                    return (
                      otherVote > vote ||
                      (otherVote === vote && other.timestamp < entry.timestamp)
                    );
                  }).length;
                expect(summaries[`generated-rank-${index}`].place).toBe(
                  expectedRank
                );
                if (weighted) {
                  expect(weightedRanks[`generated-rank-${index}`]).toBe(
                    expectedRank
                  );
                }
              }
            }
          ),
          { numRuns: 12 }
        );
      }
    );

    it('returns participatory realtime rank and voting summary', async () => {
      await insertDrop({
        id: 'realtime-drop-1',
        waveId: realtimeWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 100
      });
      await insertDrop({
        id: 'realtime-drop-2',
        waveId: realtimeWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 200
      });
      await insertDrop({
        id: 'realtime-drop-3',
        waveId: realtimeWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 300
      });
      await insertDrop({
        id: 'realtime-drop-4',
        waveId: realtimeWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 400
      });

      await insertDropRank({
        dropId: 'realtime-drop-1',
        waveId: realtimeWave.id,
        vote: 10,
        lastIncreased: 1000
      });
      await insertDropRank({
        dropId: 'realtime-drop-2',
        waveId: realtimeWave.id,
        vote: 15,
        lastIncreased: 2000
      });
      await insertDropRank({
        dropId: 'realtime-drop-3',
        waveId: realtimeWave.id,
        vote: 10,
        lastIncreased: 900
      });
      await insertDropRank({
        dropId: 'realtime-drop-4',
        waveId: realtimeWave.id,
        vote: 10,
        lastIncreased: 900
      });
      await insertVoteState({
        voterId: 'voter-1',
        dropId: 'realtime-drop-1',
        waveId: realtimeWave.id,
        votes: 3
      });
      await insertVoteState({
        voterId: 'voter-2',
        dropId: 'realtime-drop-1',
        waveId: realtimeWave.id,
        votes: 4
      });

      const result = await repo.getDropV2SubmissionVotingSummaries(
        ['realtime-drop-1', 'realtime-drop-3'],
        ctx
      );

      expect(result['realtime-drop-1']).toMatchObject({
        drop_id: 'realtime-drop-1',
        status: DropType.PARTICIPATORY,
        is_open: true,
        total_votes_given: 7,
        current_calculated_vote: 7,
        predicted_final_vote: 7,
        voters_count: 2,
        place: 4,
        forbid_negative_votes: true
      });
      expect(result['realtime-drop-3']).toMatchObject({
        drop_id: 'realtime-drop-3',
        place: 2
      });
    });

    it('orders text-backed realtime vote totals numerically in submission badges and legacy drop ranks', async () => {
      const votes = [9, 12, -2, -5, -14];
      const dropIds = votes.map((_, index) => `numeric-summary-${index}`);
      for (let index = 0; index < votes.length; index++) {
        const vote = votes[index];
        await insertDrop({
          id: dropIds[index],
          waveId: realtimeWave.id,
          dropType: DropType.PARTICIPATORY,
          createdAt: 100 + index
        });
        await insertDropRank({
          dropId: dropIds[index],
          waveId: realtimeWave.id,
          vote,
          lastIncreased: 1000 + index
        });
      }
      const result = await repo.getDropV2SubmissionVotingSummaries(
        dropIds,
        ctx
      );
      expect(dropIds.map((id) => result[id].place)).toEqual([2, 1, 3, 4, 5]);
      const legacyRanks = await repo.getParticipationDropsRealtimeRanks(
        dropIds,
        ctx
      );
      expect(dropIds.map((id) => legacyRanks[id])).toEqual([2, 1, 3, 4, 5]);
    });

    it('uses weighted rank and rates for time-locked participatory drops', async () => {
      await insertDrop({
        id: 'weighted-drop-1',
        waveId: timeLockedWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 100
      });
      await insertDrop({
        id: 'weighted-drop-2',
        waveId: timeLockedWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 200
      });
      await insertDrop({
        id: 'weighted-drop-3',
        waveId: timeLockedWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 300
      });
      await insertLeaderboardEntry({
        dropId: 'weighted-drop-1',
        waveId: timeLockedWave.id,
        vote: 5,
        timestamp: 1000,
        voteOnDecisionTime: 6
      });
      await insertLeaderboardEntry({
        dropId: 'weighted-drop-2',
        waveId: timeLockedWave.id,
        vote: 10,
        timestamp: 2000,
        voteOnDecisionTime: 10
      });
      await insertLeaderboardEntry({
        dropId: 'weighted-drop-3',
        waveId: timeLockedWave.id,
        vote: 5,
        timestamp: 900,
        voteOnDecisionTime: 5
      });

      const result = await repo.getDropV2SubmissionVotingSummaries(
        ['weighted-drop-1'],
        ctx
      );

      expect(result['weighted-drop-1']).toMatchObject({
        drop_id: 'weighted-drop-1',
        status: DropType.PARTICIPATORY,
        current_calculated_vote: 5,
        predicted_final_vote: 6,
        place: 3
      });
    });

    it('returns over-threshold start only for active approve drops currently over threshold', async () => {
      await insertDrop({
        id: 'over-threshold-drop',
        waveId: realtimeWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 100
      });
      await insertDrop({
        id: 'below-threshold-drop',
        waveId: realtimeWave.id,
        dropType: DropType.PARTICIPATORY,
        createdAt: 200
      });
      await insertDrop({
        id: 'winner-threshold-drop',
        waveId: realtimeWave.id,
        dropType: DropType.WINNER,
        createdAt: 300
      });
      await insertVoteState({
        voterId: 'voter-1',
        dropId: 'over-threshold-drop',
        waveId: realtimeWave.id,
        votes: 150
      });
      await insertVoteState({
        voterId: 'voter-2',
        dropId: 'below-threshold-drop',
        waveId: realtimeWave.id,
        votes: 99
      });
      await insertRealVote({
        dropId: 'over-threshold-drop',
        waveId: realtimeWave.id,
        timestamp: 1_000,
        vote: 0
      });
      await insertRealVote({
        dropId: 'over-threshold-drop',
        waveId: realtimeWave.id,
        timestamp: 2_000,
        vote: 101
      });
      await insertRealVote({
        dropId: 'over-threshold-drop',
        waveId: realtimeWave.id,
        timestamp: 3_000,
        vote: 150
      });
      await insertRealVote({
        dropId: 'below-threshold-drop',
        waveId: realtimeWave.id,
        timestamp: 1_000,
        vote: 99
      });
      await insertWinner('winner-threshold-drop', realtimeWave.id, 1, 150);

      const result = await repo.getDropV2SubmissionVotingSummaries(
        [
          'over-threshold-drop',
          'below-threshold-drop',
          'winner-threshold-drop'
        ],
        ctx
      );

      expect(result['over-threshold-drop'].over_threshold_since_ms).toBe(2_000);
      expect(result['below-threshold-drop'].over_threshold_since_ms).toBeNull();
      expect(
        result['winner-threshold-drop'].over_threshold_since_ms
      ).toBeNull();
    });

    it.each([false, true])(
      'distinguishes absent winner history from saved zero votes (saved=%s)',
      async (saved) => {
        const dropId = 'winner-with-zero-voters';
        await insertDrop({
          id: dropId,
          waveId: winnerWave.id,
          dropType: DropType.WINNER,
          createdAt: 100
        });
        await insertWinner(dropId, winnerWave.id, 1, 42);
        // Current allocations must not be presented as the missing frozen decision snapshot.
        await insertVoteState({
          voterId: 'current-voter',
          dropId,
          waveId: winnerWave.id,
          votes: 42
        });
        if (saved)
          await insertWinnerVoter(dropId, winnerWave.id, 'saved-voter', 0);
        const result = await repo.getDropV2SubmissionVotingSummaries(
          [dropId],
          ctx
        );
        expect(result[dropId]).toMatchObject({
          current_calculated_vote: 42,
          voters_count: 0,
          voters_count_available: saved
        });
        const counts = await repo.getWinningDropsRatersCount([dropId], ctx);
        expect(counts[dropId]).toBe(saved ? 0 : undefined);
      }
    );

    it('returns final voting summary for winner drops', async () => {
      await insertDrop({
        id: 'winner-drop-1',
        waveId: winnerWave.id,
        dropType: DropType.WINNER,
        createdAt: 100
      });
      await insertWinner('winner-drop-1', winnerWave.id, 2, 25);
      await insertWinnerVoter(
        'winner-drop-1',
        winnerWave.id,
        'winner-voter-1',
        10
      );
      await insertWinnerVoter(
        'winner-drop-1',
        winnerWave.id,
        'winner-voter-2',
        15
      );

      const result = await repo.getDropV2SubmissionVotingSummaries(
        ['winner-drop-1'],
        ctx
      );

      expect(result['winner-drop-1']).toMatchObject({
        drop_id: 'winner-drop-1',
        status: DropType.WINNER,
        is_open: false,
        total_votes_given: 25,
        current_calculated_vote: 25,
        predicted_final_vote: 25,
        voters_count: 2,
        voters_count_available: true,
        place: 2
      });
    });
  }
);

const chainRealtimeWave = aWave(
  {
    type: WaveType.RANK,
    voting_period_start: 1,
    voting_period_end: 9999999999999
  },
  { id: 'chain-totals-realtime-wave', serial_no: 11, name: 'Chain Realtime' }
);
const chainTimeLockedWave = aWave(
  {
    type: WaveType.RANK,
    voting_period_start: 1,
    voting_period_end: 9999999999999,
    time_lock_ms: 1000
  },
  { id: 'chain-totals-weighted-wave', serial_no: 12, name: 'Chain Weighted' }
);
const siteTotalsWave = aWave(
  {
    type: WaveType.RANK,
    voting_period_start: 1,
    voting_period_end: 9999999999999
  },
  { id: 'chain-totals-site-wave', serial_no: 13, name: 'Site Totals' }
);
const importedTotalsWave = aWave(
  {
    type: WaveType.RANK,
    voting_period_start: 1,
    voting_period_end: 9999999999999
  },
  { id: 'chain-totals-imported-wave', serial_no: 14, name: 'Imported Totals' }
);
const mainStageTotalsWave = aWave(
  {
    type: WaveType.RANK,
    voting_period_start: 1,
    voting_period_end: 9999999999999
  },
  { id: 'chain-totals-main-wave', serial_no: 15, name: 'Main Totals' }
);
const chainApproveWave = aWave(
  {
    type: WaveType.APPROVE,
    voting_period_start: 1,
    voting_period_end: 9999999999999,
    winning_min_threshold: 100
  },
  { id: 'chain-totals-approve-wave', serial_no: 16, name: 'Chain Approve' }
);
const totalsWaves = [
  chainRealtimeWave,
  chainTimeLockedWave,
  siteTotalsWave,
  importedTotalsWave,
  mainStageTotalsWave,
  chainApproveWave
];

async function seedTotalsDrop({
  dropId,
  waveId,
  votes,
  runtime
}: {
  dropId: string;
  waveId: string;
  votes: number[];
  runtime?: number;
}) {
  await insertDrop({
    id: dropId,
    waveId,
    dropType: DropType.PARTICIPATORY,
    createdAt: 100
  });
  for (const [index, value] of Array.from(votes.entries())) {
    await insertVoteState({
      voterId: `voter-${index + 1}`,
      dropId,
      waveId,
      votes: value
    });
  }
  if (runtime !== undefined) {
    await insertDropRank({
      dropId,
      waveId,
      vote: runtime,
      lastIncreased: 1000
    });
  }
}

/** A chain decision imported from the wave's own decision (chain_id stays null). */
async function insertImportedChainDecision(waveId: string, decisionId: string) {
  await sqlExecutor.execute(
    `insert into ${CHAIN_DECISIONS_TABLE} (decision_id,legacy_id,wave_id,status,kind,next_result_time,due,origin,height,generation,data) values (:decisionId,:competitionId,:chainWaveId,'published','rank',0,false,'legacy',1,1,'{}')`,
    {
      decisionId,
      competitionId: legacyCompetitionId(waveId),
      chainWaveId: `0x${'e1'.repeat(32)}`
    }
  );
}

describeWithSeed(
  'DropVotingDb entry totals of decisions the 6529 chain counts',
  withWaves(totalsWaves),
  () => {
    beforeEach(async () => {
      for (const wave of totalsWaves)
        await seedNativeOriginalPrimaryFixture(wave);
      for (const [index, wave] of Array.from(
        [chainRealtimeWave, chainTimeLockedWave].entries()
      ))
        await sqlExecutor.execute(
          `update ${COMPETITIONS_TABLE} set chain_id = :chainId where id = :id`,
          {
            chainId: `0x${String(index + 1).repeat(64)}`,
            id: legacyCompetitionId(wave.id)
          }
        );
      await insertImportedChainDecision(
        importedTotalsWave.id,
        `0x${'d1'.repeat(32)}`
      );
      await insertImportedChainDecision(
        mainStageTotalsWave.id,
        `0x${'d2'.repeat(32)}`
      );
      await insertImportedChainDecision(
        chainApproveWave.id,
        `0x${'d3'.repeat(32)}`
      );
      await sqlExecutor.execute(
        `insert into ${COMPETITION_CAPABILITIES_TABLE} (capability,competition_id,wave_id,assigned_at) values (:capability,:competitionId,:waveId,1)`,
        {
          capability: CompetitionCapability.MAIN_STAGE,
          competitionId: legacyCompetitionId(mainStageTotalsWave.id),
          waveId: mainStageTotalsWave.id
        }
      );
    });

    it('shows the chain total of an ACTIVE entry and counts voters from vote rows', async () => {
      // Voters without a 6529.io profile have no vote row.
      await seedTotalsDrop({
        dropId: 'chain-voted',
        waveId: chainRealtimeWave.id,
        votes: [3, 4],
        runtime: 70
      });
      await seedTotalsDrop({
        dropId: 'chain-unvoted',
        waveId: chainRealtimeWave.id,
        votes: [],
        runtime: 33
      });
      const ids = ['chain-voted', 'chain-unvoted'];
      expect(await repo.getTallyForDrops({ dropIds: ids }, ctx)).toEqual({
        'chain-voted': {
          tally: 70,
          total_number_of_voters: 2,
          unboarded_rating: 70
        },
        'chain-unvoted': {
          tally: 33,
          total_number_of_voters: 0,
          unboarded_rating: 33
        }
      });
      const summaries = await repo.getDropV2SubmissionVotingSummaries(ids, ctx);
      expect(summaries['chain-voted']).toMatchObject({
        total_votes_given: 70,
        current_calculated_vote: 70,
        predicted_final_vote: 70,
        voters_count: 2
      });
      expect(summaries['chain-unvoted']).toMatchObject({
        total_votes_given: 33,
        current_calculated_vote: 33,
        predicted_final_vote: 33,
        voters_count: 0
      });
    });

    it('shows the chain total of an ACTIVE entry of a decision imported from 6529.io', async () => {
      await seedTotalsDrop({
        dropId: 'imported-voted',
        waveId: importedTotalsWave.id,
        votes: [3, 4],
        runtime: 70
      });
      expect(
        await repo.getTallyForDrops({ dropIds: ['imported-voted'] }, ctx)
      ).toEqual({
        'imported-voted': {
          tally: 70,
          total_number_of_voters: 2,
          unboarded_rating: 70
        }
      });
      const summaries = await repo.getDropV2SubmissionVotingSummaries(
        ['imported-voted'],
        ctx
      );
      expect(summaries['imported-voted']).toMatchObject({
        total_votes_given: 70,
        current_calculated_vote: 70,
        predicted_final_vote: 70,
        voters_count: 2
      });
    });

    it.each([
      ['no chain id and no chain decision', 'site-voted', siteTotalsWave],
      [
        'the Main Stage, even with a chain decision',
        'main-voted',
        mainStageTotalsWave
      ]
    ] as const)(
      'keeps the vote-row sum for %s',
      async (_description, dropId, wave) => {
        await seedTotalsDrop({
          dropId,
          waveId: wave.id,
          votes: [3, 4],
          runtime: 70
        });
        expect(await repo.getTallyForDrops({ dropIds: [dropId] }, ctx)).toEqual(
          {
            [dropId]: {
              tally: 7,
              total_number_of_voters: 2,
              unboarded_rating: 7
            }
          }
        );
        const summaries = await repo.getDropV2SubmissionVotingSummaries(
          [dropId],
          ctx
        );
        expect(summaries[dropId]).toMatchObject({
          total_votes_given: 7,
          current_calculated_vote: 7,
          predicted_final_vote: 7,
          voters_count: 2
        });
      }
    );

    it('falls back to the vote-row sum when the entry has no runtime row', async () => {
      await seedTotalsDrop({
        dropId: 'chain-no-runtime',
        waveId: chainRealtimeWave.id,
        votes: [5]
      });
      expect(
        await repo.getTallyForDrops({ dropIds: ['chain-no-runtime'] }, ctx)
      ).toEqual({
        'chain-no-runtime': {
          tally: 5,
          total_number_of_voters: 1,
          unboarded_rating: 5
        }
      });
      const summaries = await repo.getDropV2SubmissionVotingSummaries(
        ['chain-no-runtime'],
        ctx
      );
      expect(summaries['chain-no-runtime']).toMatchObject({
        total_votes_given: 5,
        current_calculated_vote: 5,
        voters_count: 1
      });
    });

    it('keeps a WINNER on its final rating and its vote rows', async () => {
      await seedTotalsDrop({
        dropId: 'chain-winner',
        waveId: chainRealtimeWave.id,
        votes: [3],
        runtime: 99
      });
      await insertWinner('chain-winner', chainRealtimeWave.id, 1, 42);
      const summaries = await repo.getDropV2SubmissionVotingSummaries(
        ['chain-winner'],
        ctx
      );
      expect(summaries['chain-winner']).toMatchObject({
        status: DropType.WINNER,
        total_votes_given: 42,
        current_calculated_vote: 42,
        predicted_final_vote: 42
      });
      expect(
        await repo.getTallyForDrops({ dropIds: ['chain-winner'] }, ctx)
      ).toEqual({
        'chain-winner': {
          tally: 3,
          total_number_of_voters: 1,
          unboarded_rating: 3
        }
      });
    });

    it('keeps time-locked ratings on the board, and the vote-row sum with no board row', async () => {
      await seedTotalsDrop({
        dropId: 'chain-weighted',
        waveId: chainTimeLockedWave.id,
        votes: [3, 4],
        runtime: 70
      });
      await insertLeaderboardEntry({
        dropId: 'chain-weighted',
        waveId: chainTimeLockedWave.id,
        vote: 5,
        timestamp: 1000,
        voteOnDecisionTime: 6
      });
      await seedTotalsDrop({
        dropId: 'chain-unboarded',
        waveId: chainTimeLockedWave.id,
        votes: [2, 1],
        runtime: 90
      });
      const ids = ['chain-weighted', 'chain-unboarded'];
      const summaries = await repo.getDropV2SubmissionVotingSummaries(ids, ctx);
      expect(summaries['chain-weighted']).toMatchObject({
        total_votes_given: 70,
        current_calculated_vote: 5,
        predicted_final_vote: 6,
        voters_count: 2
      });
      expect(summaries['chain-unboarded']).toMatchObject({
        total_votes_given: 90,
        current_calculated_vote: 3,
        predicted_final_vote: 3,
        voters_count: 2
      });
      expect(await repo.getWeightedDropRates(ids, ctx)).toEqual({
        'chain-weighted': { current: 5, prediction: 6 }
      });
      expect(await repo.getTallyForDrops({ dropIds: ids }, ctx)).toEqual({
        'chain-weighted': {
          tally: 70,
          total_number_of_voters: 2,
          unboarded_rating: 7
        },
        'chain-unboarded': {
          tally: 90,
          total_number_of_voters: 2,
          unboarded_rating: 3
        }
      });
    });

    it('starts the over-threshold time of an APPROVE entry that crosses on chain votes alone', async () => {
      // The vote rows (40) stay under the threshold (100); the chain total
      // (150) crosses it at 2000.
      await seedTotalsDrop({
        dropId: 'chain-approve',
        waveId: chainApproveWave.id,
        votes: [40],
        runtime: 150
      });
      for (const [timestamp, vote] of [
        [1_000, 40],
        [2_000, 150]
      ])
        await insertRealVote({
          dropId: 'chain-approve',
          waveId: chainApproveWave.id,
          timestamp,
          vote
        });
      const summaries = await repo.getDropV2SubmissionVotingSummaries(
        ['chain-approve'],
        ctx
      );
      expect(summaries['chain-approve']).toMatchObject({
        total_votes_given: 150,
        current_calculated_vote: 150,
        voters_count: 1,
        over_threshold_since_ms: 2_000
      });
    });
  }
);
