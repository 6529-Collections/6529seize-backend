import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { TRANSACTIONS_TABLE } from '@/constants';
import {
  Transaction,
  TRANSACTIONS_FROM_ADDRESS_DATE_INDEX,
  TRANSACTIONS_TO_ADDRESS_DATE_INDEX
} from '@/entities/ITransaction';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyTransactionsAddressDateIndexes } from './transactions-address-date-indexes';

const fromIndex = TRANSACTIONS_FROM_ADDRESS_DATE_INDEX.name;
const toIndex = TRANSACTIONS_TO_ADDRESS_DATE_INDEX.name;
const date = new Date('2026-12-14T12:00:00.000Z');

describeWithSeed(
  'Transactions address date indexes',
  {
    table: TRANSACTIONS_TABLE,
    rows: [
      {
        transaction: '0xindex-test',
        created_at: date,
        transaction_date: date,
        block: 1,
        from_address: '0xfrom',
        to_address: '0xto',
        contract: '0xcontract',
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

    async function indexColumns(name: string): Promise<string[]> {
      const columns: { column_name: string }[] = await source.query(
        `SELECT column_name AS column_name FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
         ORDER BY seq_in_index`,
        [TRANSACTIONS_TABLE, name]
      );
      return columns.map((column) => column.column_name);
    }

    beforeAll(async () => {
      await source.initialize();
      // Each Jest worker reuses one database across test files, and the test
      // schema is built by entity sync, which never creates these
      // synchronize: false indexes. Every test starts from both in place.
      await applyTransactionsAddressDateIndexes(source);
    });
    afterAll(async () => {
      await source.destroy();
    });

    it('creates both indexes and keeps them through full entity sync and retries', async () => {
      await source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\` DROP INDEX \`${fromIndex}\`, DROP INDEX \`${toIndex}\``
      );
      await expect(applyTransactionsAddressDateIndexes(source)).resolves.toBe(
        2
      );
      expect(await indexColumns(fromIndex)).toEqual([
        'from_address',
        'transaction_date'
      ]);
      expect(await indexColumns(toIndex)).toEqual([
        'to_address',
        'transaction_date'
      ]);
      await source.synchronize();
      await expect(applyTransactionsAddressDateIndexes(source)).resolves.toBe(
        0
      );
      expect(
        await source.query(
          `SELECT \`transaction\` AS \`transaction\` FROM \`${TRANSACTIONS_TABLE}\``
        )
      ).toEqual([{ transaction: '0xindex-test' }]);
    });

    it('creates a missing index and adopts its invisible peer in the same migration', async () => {
      await source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\` ALTER INDEX \`${fromIndex}\` INVISIBLE, DROP INDEX \`${toIndex}\``
      );
      await expect(applyTransactionsAddressDateIndexes(source)).resolves.toBe(
        2
      );
      await expect(applyTransactionsAddressDateIndexes(source)).resolves.toBe(
        0
      );
    });

    it('rejects a conflicting index definition before changing its invisible peer', async () => {
      await source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\` ALTER INDEX \`${fromIndex}\` INVISIBLE,
         DROP INDEX \`${toIndex}\`, ADD INDEX \`${toIndex}\` (to_address)`
      );
      try {
        await expect(
          applyTransactionsAddressDateIndexes(source)
        ).rejects.toThrow(
          `Transactions address date index ${toIndex} is incompatible`
        );
        expect(
          await source.query(
            `SELECT DISTINCT is_visible AS visibility FROM information_schema.statistics
             WHERE table_schema=DATABASE() AND table_name=? AND index_name=?`,
            [TRANSACTIONS_TABLE, fromIndex]
          )
        ).toEqual([{ visibility: 'NO' }]);
      } finally {
        await source.query(
          `ALTER TABLE \`${TRANSACTIONS_TABLE}\` DROP INDEX \`${toIndex}\``
        );
        await expect(applyTransactionsAddressDateIndexes(source)).resolves.toBe(
          2
        );
      }
    });
  }
);
