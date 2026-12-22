import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { COMPETITION_VOTE_HISTORY_TABLE } from '@/constants';
import {
  COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX,
  COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX,
  CompetitionVoteHistoryEntity
} from '@/entities/ICompetitionRuntime';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { archivedVoteActivity } from '@/tests/fixtures/archived-vote-activity.fixture';
import { applyCompetitionVoteHistoryRetainedIndexes } from './competition-vote-history-retained-indexes';

const timeIndex = COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX.name;
const idIndex = COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX.name;

describeWithSeed(
  'Competition vote history retained indexes',
  {
    table: COMPETITION_VOTE_HISTORY_TABLE,
    rows: [
      archivedVoteActivity({
        id: 'index-test',
        profile_id: 'voter',
        competition_id: 'competition',
        created_at: new Date('2026-12-22T12:00:00.000Z'),
        contents: {}
      })
    ]
  },
  () => {
    const source = new DataSource({
      type: 'mysql',
      host: env.getStringOrThrow('DB_HOST'),
      port: env.getIntOrThrow('DB_PORT'),
      username: env.getStringOrThrow('DB_USER'),
      password: env.getStringOrThrow('DB_PASS'),
      database: env.getStringOrThrow('DB_NAME'),
      entities: [CompetitionVoteHistoryEntity],
      synchronize: false
    });

    async function indexColumns(name: string): Promise<string[]> {
      const columns: { column_name: string }[] = await source.query(
        `SELECT column_name AS column_name FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
         ORDER BY seq_in_index`,
        [COMPETITION_VOTE_HISTORY_TABLE, name]
      );
      return columns.map((column) => column.column_name);
    }

    beforeAll(async () => {
      await source.initialize();
      // Each Jest worker reuses one database across test files. Every test
      // starts from both indexes in place.
      await applyCompetitionVoteHistoryRetainedIndexes(source);
    });
    afterAll(async () => {
      await source.destroy();
    });

    it('creates both indexes and keeps them through full entity sync and retries', async () => {
      await source.query(
        `ALTER TABLE \`${COMPETITION_VOTE_HISTORY_TABLE}\` DROP INDEX \`${timeIndex}\`, DROP INDEX \`${idIndex}\``
      );
      await expect(
        applyCompetitionVoteHistoryRetainedIndexes(source)
      ).resolves.toBe(2);
      expect(await indexColumns(timeIndex)).toEqual([
        'competition_id',
        'activity_only',
        'activity_created_at',
        'legacy_activity_id'
      ]);
      expect(await indexColumns(idIndex)).toEqual([
        'competition_id',
        'activity_only',
        'legacy_activity_id'
      ]);
      await source.synchronize();
      await expect(
        applyCompetitionVoteHistoryRetainedIndexes(source)
      ).resolves.toBe(0);
      expect(
        await source.query(
          `SELECT legacy_activity_id AS id FROM \`${COMPETITION_VOTE_HISTORY_TABLE}\``
        )
      ).toEqual([{ id: 'index-test' }]);
    });

    it('creates a missing index and adopts its invisible peer in the same migration', async () => {
      await source.query(
        `ALTER TABLE \`${COMPETITION_VOTE_HISTORY_TABLE}\` ALTER INDEX \`${timeIndex}\` INVISIBLE, DROP INDEX \`${idIndex}\``
      );
      await expect(
        applyCompetitionVoteHistoryRetainedIndexes(source)
      ).resolves.toBe(2);
      await expect(
        applyCompetitionVoteHistoryRetainedIndexes(source)
      ).resolves.toBe(0);
    });

    it('rejects a conflicting index definition before changing its invisible peer', async () => {
      await source.query(
        `ALTER TABLE \`${COMPETITION_VOTE_HISTORY_TABLE}\` ALTER INDEX \`${timeIndex}\` INVISIBLE,
         DROP INDEX \`${idIndex}\`, ADD INDEX \`${idIndex}\` (competition_id)`
      );
      try {
        await expect(
          applyCompetitionVoteHistoryRetainedIndexes(source)
        ).rejects.toThrow(
          `Competition vote history retained index ${idIndex} is incompatible`
        );
        expect(
          await source.query(
            `SELECT DISTINCT is_visible AS visibility FROM information_schema.statistics
             WHERE table_schema=DATABASE() AND table_name=? AND index_name=?`,
            [COMPETITION_VOTE_HISTORY_TABLE, timeIndex]
          )
        ).toEqual([{ visibility: 'NO' }]);
      } finally {
        await source.query(
          `ALTER TABLE \`${COMPETITION_VOTE_HISTORY_TABLE}\` DROP INDEX \`${idIndex}\``
        );
        await expect(
          applyCompetitionVoteHistoryRetainedIndexes(source)
        ).resolves.toBe(2);
      }
    });
  }
);
