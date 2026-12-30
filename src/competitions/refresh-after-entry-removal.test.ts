import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import {
  COMPETITIONS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITION_OUTBOX_TABLE,
  COMPETITION_VOTES_TABLE,
  DROPS_TABLE,
  VOTING_CREDIT_RELEASES_TABLE
} from '@/constants';
import { DropEntity } from '@/entities/IDrop';
import { WaveType } from '@/entities/IWave';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { nativeOriginalPrimaryFixture } from '@/tests/fixtures/native-competition.fixture';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import {
  CompetitionCreditBudget,
  competitionCreditService
} from './competition-credit.service';
import { competitionEntryDropHooks } from './competition-entry-drop-hooks';
import { competitionEntryRepository } from './competition-entry.repository';
import { CompetitionExecutionRouter } from './competition-execution.router';
import { nativeCompetitionRuntimeRepository as repository } from './native-competition-runtime.repository';
import { NativeCompetitionRuntimeService } from './native-competition-runtime.service';

const FAR = 10_000_000_000_000;
const strategy = {
  first_decision_time: FAR,
  subsequent_decisions: [],
  is_rolling: false
};

function rankWave(id: string, serialNo: number, timeLockMs: number | null) {
  return aWave(
    {
      type: WaveType.RANK,
      created_by: 'artist',
      time_lock_ms: timeLockMs,
      decisions_strategy: strategy,
      next_decision_time: FAR
    },
    { id, name: id, serial_no: serialNo }
  );
}

const waves = [
  rankWave('time-locked', 1, 1000),
  rankWave('second-time-locked', 2, 1000),
  rankWave('plain', 3, null)
];
const [timeLocked, secondTimeLocked, plain] = waves.map((wave) =>
  nativeOriginalPrimaryFixture(wave)
);

/** Entry ids by competition. `drop-2` is entered in both time-locked ones. */
const entryRows = [
  ...['e1', 'e2', 'e3', 'e4', 'e5'].map((id, index) => ({
    id,
    competition: timeLocked,
    drop_id: `drop-${index + 1}`
  })),
  { id: 's1', competition: secondTimeLocked, drop_id: 'drop-2' },
  { id: 's2', competition: secondTimeLocked, drop_id: 'second-drop-2' },
  { id: 's3', competition: secondTimeLocked, drop_id: 'second-drop-3' },
  { id: 'p1', competition: plain, drop_id: 'plain-drop-1' },
  { id: 'p2', competition: plain, drop_id: 'plain-drop-2' },
  { id: 'p3', competition: plain, drop_id: 'plain-drop-3' }
].map(({ competition, ...entry }, index) => ({
  ...entry,
  competition_id: competition.id,
  wave_id: competition.wave_id,
  submitter_id: 'artist',
  status: 'ACTIVE',
  config_version: 1,
  submitted_at: index + 1
}));

const dropRows = Array.from(
  new Map(entryRows.map((entry) => [entry.drop_id, entry])).values()
).map((entry) => ({
  id: entry.drop_id,
  wave_id: entry.wave_id,
  author_id: entry.submitter_id,
  created_at: entry.submitted_at,
  parts_count: 1,
  drop_type: 'PARTICIPATORY'
}));

