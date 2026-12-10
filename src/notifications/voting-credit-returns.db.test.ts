import { Logger } from '@/logging';
import type { RequestContext } from '@/request.context';
import { randomUUID } from 'node:crypto';
import {
  COMPETITIONS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_VOTES_TABLE,
  DROPS_TABLE,
  VOTING_CREDIT_RELEASES_TABLE,
  VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE,
  PUSH_NOTIFICATION_OUTBOX_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  VotingCreditReturnsDb,
  CREDIT_RETURN_BATCH_SIZE,
  CREDIT_RETURN_MAX_ATTEMPTS
} from './voting-credit-returns.db';
import { PushNotificationOutboxDb } from './push-notification-outbox.db';
import type { VotingCreditsReturnedNotificationData } from './user-notification.types';

const competitionId = '10000000-0000-4000-8000-000000000001';
const entryId = '20000000-0000-4000-8000-000000000001';
const now = 1000;

describeWithSeed(
  'Voting credit return snapshots and resumable delivery',
  [
    {
      table: COMPETITIONS_TABLE,
      rows: [
        {
          id: competitionId,
          wave_id: 'hub',
          legacy_wave_id: null,
          execution_mode: 'ACTIVE',
          type: 'RANK',
          lifecycle: 'PUBLISHED',
          title: 'The Memes - Main Stage',
          config_version: 1,
          participation_config: {},
          voting_config: { credit_scope: 'WAVE', credit_type: 'TDH' },
          decision_config: {},
          winner_config: {},
          outcome_config: [],
          created_at: 0,
          updated_at: 0
        }
      ]
    },
    {
      table: COMPETITION_ENTRIES_TABLE,
      rows: [
        {
          id: entryId,
          competition_id: competitionId,
          wave_id: 'hub',
          drop_id: 'artwork',
          submitter_id: 'author',
          status: 'ACTIVE',
          config_version: 1,
          submitted_at: 0
        }
      ]
    },
    {
      table: DROPS_TABLE,
      rows: [
        {
          id: 'artwork',
          wave_id: 'hub',
          author_id: 'author',
          title: 'Freedom To Transcend',
          created_at: 0,
          parts_count: 1,
          drop_type: 'COMPETITION'
        }
      ]
    }
  ],
  () => {
    const repo = new VotingCreditReturnsDb(() => sqlExecutor);
    const outbox = new PushNotificationOutboxDb(() => sqlExecutor);
    const capture = (
      reason: VotingCreditsReturnedNotificationData['reason'] = 'WIN',
      actorId = 'author'
    ) =>
      sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        repo.capture(
          { competitionId, entryId, reason, actorId, occurredAt: now },
          { connection }
        )
      );
    async function vote(profile: string, value: number) {
      await sqlExecutor.bulkInsert(
        COMPETITION_VOTES_TABLE,
        [
          {
            id: randomUUID(),
            competition_id: competitionId,
            entry_id: entryId,
            voter_profile_id: profile,
            value,
            credit_spent: Math.abs(value),
            created_at: 0,
            updated_at: 0
          }
        ],
        [
          'id',
          'competition_id',
          'entry_id',
          'voter_profile_id',
          'value',
          'credit_spent',
          'created_at',
          'updated_at'
        ]
      );
    }

    it('captures current absolute allocations once and survives hard deletion of content and votes', async () => {
      await vote('positive', 500);
      await vote('negative', -300);
      await vote('withdrawn', 0);
      await capture('AUTHOR_DELETED');
      await capture('AUTHOR_DELETED');
      await sqlExecutor.execute(`delete from ${COMPETITION_VOTES_TABLE}`);
      await sqlExecutor.execute(`delete from ${DROPS_TABLE}`);
      await sqlExecutor.execute(`delete from ${COMPETITION_ENTRIES_TABLE}`);
      const deliver = jest.fn().mockResolvedValue(undefined);
      expect(await repo.processBatch(deliver, now)).toBe(true);
      expect(deliver.mock.calls[0][0]).toEqual(
        expect.arrayContaining([
          {
            recipientId: 'positive',
            data: expect.objectContaining({
              amount: 500,
              submission_title: 'Freedom To Transcend',
              reason: 'AUTHOR_DELETED'
            })
          },
          {
            recipientId: 'negative',
            data: expect.objectContaining({ amount: 300 })
          }
        ])
      );
      expect(deliver.mock.calls[0][0]).toHaveLength(2);
      expect(await repo.processBatch(deliver, now)).toBe(false);
      expect(
        await sqlExecutor.execute(
          `select * from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}`
        )
      ).toEqual([]);
    });

    it('captures one release per author edit, beside the entry win or deletion release', async () => {
      await vote('voter', 500);
      const captureEdit = (editKey: string) =>
        sqlExecutor.executeNativeQueriesInTransaction((connection) =>
          repo.capture(
            {
              competitionId,
              entryId,
              reason: 'AUTHOR_EDITED',
              actorId: 'author',
              occurredAt: now,
              editKey
            },
            { connection }
          )
        );
      await captureEdit('edit-1');
      await captureEdit('edit-1');
      await captureEdit('edit-2');
      await capture('AUTHOR_DELETED');
      const deliver = jest.fn().mockResolvedValue(undefined);
      const reasons: string[] = [];
      while (await repo.processBatch(deliver, now))
        reasons.push(deliver.mock.calls.at(-1)![0][0].data.reason);
      expect(reasons.sort((a, b) => a.localeCompare(b))).toEqual([
        'AUTHOR_DELETED',
        'AUTHOR_EDITED',
        'AUTHOR_EDITED'
      ]);
      await expect(
        sqlExecutor.executeNativeQueriesInTransaction((connection) =>
          repo.capture(
            {
              competitionId,
              entryId,
              reason: 'AUTHOR_EDITED',
              actorId: 'author',
              occurredAt: now
            },
            { connection }
          )
        )
      ).rejects.toThrow('edit key');
    });

    it("captures nothing for an edit when the artist's own vote is the only one", async () => {
      await vote('author', 400);
      await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        repo.capture(
          {
            competitionId,
            entryId,
            reason: 'AUTHOR_EDITED',
            actorId: 'author',
            occurredAt: now,
            editKey: 'edit-1'
          },
          { connection }
        )
      );
      expect(
        await sqlExecutor.execute(
          `select * from ${VOTING_CREDIT_RELEASES_TABLE}`
        )
      ).toEqual([]);
      expect(await repo.processBatch(jest.fn(), now)).toBe(false);
    });

    it.each(['WIN', 'AUTHOR_DELETED'] as const)(
      'refuses an edit key on a %s release',
      async (reason) => {
        await vote('voter', 500);
        await expect(
          sqlExecutor.executeNativeQueriesInTransaction((connection) =>
            repo.capture(
              {
                competitionId,
                entryId,
                reason,
                actorId: 'author',
                occurredAt: now,
                editKey: 'edit-1'
              },
              { connection }
            )
          )
        ).rejects.toThrow('edit key');
      }
    );

    it.each(['DROP', 'WINNER', 'OTHER_AUTHOR'])(
      'does not notify when no eligible release occurs (%s)',
      async (kind) => {
        await vote('voter', 500);
        if (kind === 'DROP')
          await sqlExecutor.execute(
            `update ${COMPETITIONS_TABLE} set voting_config=json_set(voting_config,'$.credit_scope','DROP')`
          );
        if (kind === 'WINNER')
          await sqlExecutor.execute(
            `update ${COMPETITION_ENTRIES_TABLE} set status='WINNER'`
          );
        await capture(
          'AUTHOR_DELETED',
          kind === 'OTHER_AUTHOR' ? 'admin' : 'author'
        );
        expect(await repo.processBatch(jest.fn(), now)).toBe(false);
      }
    );

    it('rolls back capture with the underlying action', async () => {
      await vote('voter', 500);
      await expect(
        sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
          await repo.capture(
            { competitionId, entryId, reason: 'WIN', occurredAt: now },
            { connection }
          );
          throw new Error('action failed');
        })
      ).rejects.toThrow('action failed');
      expect(
        await sqlExecutor.execute(
          `select * from ${VOTING_CREDIT_RELEASES_TABLE}`
        )
      ).toEqual([]);
      expect(
        await sqlExecutor.execute(
          `select * from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}`
        )
      ).toEqual([]);
    });

    it('retries a failed page without duplicate committed effects and bounds each page', async () => {
      const count = CREDIT_RETURN_BATCH_SIZE + 1;
      for (let i = 0; i < count; i++)
        await vote(`voter-${String(i).padStart(5, '0')}`, i + 1);
      await capture();
      await expect(
        repo.processBatch(async (_, ctx) => {
          await outbox.enqueueMany([41, 42], ctx);
          throw new Error('worker crashed');
        }, now)
      ).rejects.toThrow('worker crashed');
      expect(
        await sqlExecutor.execute(
          `select * from ${PUSH_NOTIFICATION_OUTBOX_TABLE}`
        )
      ).toEqual([]);
      expect(await repo.processBatch(jest.fn(), now)).toBe(false);
      const delivered: string[] = [];
      const deliver = jest.fn(
        async (rows: { recipientId: string }[], ctx: RequestContext) => {
          delivered.push(...rows.map((row) => row.recipientId));
          // The header lock excludes a concurrent consumer from this release.
          expect(await repo.processBatch(jest.fn(), now + 60_000)).toBe(false);
          await outbox.enqueueMany([delivered.length], ctx);
        }
      );
      expect(await repo.processBatch(deliver, now + 60_000)).toBe(true);
      expect(deliver.mock.calls[0][0]).toHaveLength(CREDIT_RETURN_BATCH_SIZE);
      await capture();
      const pending = await sqlExecutor.execute(
        `select * from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}`
      );
      expect(pending).toHaveLength(1);
      expect(await repo.processBatch(deliver, now + 60_000)).toBe(true);
      expect(deliver.mock.calls[1][0]).toHaveLength(1);
      expect(new Set(delivered).size).toBe(count);
      expect(await repo.processBatch(deliver, now + 60_000)).toBe(false);
      expect(await outbox.oldestPendingAt()).not.toBeNull();
    });
    it('snapshots 10,000 voters with a fixed number of SQL statements and no application fanout', async () => {
      const rows = Array.from({ length: 10_000 }, (_, index) => ({
        id: randomUUID(),
        competition_id: competitionId,
        entry_id: entryId,
        voter_profile_id: `scale-${index}`,
        value: index + 1,
        credit_spent: index + 1,
        created_at: 0,
        updated_at: 0
      }));
      await sqlExecutor.bulkInsert(COMPETITION_VOTES_TABLE, rows, [
        'id',
        'competition_id',
        'entry_id',
        'voter_profile_id',
        'value',
        'credit_spent',
        'created_at',
        'updated_at'
      ]);
      const benchmarkRepo = new VotingCreditReturnsDb(() => sqlExecutor);
      const rollback = new Error('benchmark rollback');
      async function measure(withCapture: boolean) {
        const samples: number[] = [];
        for (let sample = 0; sample < 10; sample++) {
          const started = performance.now();
          try {
            await sqlExecutor.executeNativeQueriesInTransaction(
              async (connection) => {
                await sqlExecutor.execute(
                  `select id from ${COMPETITIONS_TABLE} where id=:competitionId for update`,
                  { competitionId },
                  { wrappedConnection: connection }
                );
                if (withCapture)
                  await benchmarkRepo.capture(
                    { competitionId, entryId, reason: 'WIN', occurredAt: now },
                    { connection }
                  );
                await sqlExecutor.execute(
                  `update ${COMPETITION_ENTRIES_TABLE} set status='WINNER' where id=:entryId`,
                  { entryId },
                  { wrappedConnection: connection }
                );
                throw rollback;
              }
            );
          } catch (error) {
            if (error !== rollback) throw error;
          }
          samples.push(performance.now() - started);
        }
        samples.sort((a, b) => a - b);
        return (
          Math.round(samples[Math.ceil(samples.length * 0.95) - 1] * 100) / 100
        );
      }
      const baselineP95 = await measure(false);
      const capturedP95 = await measure(true);
      const execute = jest.spyOn(sqlExecutor, 'execute');
      const started = performance.now();
      try {
        await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
          benchmarkRepo.capture(
            { competitionId, entryId, reason: 'WIN', occurredAt: now },
            { connection }
          )
        );
        const elapsed = performance.now() - started;
        expect(execute).toHaveBeenCalledTimes(2);
        Logger.get('CREDIT_RETURN_BENCHMARK').info(
          JSON.stringify({
            benchmark: 'credit-return-capture',
            voters: rows.length,
            baseline_transaction_p95_ms: baselineP95,
            capture_transaction_p95_ms: capturedP95,
            duration_ms: Math.round(elapsed * 100) / 100,
            sql_statements: execute.mock.calls.length
          })
        );
      } finally {
        execute.mockRestore();
      }
      const [count] = await sqlExecutor.execute<{ count: number }>(
        `select count(*) as count from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}`
      );
      expect(Number(count.count)).toBe(rows.length);
    });
    it('does not return credits twice when an author deletes an already-winning entry', async () => {
      await vote('voter', 500);
      await capture('WIN');
      await sqlExecutor.execute(
        `update ${COMPETITION_ENTRIES_TABLE} set status='WINNER' where id=:entryId`,
        { entryId }
      );
      await capture('AUTHOR_DELETED');
      const deliver = jest.fn().mockResolvedValue(undefined);
      await repo.processBatch(deliver, now);
      expect(deliver.mock.calls[0][0]).toEqual([
        {
          recipientId: 'voter',
          data: expect.objectContaining({ reason: 'WIN', amount: 500 })
        }
      ]);
      expect(await repo.processBatch(deliver, now)).toBe(false);
    });

    it('uses the generated drop serial number when the saved title is blank', async () => {
      await vote('voter', 500);
      await sqlExecutor.execute(
        `update ${DROPS_TABLE} set title=null where id='artwork'`
      );
      await capture();
      const deliver = jest.fn().mockResolvedValue(undefined);
      await repo.processBatch(deliver, now);
      expect(deliver.mock.calls[0][0][0].data.submission_title).toMatch(
        /^Submission #\d+$/
      );
    });

    it('parks poison releases after a bounded retry count while keeping recipients for recovery', async () => {
      await vote('voter', 500);
      await capture();
      const deliver = jest
        .fn()
        .mockRejectedValue(new Error('Permanent failure'));
      for (let attempt = 0; attempt < CREDIT_RETURN_MAX_ATTEMPTS; attempt++)
        await expect(
          repo.processBatch(deliver, now + attempt * 60_000)
        ).rejects.toThrow('Permanent failure');
      expect(
        await repo.processBatch(
          deliver,
          now + CREDIT_RETURN_MAX_ATTEMPTS * 60_000
        )
      ).toBe(false);
      expect(deliver).toHaveBeenCalledTimes(CREDIT_RETURN_MAX_ATTEMPTS);
      expect(await repo.deliveryStats({})).toEqual({
        oldest_pending_at: null,
        pending_releases: 0,
        failed_releases: 1
      });
      const [release] = await sqlExecutor.execute<{
        completed_at: number | null;
        dead_lettered_at: number | null;
      }>(
        `select completed_at,dead_lettered_at from ${VOTING_CREDIT_RELEASES_TABLE}`
      );
      expect(release.completed_at).toBeNull();
      expect(release.dead_lettered_at).not.toBeNull();
      expect(
        await sqlExecutor.execute(
          `select * from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}`
        )
      ).toHaveLength(1);
    });

    describe('an edit made on the chain', () => {
      const captureEdit = (
        replacedEntryId = '0xe1',
        recipients = [
          { voterProfileId: 'many', amount: 100 },
          { voterProfileId: 'one', amount: 1 }
        ]
      ) =>
        sqlExecutor.executeNativeQueriesInTransaction((connection) =>
          repo.captureChainEdit(
            {
              competitionId,
              entryId,
              replacedEntryId,
              occurredAt: now,
              recipients
            },
            { connection }
          )
        );

      it('captures each edit once, with the voters and amounts given: a replay adds nothing', async () => {
        expect(await captureEdit()).toBe(true);
        expect(await captureEdit()).toBe(false);
        const deliver = jest.fn().mockResolvedValue(undefined);
        expect(await repo.processBatch(deliver, now)).toBe(true);
        expect(deliver.mock.calls[0][0]).toEqual([
          {
            recipientId: 'many',
            data: expect.objectContaining({
              reason: 'AUTHOR_EDITED',
              entry_id: entryId,
              drop_id: 'artwork',
              submission_title: 'Freedom To Transcend',
              competition_title: 'The Memes - Main Stage',
              amount: 100,
              released_at: now
            })
          },
          {
            recipientId: 'one',
            data: expect.objectContaining({ amount: 1 })
          }
        ]);
        expect(await repo.processBatch(deliver, now)).toBe(false);
        expect(deliver).toHaveBeenCalledTimes(1);
        // The same edit again, after delivery: still nothing.
        expect(await captureEdit()).toBe(false);
        expect(await repo.processBatch(deliver, now)).toBe(false);
      });

      it('gives a later edit of the same entry its own release', async () => {
        expect(await captureEdit('0xe1')).toBe(true);
        expect(await captureEdit('0xe2')).toBe(true);
        expect(
          await sqlExecutor.execute(
            `select * from ${VOTING_CREDIT_RELEASES_TABLE}`
          )
        ).toHaveLength(2);
      });

      it.each(['NO_VOTERS', 'DROP', 'WINNER'])(
        'captures nothing when no credit is released (%s)',
        async (kind) => {
          if (kind === 'DROP')
            await sqlExecutor.execute(
              `update ${COMPETITIONS_TABLE} set voting_config=json_set(voting_config,'$.credit_scope','DROP')`
            );
          if (kind === 'WINNER')
            await sqlExecutor.execute(
              `update ${COMPETITION_ENTRIES_TABLE} set status='WINNER'`
            );
          expect(
            await captureEdit('0xe1', kind === 'NO_VOTERS' ? [] : undefined)
          ).toBe(false);
          expect(
            await sqlExecutor.execute(
              `select * from ${VOTING_CREDIT_RELEASES_TABLE}`
            )
          ).toEqual([]);
        }
      );
    });
  }
);
