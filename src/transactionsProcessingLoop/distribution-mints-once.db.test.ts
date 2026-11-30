import 'reflect-metadata';
import * as db from '@/db';
import * as Entities from '@/entities/entities';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  GRADIENT_CONTRACT,
  MEMES_CONTRACT,
  NULL_ADDRESS,
  TRANSACTIONS_PROCESSED_DISTRIBUTION_BLOCKS_TABLE,
  TRANSACTIONS_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { updateDistributionMints } from './distribution';

// Obviously fake wallets and hashes.
const WALLET = '0x00000000000000000000000000000000000000a1';
const SELLER = '0x00000000000000000000000000000000000000b2';
const CARD = 600;
const FIRST = '0x' + '1'.repeat(64);
const SECOND = '0x' + '2'.repeat(64);
const GRADIENTS_SALE = '0x' + '6'.repeat(64);
const MEMES = MEMES_CONTRACT.toLowerCase();

function transfer(
  hash: string,
  block: number,
  opts: { from?: string; contract?: string; value?: number } = {}
) {
  return sqlExecutor.execute(
    `INSERT INTO ${TRANSACTIONS_TABLE}
      (created_at, transaction, block, transaction_date, from_address, to_address,
       contract, token_id, token_count, value, primary_proceeds, royalties,
       gas_gwei, gas_price, gas_price_gwei, gas)
      VALUES (NOW(), :hash, :block, '2026-11-26 15:00:00', :from, :to, :contract,
       :card, 1, :value, 0, 0, 0, 0, 0, 0)`,
    {
      hash,
      block,
      from: opts.from ?? NULL_ADDRESS,
      to: WALLET,
      contract: (opts.contract ?? MEMES).toLowerCase(),
      card: CARD,
      value: opts.value ?? 0.06529
    }
  );
}

async function counts() {
  const [row] = await sqlExecutor.execute<{
    minted: number;
    total_count: number;
  }>(
    `SELECT minted, total_count FROM ${DISTRIBUTION_NORMALIZED_TABLE}
      WHERE wallet = :wallet AND contract = :contract AND card_id = :card`,
    { wallet: WALLET, contract: MEMES, card: CARD }
  );
  const [cursor] = await sqlExecutor.execute<{ block: number }>(
    `SELECT MAX(block) AS block FROM ${TRANSACTIONS_PROCESSED_DISTRIBUTION_BLOCKS_TABLE}`
  );
  return {
    minted: Number(row.minted),
    total: Number(row.total_count),
    cursor: Number(cursor.block)
  };
}

beforeAll(async () => {
  expect(process.env.DB_HOST).toMatch(/^(localhost|127\.0\.0\.1)$/);
  await db.connect(
    Object.values(Entities).filter((e) => typeof e === 'function') as never,
    false,
    { database: process.env.DB_NAME!, failOnInitializationError: true }
  );
});

afterAll(async () => {
  if (db.getDataSource()?.isInitialized) await db.disconnect();
});

describeWithSeed(
  'distribution mint counts',
  [
    {
      table: TRANSACTIONS_PROCESSED_DISTRIBUTION_BLOCKS_TABLE,
      rows: [{ created_at: new Date(), block: 100, timestamp: 0 }]
    },
    {
      table: DISTRIBUTION_NORMALIZED_TABLE,
      rows: [
        {
          card_id: CARD,
          contract: MEMES,
          wallet: WALLET,
          wallet_display: WALLET,
          card_name: 'Probe card',
          mint_date: '2026-11-26 00:00:00',
          airdrops: 1,
          total_spots: 5,
          total_count: 1,
          minted: 0
        }
      ]
    }
  ],
  () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('counts a mint committed between its two reads once, across two runs', async () => {
      await transfer(FIRST, 101);
      // A transactions loop commits the second mint, in a later block, just
      // after this run has read the highest block.
      const readMax = db.fetchMaxTransactionByBlockNumber;
      jest
        .spyOn(db, 'fetchMaxTransactionByBlockNumber')
        .mockImplementationOnce(async (contract) => {
          const max = await readMax(contract);
          await transfer(SECOND, 102);
          return max;
        });
      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: 101 });

      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 2, total: 3, cursor: 102 });

      // Nothing new: nothing counted again.
      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 2, total: 3, cursor: 102 });
    });

    it('records the highest block of any contract as its one cursor', async () => {
      await transfer(FIRST, 101);
      await transfer(GRADIENTS_SALE, 105, {
        from: SELLER,
        contract: GRADIENT_CONTRACT,
        value: 0.1
      });

      await updateDistributionMints();

      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: 105 });
    });
  }
);