/** What the recomputation reads; none of it may run for a time-locked delete. */
const RECOMPUTATION_READS = [
  'listActiveVoters',
  'listActiveEntries',
  'listAggregateHistory',
  'listHistory',
  'saveLeaderboard'
] as const;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describeWithSeed(
  'refreshAfterEntryRemoval',
  [
    withWaves(waves),
    { table: COMPETITIONS_TABLE, rows: [timeLocked, secondTimeLocked, plain] },
    { table: COMPETITION_ENTRIES_TABLE, rows: entryRows },
    { table: DROPS_TABLE, rows: dropRows }
  ],
  () => {
    const ampleBudgets = async (
      competition: { id: string },
      voters: readonly string[]
    ) =>
      new Map<string, CompetitionCreditBudget>(
        voters.map((voter) => [
          voter,
          {
            competition_id: competition.id,
            profile_id: voter,
            entry_id: null,
            credit_type: 'TDH',
            credit_scope: 'WAVE',
            available: 1000,
            spent: 0,
            remaining: 1000,
            current_vote: null,
            min_vote: null,
            max_vote: null
          }
        ])
      );
    /** The loops' service, with credit that never needs reconciling. */
    const service = new NativeCompetitionRuntimeService(
      repository,
      {
        getBudget: jest.fn(),
        getWaveBudgets: jest.fn(ampleBudgets),
        getDropBudgets: jest.fn()
      },
      new CompetitionExecutionRouter()
    );

    afterEach(() => {
      jest.restoreAllMocks();
    });

    async function vote(
      competitionId: string,
      entryId: string,
      value: number
    ): Promise<void> {
      const voterProfileId = `voter-of-${entryId}`;
      await repository.executeNativeQueriesInTransaction(async (connection) => {
        const ctx = { connection };
        await repository.lockCompetition(competitionId, ctx);
        await sqlExecutor.execute(
          `insert into ${COMPETITION_VOTES_TABLE}
            (id, competition_id, entry_id, voter_profile_id, value, credit_spent, created_at, updated_at)
           values (:id, :competitionId, :entryId, :voterProfileId, :value, abs(:value), 1, 1)`,
          { id: randomUUID(), competitionId, entryId, voterProfileId, value },
          { wrappedConnection: connection }
        );
        await repository.recordVoteChange(
          {
            competitionId,
            entryId,
            voterProfileId,
            previousVote: 0,
            value,
            occurredAt: 1
          },
          ctx
        );
      });
    }

    /** Places 1, 2, 2, 4, 5: e2 and e3 are tied. */
    async function timeLockedBoard(): Promise<void> {
      await vote(timeLocked.id, 'e1', 100);
      await vote(timeLocked.id, 'e2', 70);
      await vote(timeLocked.id, 'e3', 70);
      await vote(timeLocked.id, 'e4', 40);
      await vote(timeLocked.id, 'e5', 10);
      await service.refreshCompetition(timeLocked.id, 5000);
    }

    async function board(competitionId: string) {
      return sqlExecutor.execute<{
        entry_id: string;
        rating: number;
        rank: number;
        decision_rating: number;
      }>(
        `select entry_id, rating, \`rank\`, decision_rating from ${COMPETITION_LEADERBOARD_ENTRIES_TABLE}
         where competition_id = :competitionId order by entry_id`,
        { competitionId }
      );
    }

    async function places(
      competitionId: string
    ): Promise<Record<string, number>> {
      return Object.fromEntries(
        (await board(competitionId)).map((row) => [
          row.entry_id,
          Number(row.rank)
        ])
      );
    }

    async function events(
      competitionId: string,
      eventType: string
    ): Promise<number> {
      const row = await sqlExecutor.oneOrNull<{ count: number }>(
        `select count(*) as count from ${COMPETITION_OUTBOX_TABLE}
         where competition_id = :competitionId and json_unquote(json_extract(event, '$.event_type')) = :eventType`,
        { competitionId, eventType }
      );
      return Number(row?.count ?? 0);
    }

    async function creditReleases(): Promise<number> {
      const row = await sqlExecutor.oneOrNull<{ count: number }>(
        `select count(*) as count from ${VOTING_CREDIT_RELEASES_TABLE}`
      );
      return Number(row?.count ?? 0);
    }

    /** The delete use case's entry steps, in the API's isolation level. */
    async function deleteEntryDrop(
      dropId: string,
      actorId: string | null,
      beforeCommit?: () => Promise<void>
    ): Promise<void> {
      await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const tx = { connection };
          const locked = await competitionEntryDropHooks.lockForDelete(
            dropId,
            tx
          );
          await competitionEntryDropHooks.beforeDelete(
            { id: dropId } as DropEntity,
            locked,
            actorId,
            tx
          );
          await beforeCommit?.();
        },
        { isolationLevel: 'READ COMMITTED' }
      );
    }

    function recomputation() {
      return RECOMPUTATION_READS.map((method) =>
        jest.spyOn(repository, method)
      );
    }

    it.each([
      { actor: 'the author', actorId: 'artist', releases: 1 },
      { actor: 'a wave admin', actorId: 'admin', releases: 0 },
      { actor: 'the backend', actorId: null, releases: 0 }
    ])(
      'closes the gap in a time-locked leaderboard without recomputing it when $actor deletes an entry',
      async ({ actorId, releases }) => {
        await timeLockedBoard();
        expect(await places(timeLocked.id)).toEqual({
          e1: 1,
          e2: 2,
          e3: 2,
          e4: 4,
          e5: 5
        });
        const announced = await events(
          timeLocked.id,
          'COMPETITION_LEADERBOARD_UPDATED'
        );
        const reads = recomputation();

        await deleteEntryDrop('drop-2', actorId);

        for (const read of reads) expect(read).not.toHaveBeenCalled();
        // e3 was tied with the removed entry and keeps the shared place.
        expect(await places(timeLocked.id)).toEqual({
          e1: 1,
          e3: 2,
          e4: 3,
          e5: 4
        });
        expect(
          await events(timeLocked.id, 'COMPETITION_LEADERBOARD_UPDATED')
        ).toBe(announced + 1);
        expect(await events(timeLocked.id, 'COMPETITION_ENTRY_DELETED')).toBe(
          1
        );
        expect(
          await sqlExecutor.execute(
            `select id from ${COMPETITION_VOTES_TABLE} where entry_id = 'e2'`
          )
        ).toEqual([]);
        expect(await creditReleases()).toBe(releases);

        // The recomputation of the same moment writes the same leaderboard.
        const closed = await board(timeLocked.id);
        await service.refreshCompetition(timeLocked.id, 5000);
        expect(await board(timeLocked.id)).toEqual(closed);
      }
    );

    it('moves no place and announces no leaderboard change when the last entry is removed', async () => {
      await timeLockedBoard();
      const announced = await events(
        timeLocked.id,
        'COMPETITION_LEADERBOARD_UPDATED'
      );

      await deleteEntryDrop('drop-5', 'artist');

      expect(await places(timeLocked.id)).toEqual({
        e1: 1,
        e2: 2,
        e3: 2,
        e4: 4
      });
      expect(
        await events(timeLocked.id, 'COMPETITION_LEADERBOARD_UPDATED')
      ).toBe(announced);
      expect(await events(timeLocked.id, 'COMPETITION_ENTRY_DELETED')).toBe(1);
    });

    it('leaves a time-locked leaderboard as it is when a winner is deleted', async () => {
      await timeLockedBoard();
      await sqlExecutor.execute(
        `update ${COMPETITION_ENTRIES_TABLE} set status = 'WINNER', won_at = 4000, \`rank\` = 1 where id = 'e1'`
      );
      await service.refreshCompetition(timeLocked.id, 5000);
      const before = await board(timeLocked.id);
      expect(before.map((row) => row.entry_id)).toEqual([
        'e2',
        'e3',
        'e4',
        'e5'
      ]);
      const announced = await events(
        timeLocked.id,
        'COMPETITION_LEADERBOARD_UPDATED'
      );
      const rankRead = jest.spyOn(repository, 'lockLeaderboardRank');
      const reads = recomputation();

      await deleteEntryDrop('drop-1', 'artist');

      expect(rankRead).not.toHaveBeenCalled();
      for (const read of reads) expect(read).not.toHaveBeenCalled();
      expect(await board(timeLocked.id)).toEqual(before);
      expect(
        await events(timeLocked.id, 'COMPETITION_LEADERBOARD_UPDATED')
      ).toBe(announced);
      expect(await events(timeLocked.id, 'COMPETITION_ENTRY_DELETED')).toBe(1);
      // A winner's credit was released when it won, never again on deletion.
      expect(await creditReleases()).toBe(0);
    });

    it('recomputes a leaderboard without a time lock as before', async () => {
      await vote(plain.id, 'p1', 100);
      await vote(plain.id, 'p2', 70);
      await vote(plain.id, 'p3', 40);
      await service.refreshCompetition(plain.id, 5000);
      expect(await places(plain.id)).toEqual({ p1: 1, p2: 2, p3: 3 });
      const budgets = jest
        .spyOn(competitionCreditService, 'getWaveBudgets')
        .mockImplementation(ampleBudgets);
      const reads = recomputation();
      const closeGap = jest.spyOn(repository, 'closeLeaderboardRankGap');

      await deleteEntryDrop('plain-drop-1', 'artist');

      // Credit reconciliation, the state load and the rewrite all ran.
      expect(budgets).toHaveBeenCalledTimes(1);
      for (const method of [
        'listActiveVoters',
        'listActiveEntries',
        'listAggregateHistory',
        'saveLeaderboard'
      ] as const)
        expect(
          reads[RECOMPUTATION_READS.indexOf(method)]
        ).toHaveBeenCalledTimes(1);
      expect(closeGap).not.toHaveBeenCalled();
      expect(await places(plain.id)).toEqual({ p2: 1, p3: 2 });
    });

    it('leaves the places of a competition the backend does not run, as before', async () => {
      await timeLockedBoard();
      await sqlExecutor.execute(
        `update ${COMPETITIONS_TABLE} set execution_mode = 'DISABLED' where id = :id`,
        { id: timeLocked.id }
      );
      const announced = await events(
        timeLocked.id,
        'COMPETITION_LEADERBOARD_UPDATED'
      );

      await deleteEntryDrop('drop-2', 'artist');

      expect(await places(timeLocked.id)).toEqual({
        e1: 1,
        e3: 2,
        e4: 4,
        e5: 5
      });
      expect(
        await events(timeLocked.id, 'COMPETITION_LEADERBOARD_UPDATED')
      ).toBe(announced);
    });

    it('keeps the place of a retained snapshot whose entry is gone', async () => {
      await timeLockedBoard();
      const orphan = randomUUID();
      await sqlExecutor.execute(
        `insert into ${COMPETITION_LEADERBOARD_ENTRIES_TABLE}
          (competition_id, entry_id, drop_id, rating, real_time_rating, \`rank\`, submitted_at, updated_at, published_at)
         values (:competitionId, :orphan, 'retained-drop', 60, 60, 3, 1, 1, 12)`,
        { competitionId: timeLocked.id, orphan }
      );

      await deleteEntryDrop('drop-1', 'artist');

      expect(await places(timeLocked.id)).toEqual({
        e2: 1,
        e3: 1,
        e4: 3,
        e5: 4,
        [orphan]: 3
      });
    });

    it('moves places exactly as ranking the remaining ratings again does', async () => {
      // Competition ranking: one more than the count of higher ratings.
      const ranked = (ratings: readonly number[]) =>
        ratings.map(
          (rating) => 1 + ratings.filter((other) => other > rating).length
        );
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.integer({ min: 0, max: 4 }), {
            minLength: 1,
            maxLength: 8
          }),
          fc.nat(),
          async (ratings, pick) => {
            const competitionId = randomUUID();
            const removed = pick % ratings.length;
            const before = ranked(ratings);
            const rows = ratings.map((rating, index) => ({
              id: randomUUID(),
              rating,
              rank: before[index]
            }));
            await sqlExecutor.bulkInsert(
              COMPETITION_ENTRIES_TABLE,
              rows.map((row, index) => ({
                id: row.id,
                wave_id: 'property',
                competition_id: competitionId,
                drop_id: `drop-of-${row.id}`,
                submitter_id: 'artist',
                status: 'ACTIVE',
                config_version: 1,
                submitted_at: index + 1
              })),
              [
                'id',
                'wave_id',
                'competition_id',
                'drop_id',
                'submitter_id',
                'status',
                'config_version',
                'submitted_at'
              ]
            );
            await sqlExecutor.bulkInsert(
              COMPETITION_LEADERBOARD_ENTRIES_TABLE,
              rows.map((row) => ({
                competition_id: competitionId,
                entry_id: row.id,
                drop_id: `drop-of-${row.id}`,
                rating: row.rating,
                real_time_rating: row.rating,
                rank: row.rank,
                submitted_at: 1,
                updated_at: 1
              })),
              [
                'competition_id',
                'entry_id',
                'drop_id',
                'rating',
                'real_time_rating',
                'rank',
                'submitted_at',
                'updated_at'
              ]
            );

            const moved = await repository.executeNativeQueriesInTransaction(
              async (connection) => {
                const ctx = { connection };
                const rank = await repository.lockLeaderboardRank(
                  competitionId,
                  rows[removed].id,
                  ctx
                );
                expect(rank).toBe(before[removed]);
                await competitionEntryRepository.deleteEntry(
                  rows[removed].id,
                  ctx
                );
                return repository.closeLeaderboardRankGap(
                  competitionId,
                  before[removed],
                  ctx
                );
              }
            );

            const remaining = rows.filter((_, index) => index !== removed);
            const expected = ranked(remaining.map((row) => row.rating));
            const saved = await places(competitionId);
            expect(remaining.map((row) => saved[row.id])).toEqual(expected);
            expect(Object.keys(saved)).toHaveLength(remaining.length);
            expect(moved).toBe(
              remaining.some((row, index) => row.rank !== expected[index])
            );
          }
        ),
        { numRuns: 25 }
      );
    });

    it('holds the lock of every competition the drop is entered in until the delete commits', async () => {
      await timeLockedBoard();
      await vote(secondTimeLocked.id, 's2', 50);
      await vote(secondTimeLocked.id, 's1', 30);
      await vote(secondTimeLocked.id, 's3', 20);
      await service.refreshCompetition(secondTimeLocked.id, 5000);
      const ids = [timeLocked.id, secondTimeLocked.id];
      const unlocked = () =>
        sqlExecutor.executeNativeQueriesInTransaction((connection) =>
          sqlExecutor.execute<{ id: string }>(
            `select id from ${COMPETITIONS_TABLE} where id in (:ids) for update skip locked`,
            { ids },
            { wrappedConnection: connection }
          )
        );
      let duringDelete: { id: string }[] | undefined;

      await deleteEntryDrop('drop-2', 'artist', async () => {
        duringDelete = await unlocked();
      });

      expect(duringDelete).toEqual([]);
      expect((await unlocked()).map((row) => row.id).sort()).toEqual(
        [...ids].sort()
      );
      expect(await places(timeLocked.id)).toEqual({
        e1: 1,
        e3: 2,
        e4: 3,
        e5: 4
      });
      expect(await places(secondTimeLocked.id)).toEqual({ s2: 1, s3: 2 });
      for (const id of ids)
        expect(await events(id, 'COMPETITION_ENTRY_DELETED')).toBe(1);
    });

    it.each([
      { submissions: 'named', anonymous: false },
      { submissions: 'anonymous', anonymous: true }
    ])(
      'writes nothing from an off-lock refresh computed before a delete of a $submissions entry committed',
      async ({ anonymous }) => {
        if (anonymous)
          await sqlExecutor.execute(
            `update ${COMPETITIONS_TABLE} set participation_config = json_set(participation_config, '$.anonymous_submissions', true) where id = :id`,
            { id: timeLocked.id }
          );
        await timeLockedBoard();

        const outcome = await service.refreshLeaderboardOffLock(
          timeLocked.id,
          6000,
          {},
          { afterCompute: () => deleteEntryDrop('drop-2', 'artist') }
        );

        // The computation still held e2; writing it would bring e2 back.
        expect(outcome).toBe('changed');
        expect(await places(timeLocked.id)).toEqual({
          e1: 1,
          e3: 2,
          e4: 3,
          e5: 4
        });
        // An anonymous decision keeps the deleted entry as withdrawn.
        expect(
          await sqlExecutor.execute(
            `select status from ${COMPETITION_ENTRIES_TABLE} where id = 'e2'`
          )
        ).toEqual(anonymous ? [{ status: 'WITHDRAWN' }] : []);

        await expect(
          service.refreshLeaderboardOffLock(timeLocked.id, 6000)
        ).resolves.toBe('written');
        expect(await places(timeLocked.id)).toEqual({
          e1: 1,
          e3: 2,
          e4: 3,
          e5: 4
        });
      }
    );

    it('writes nothing from an off-lock refresh whose write waited for an open delete', async () => {
      await timeLockedBoard();
      const deleted = gate();
      const commit = gate();
      const deletion = deleteEntryDrop('drop-2', 'artist', async () => {
        deleted.open();
        await commit.opened;
      });
      await deleted.opened;

      // The delete is not committed: the computation reads e2 as active and
      // its write then waits for the competition lock the delete holds.
      const outcome = await service.refreshLeaderboardOffLock(
        timeLocked.id,
        6000,
        {},
        {
          afterCompute: async () => {
            setTimeout(commit.open, 300);
          }
        }
      );
      await deletion;

      expect(outcome).toBe('changed');
      expect(await places(timeLocked.id)).toEqual({
        e1: 1,
        e3: 2,
        e4: 3,
        e5: 4
      });
    });

    it('writes the leaderboard without the entry on the loop pass a delete lands in', async () => {
      await timeLockedBoard();
      let computations = 0;

      await service.refreshLeaderboardForSnapshot(
        timeLocked.id,
        6000,
        {},
        {
          afterCompute: async () => {
            if (++computations === 1) await deleteEntryDrop('drop-1', 'artist');
          }
        }
      );

      // The first computation was dropped and the pass computed again.
      expect(computations).toBe(2);
      expect(await places(timeLocked.id)).toEqual({
        e2: 1,
        e3: 1,
        e4: 3,
        e5: 4
      });
      const passed = await board(timeLocked.id);
      await service.refreshCompetition(timeLocked.id, 6000);
      expect(await board(timeLocked.id)).toEqual(passed);
    });
  }
);
