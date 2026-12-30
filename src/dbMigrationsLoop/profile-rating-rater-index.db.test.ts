import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { IDENTITY_CHAIN_RATING_EVENTS_TABLE as table } from '@/constants';
import {
  IdentityChainRatingEventEntity,
  IDENTITY_CHAIN_RATING_RATER_INDEX
} from '@/entities/IIdentityChainMirror';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyProfileRatingRaterIndex } from './profile-rating-rater-index';

const index = IDENTITY_CHAIN_RATING_RATER_INDEX.name;

describeWithSeed('Profile rating rater index', [], () => {
  const source = new DataSource({
    type: 'mysql',
    host: env.getStringOrThrow('DB_HOST'),
    port: env.getIntOrThrow('DB_PORT'),
    username: env.getStringOrThrow('DB_USER'),
    password: env.getStringOrThrow('DB_PASS'),
    database: env.getStringOrThrow('DB_NAME'),
    entities: [IdentityChainRatingEventEntity],
    synchronize: false
  });
  const apply = () => applyProfileRatingRaterIndex(source);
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

  it('adds the ordered index online and keeps it through sync, retries and rollback', async () => {
    await drop();
    await expect(apply()).resolves.toBe(1);
    const columns = await source.query(
      `SELECT column_name AS column_name FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
        ORDER BY seq_in_index`,
      [table, index]
    );
    expect(columns).toEqual([
      { column_name: 'rater_profile_id' },
      { column_name: 'height' }
    ]);
    await source.synchronize();
    await expect(apply()).resolves.toBe(0);
    await source.query(
      `ALTER TABLE ${table} ALTER INDEX ${index} INVISIBLE, ALGORITHM=INPLACE, LOCK=NONE`
    );
    await expect(apply()).resolves.toBe(1);
    await expect(apply()).resolves.toBe(0);
  });

  it('leaves a conflicting definition untouched', async () => {
    await drop();
    await source.query(
      `ALTER TABLE ${table} ADD INDEX ${index} (height, rater_profile_id)`
    );
    try {
      await expect(apply()).rejects.toThrow('incompatible');
    } finally {
      await drop();
      await apply();
    }
  });
});
