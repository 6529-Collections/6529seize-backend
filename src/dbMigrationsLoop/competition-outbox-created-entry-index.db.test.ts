import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { COMPETITION_OUTBOX_TABLE as table } from '@/constants';
import {
  COMPETITION_OUTBOX_CREATED_ENTRY_INDEX,
  CompetitionOutboxEntity
} from '@/entities/ICompetitionRuntime';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyCompetitionOutboxCreatedEntryIndex } from './competition-outbox-created-entry-index';

const index = COMPETITION_OUTBOX_CREATED_ENTRY_INDEX.name;

const outbox = (
  id: string,
  event: Record<string, unknown>,
  competitionId = 'competition'
) => ({
  id,
  competition_id: competitionId,
  wave_id: 'wave',
  semantic_key: `key-${id}`,
  event,
  created_at: 1,
  next_attempt_at: 1
});

describeWithSeed(
  'Competition outbox created entry index',
  [
    {
      table,
      rows: [
        outbox('created', {
          event_type: 'COMPETITION_ENTRY_CREATED',
          competition_entry_id: 'entry-1'
        }),
        outbox('vote', {
          event_type: 'COMPETITION_VOTE_CHANGED',
          competition_entry_id: 'entry-1'
        }),
        outbox('lower-case-type', {
          event_type: 'competition_entry_created',
          competition_entry_id: 'entry-2'
        }),
        outbox('no-entry', { event_type: 'COMPETITION_LEADERBOARD_UPDATED' }),
        // A non-created event's long value never reaches the column.
        outbox('long-vote', {
          event_type: 'COMPETITION_VOTE_CHANGED',
          competition_entry_id: 'x'.repeat(400)
        })
      ]
    }
  ],
  () => {
    const source = new DataSource({
      type: 'mysql',
      host: env.getStringOrThrow('DB_HOST'),
      port: env.getIntOrThrow('DB_PORT'),
      username: env.getStringOrThrow('DB_USER'),
      password: env.getStringOrThrow('DB_PASS'),
      database: env.getStringOrThrow('DB_NAME'),
      entities: [CompetitionOutboxEntity],
      synchronize: false,
      charset: 'utf8mb4'
    });
    const apply = () => applyCompetitionOutboxCreatedEntryIndex(source);
    const drop = () =>
      source.query(
        `ALTER TABLE ${table} DROP INDEX ${index}, ALGORITHM=INPLACE, LOCK=NONE`
      );

    beforeAll(async () => {
      await source.initialize();
      await apply();
    });

    afterAll(async () => {
      await source.destroy();
    });

    it('builds the index online and keeps it through sync, retries and visibility changes', async () => {
      await drop();
      await expect(apply()).resolves.toBe(1);
      const columns = await source.query(
        `SELECT column_name AS column_name FROM information_schema.statistics
          WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
          ORDER BY seq_in_index`,
        [table, index]
      );
      expect(columns).toEqual([
        { column_name: 'created_entry_id' },
        { column_name: 'competition_id' }
      ]);
      // Entity sync plans nothing for the outbox: it leaves the generated
      // column and the online index alone.
      const plan = await source.driver.createSchemaBuilder().log();
      expect(
        plan.upQueries.filter(({ query }) => query.includes(table))
      ).toEqual([]);
      await expect(apply()).resolves.toBe(0);
      await source.query(
        `ALTER TABLE ${table} ALTER INDEX ${index} INVISIBLE, ALGORITHM=INPLACE, LOCK=NONE`
      );
      await expect(apply()).resolves.toBe(1);
      await expect(apply()).resolves.toBe(0);
    });

    it('adds created_entry_id as a virtual column holding only created entry ids', async () => {
      const [column] = await source.query(
        `SELECT extra AS extra, column_type AS column_type FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'created_entry_id'`,
        [table]
      );
      expect(column).toEqual({
        extra: 'VIRTUAL GENERATED',
        column_type: 'varchar(36)'
      });
      const rows = await source.query(
        `SELECT id, created_entry_id FROM ${table} ORDER BY id`
      );
      expect(rows).toEqual([
        { id: 'created', created_entry_id: 'entry-1' },
        { id: 'long-vote', created_entry_id: null },
        { id: 'lower-case-type', created_entry_id: null },
        { id: 'no-entry', created_entry_id: null },
        { id: 'vote', created_entry_id: null }
      ]);
    });

    it('leaves a conflicting definition untouched', async () => {
      await drop();
      await source.query(
        `ALTER TABLE ${table} ADD INDEX ${index} (competition_id, created_entry_id)`
      );
      try {
        await expect(apply()).rejects.toThrow('incompatible');
      } finally {
        await drop();
        await apply();
      }
    });
  }
);
