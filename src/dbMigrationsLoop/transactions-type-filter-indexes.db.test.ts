import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { MEMES_CONTRACT, NULL_ADDRESS, TRANSACTIONS_TABLE } from '@/constants';
import {
  Transaction,
  TRANSACTIONS_BLOCK_VALUE_INDEX,
  TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX
} from '@/entities/ITransaction';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyTransactionsTypeFilterIndexes } from './transactions-type-filter-indexes';

const blockIndex = TRANSACTIONS_BLOCK_VALUE_INDEX.name;
const contractIndex = TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX.name;

describeWithSeed(
  'Transactions type filter indexes',
  {
    table: TRANSACTIONS_TABLE,
    rows: [
      {
        created_at: new Date('2026-12-01T00:00:00.000Z'),
        transaction: '0xtype-filter-index-test',
        block: 100,
        transaction_date: new Date('2026-12-01T00:00:00.000Z'),
        from_address: NULL_ADDRESS,
        to_address: '0x00000000000000000000000000000000000000aa',
        contract: MEMES_CONTRACT,
        token_id: 1,
        token_count: 1,
        value: 0,
        primary_proceeds: 0,
        royalties: 0,
        gas_gwei: 0,
        gas_price: 0,
        gas_price_gwei: 0,
        gas: 0
      }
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
      entities: [Transaction],
      synchronize: false
    });
    const indexColumns = async (name: string) =>
      source
        .query(
          `SELECT column_name AS column_name, is_visible AS visible
           FROM information_schema.statistics
           WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
           ORDER BY seq_in_index`,
          [TRANSACTIONS_TABLE, name]
        )
        .then((rows: { column_name: string; visible: string }[]) => rows);
    const expectBothIndexesInPlace = async () => {
      for (const index of [
        TRANSACTIONS_BLOCK_VALUE_INDEX,
        TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX
      ]) {
        expect(await indexColumns(index.name)).toEqual(
          index.columns.map((column) => ({
            column_name: column,
            visible: 'YES'
          }))
        );
      }
    };
    beforeAll(async () => {
      await source.initialize();
      // Each Jest worker reuses one database across test files, and
      // bounded-schema-sync.db.test.ts can leave it without these
      // migration-managed indexes.
      await applyTransactionsTypeFilterIndexes(source);
    });
    afterAll(async () => {
      await source.destroy();
    });

    it('creates both indexes and keeps them through entity sync and retries', async () => {
      await source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\` DROP INDEX \`${blockIndex}\`, DROP INDEX \`${contractIndex}\``
      );
      await expect(applyTransactionsTypeFilterIndexes(source)).resolves.toBe(2);
      await source.synchronize();
      await expect(applyTransactionsTypeFilterIndexes(source)).resolves.toBe(0);
      await expectBothIndexesInPlace();
      expect(
        await source.query(`SELECT transaction FROM \`${TRANSACTIONS_TABLE}\``)
      ).toEqual([{ transaction: '0xtype-filter-index-test' }]);
    });

    it('creates only the missing index', async () => {
      await source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\` DROP INDEX \`${contractIndex}\``
      );
      await expect(applyTransactionsTypeFilterIndexes(source)).resolves.toBe(1);
      await expectBothIndexesInPlace();
    });

    it('makes matching invisible indexes visible in place', async () => {
      await source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\` ALTER INDEX \`${blockIndex}\` INVISIBLE, ALTER INDEX \`${contractIndex}\` INVISIBLE`
      );
      await expect(applyTransactionsTypeFilterIndexes(source)).resolves.toBe(2);
      await expect(applyTransactionsTypeFilterIndexes(source)).resolves.toBe(0);
      await expectBothIndexesInPlace();
    });

    it('rejects a conflicting index definition without changing either index', async () => {
      // Same columns but `value` before the primary key: not in page order.
      await source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\` DROP INDEX \`${blockIndex}\`,
         ADD INDEX \`${blockIndex}\` (block, value)`
      );
      try {
        await expect(
          applyTransactionsTypeFilterIndexes(source)
        ).rejects.toThrow(
          `Transactions type filter index ${blockIndex} is incompatible`
        );
        expect(await indexColumns(blockIndex)).toEqual([
          { column_name: 'block', visible: 'YES' },
          { column_name: 'value', visible: 'YES' }
        ]);
      } finally {
        await source.query(
          `ALTER TABLE \`${TRANSACTIONS_TABLE}\` DROP INDEX \`${blockIndex}\``
        );
        await expect(applyTransactionsTypeFilterIndexes(source)).resolves.toBe(
          1
        );
      }
    });
  }
);
