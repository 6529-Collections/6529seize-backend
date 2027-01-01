import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { PROFILES_ACTIVITY_LOGS_TABLE as table } from '@/constants';
import {
  ProfileActivityLog,
  PROFILE_ACTIVITY_LOG_WAVE_INDEX
} from '@/entities/IProfileActivityLog';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyProfileActivityLogWaveIndex } from './profile-activity-log-wave-index';

const index = PROFILE_ACTIVITY_LOG_WAVE_INDEX.name;

describeWithSeed('Profile activity log wave index', [], () => {
  const source = new DataSource({
    type: 'mysql',
    host: env.getStringOrThrow('DB_HOST'),
    port: env.getIntOrThrow('DB_PORT'),
    username: env.getStringOrThrow('DB_USER'),
    password: env.getStringOrThrow('DB_PASS'),
    database: env.getStringOrThrow('DB_NAME'),
    entities: [ProfileActivityLog],
    synchronize: false
  });
  const apply = () => applyProfileActivityLogWaveIndex(source);
  const drop = () =>
    source.query(
      `ALTER TABLE ${table} DROP INDEX ${index}, ALGORITHM=INPLACE, LOCK=NONE`
    );
  const columns = () =>
    source.query(
      `SELECT column_name AS column_name FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
        ORDER BY seq_in_index`,
      [table, index]
    );

  beforeAll(async () => {
    await source.initialize();
  });

  // Other suites read wave logs without the index, as a new database does.
  afterAll(async () => {
    try {
      if ((await columns()).length) await drop();
    } finally {
      await source.destroy();
    }
  });

  it('is left out of entity sync, built online and kept through sync and retries', async () => {
    await source.synchronize();
    await expect(columns()).resolves.toEqual([]);
    await expect(apply()).resolves.toBe(1);
    await expect(columns()).resolves.toEqual([
      { column_name: 'additional_data_2' },
      { column_name: 'type' },
      { column_name: 'created_at' }
    ]);
    await source.synchronize();
    await expect(columns()).resolves.toHaveLength(3);
    await expect(apply()).resolves.toBe(0);
    await source.query(
      `ALTER TABLE ${table} ALTER INDEX ${index} INVISIBLE, ALGORITHM=INPLACE, LOCK=NONE`
    );
    await expect(apply()).resolves.toBe(1);
    await expect(apply()).resolves.toBe(0);
  });

  it('leaves a conflicting definition untouched', async () => {
    if ((await columns()).length) await drop();
    await source.query(
      `ALTER TABLE ${table} ADD INDEX ${index} (type, additional_data_2)`
    );
    try {
      await expect(apply()).rejects.toThrow('incompatible');
    } finally {
      await drop();
    }
  });
});
