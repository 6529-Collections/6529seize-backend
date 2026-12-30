import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { ActivityEventEntity } from '@/entities/IActivityEvent';
import { IdentitySubscriptionEntity } from '@/entities/IIdentitySubscription';
import { widenWaveIdColumnsBeforeSchemaSync } from './wave-id-columns-schema';

const TABLES = ['identity_subscriptions', 'activity_events'];
/** A wave made on the 6529 Network: its 6529.io id is its chain id. */
const CHAIN_WAVE = `0x${'ab'.repeat(32)}`;
const WAVE = '6f1d2b1e-6a0c-4f43-9e47-0d3f0b4c2a11';

describe('wave id column widening', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await new DataSource({
      type: 'mysql',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      username: process.env.DB_USER,
      password: process.env.DB_PASS,
      database: process.env.DB_NAME,
      entities: [ActivityEventEntity, IdentitySubscriptionEntity],
      timezone: 'Z'
    }).initialize();
  });

  afterAll(async () => {
    for (const table of TABLES) await source.query(`DELETE FROM ${table}`);
    await source.destroy();
  });

  /** Each table's target_id column as MySQL has it. */
  async function targetColumns() {
    const rows: {
      table_name: string;
      max_length: number | string;
      charset: string;
      collation_name: string;
      is_nullable: string;
    }[] = await source.query(
      `SELECT TABLE_NAME AS table_name, CHARACTER_MAXIMUM_LENGTH AS max_length,
              CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation_name,
              IS_NULLABLE AS is_nullable
         FROM information_schema.columns
        WHERE table_schema = DATABASE() AND column_name = 'target_id'
          AND table_name IN (?)
        ORDER BY table_name`,
      [TABLES]
    );
    return rows.map((row) => ({ ...row, max_length: Number(row.max_length) }));
  }

  /** Each table's indexes, by name, with their columns in order. */
  async function indexes() {
    return source.query(
      `SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name,
              NON_UNIQUE AS non_unique,
              GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns
         FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name IN (?)
        GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE
        ORDER BY table_name, index_name`,
      [TABLES]
    );
  }

  it('widens both columns from 50 to 100, keeps their rows and indexes, and leaves the sync nothing to do', async () => {
    await source.synchronize();
    const declared = await targetColumns();
    const declaredIndexes = await indexes();
    expect(declared.map((it) => it.max_length)).toEqual([100, 100]);

    // As production has them today: varchar(50), same set and collation.
    for (const { table_name, charset, collation_name } of declared) {
      await source.query(`DELETE FROM ${table_name}`);
      await source.query(
        `ALTER TABLE ${table_name} MODIFY COLUMN target_id VARCHAR(50)
           CHARACTER SET ${charset} COLLATE ${collation_name} NOT NULL`
      );
    }
    await source.query(
      `INSERT INTO identity_subscriptions
         (subscriber_id, target_id, target_type, target_action, wave_id)
       VALUES ('alice', ?, 'WAVE', 'DROP_CREATED', ?)`,
      [WAVE, WAVE]
    );
    await source.query(
      `INSERT INTO activity_events
         (target_id, target_type, action, drop_id, data, created_at, wave_id)
       VALUES ('alice', 'IDENTITY', 'DROP_CREATED', 'drop-1', '{}', 1, ?)`,
      [WAVE]
    );

    await widenWaveIdColumnsBeforeSchemaSync(source);

    expect(await targetColumns()).toEqual(declared);
    expect(await indexes()).toEqual(declaredIndexes);
    expect((await source.driver.createSchemaBuilder().log()).upQueries).toEqual(
      []
    );
    await expect(
      source.query('SELECT target_id FROM identity_subscriptions')
    ).resolves.toEqual([{ target_id: WAVE }]);
    await expect(
      source.query('SELECT target_id FROM activity_events')
    ).resolves.toEqual([{ target_id: 'alice' }]);

    // A wave made on the 6529 Network can now be joined.
    await source.query(
      `INSERT INTO identity_subscriptions
         (subscriber_id, target_id, target_type, target_action, wave_id)
       VALUES ('bob', ?, 'WAVE', 'DROP_CREATED', ?)`,
      [CHAIN_WAVE, CHAIN_WAVE]
    );

    // Run again, as db-migrate does after the sync: nothing changes.
    await widenWaveIdColumnsBeforeSchemaSync(source);
    expect(await targetColumns()).toEqual(declared);
    const [{ n }] = await source.query(
      'SELECT COUNT(*) AS n FROM identity_subscriptions'
    );
    expect(Number(n)).toBe(2);
  });
});
