import 'reflect-metadata';
import * as db from '@/db';
import * as Entities from '@/entities/entities';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  GRADIENT_CONTRACT,
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  NULL_ADDRESS,
  TRANSACTIONS_PROCESSED_DISTRIBUTION_BLOCKS_TABLE,
  TRANSACTIONS_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { EntityManager } from 'typeorm';
import { updateDistributionMints } from './distribution';
import * as bound from './distribution-mint-bound';

// Obviously fake wallets and hashes.
const WALLET = '0x00000000000000000000000000000000000000a1';
const SELLER = '0x00000000000000000000000000000000000000b2';
const CARD = 600;
const FIRST = '0x' + '1'.repeat(64);
const SECOND = '0x' + '2'.repeat(64);
const THIRD = '0x' + '3'.repeat(64);
const LAB_SALE = '0x' + '4'.repeat(64);
const LAB_MINT = '0x' + '5'.repeat(64);
const GRADIENTS_SALE = '0x' + '6'.repeat(64);
const LAB_LATER_SALE = '0x' + '7'.repeat(64);
const MEMES = MEMES_CONTRACT.toLowerCase();
const LAB = MEMELAB_CONTRACT.toLowerCase();

const distributionRow = (contract: string) => ({
  card_id: CARD,
  contract,
  wallet: WALLET,
  wallet_display: WALLET,
  card_name: 'Probe card',
  mint_date: '2026-11-26 00:00:00',
  airdrops: 1,
  total_spots: 5,
  total_count: 1,
  minted: 0
});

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

async function counts(contract = MEMES) {
  const [row] = await sqlExecutor.execute<{
    minted: number;
    total_count: number;
  }>(
    `SELECT minted, total_count FROM ${DISTRIBUTION_NORMALIZED_TABLE}
      WHERE wallet = :wallet AND contract = :contract AND card_id = :card`,
    { wallet: WALLET, contract, card: CARD }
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
      rows: [distributionRow(MEMES), distributionRow(LAB)]
    }
  ],
  () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('counts a mint committed between its two reads once, across two runs', async () => {
      await transfer(FIRST, 101);
      // The memes loop commits the second mint, in a later block, just after
      // this run has read its bound.
      const readBound = bound.fetchDistributionMintBound;
      jest
        .spyOn(bound, 'fetchDistributionMintBound')
        .mockImplementationOnce(async (executor, connection) => {
          const read = await readBound(executor, connection);
          await transfer(SECOND, 102);
          return read;
        });
      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: 101 });

      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 2, total: 3, cursor: 102 });

      // Nothing new: nothing counted again.
      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 2, total: 3, cursor: 102 });
    });

    it('uses the airdrop amount committed after its wallet lookup', async () => {
      await transfer(FIRST, 101);
      const readWallet = EntityManager.prototype.query;
      jest
        .spyOn(EntityManager.prototype, 'query')
        .mockImplementation(async function (this: EntityManager, sql, params) {
          const result = await readWallet.call(this, sql, params);
          if (
            sql.startsWith(
              `SELECT wallet, contract FROM ${DISTRIBUTION_NORMALIZED_TABLE}`
            )
          ) {
            await sqlExecutor.execute(
              `UPDATE ${DISTRIBUTION_NORMALIZED_TABLE}
               SET airdrops = 33, total_count = minted + 33
               WHERE contract = :contract AND card_id = :card AND wallet = :wallet`,
              { contract: MEMES, card: CARD, wallet: WALLET }
            );
          }
          return result;
        });

      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 1, total: 34, cursor: 101 });
    });

    it('records the newest memes block as its cursor: other contracts have no say', async () => {
      await transfer(FIRST, 101);
      await transfer(GRADIENTS_SALE, 105, {
        from: SELLER,
        contract: GRADIENT_CONTRACT,
        value: 0.1
      });

      await updateDistributionMints();

      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: 101 });
    });

    it('counts a memes mint the memes loop commits after another contract moved ahead', async () => {
      // The Meme Lab loop is at 110; the memes loop at 101.
      await transfer(LAB_SALE, 110, {
        from: SELLER,
        contract: LAB,
        value: 0.1
      });
      await transfer(THIRD, 101, { from: SELLER, value: 0.1 });
      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 0, total: 1, cursor: 101 });

      // The memes loop then commits a mint at 105, below 110.
      await transfer(FIRST, 105);
      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: 105 });
    });

    it('lets a Meme Lab mint above the memes head wait for it', async () => {
      await transfer(FIRST, 101);
      await transfer(LAB_MINT, 105, { contract: LAB });
      await updateDistributionMints();
      expect(await counts(LAB)).toEqual({ minted: 0, total: 1, cursor: 101 });

      await transfer(SECOND, 106);
      await updateDistributionMints();
      expect(await counts(LAB)).toEqual({ minted: 1, total: 2, cursor: 106 });
    });

    it('does not count a Meme Lab mint committed later at or below the cursor (the single-cursor limit, as before)', async () => {
      await transfer(FIRST, 105);
      await updateDistributionMints();
      await transfer(LAB_MINT, 103, { contract: LAB });
      await transfer(LAB_LATER_SALE, 106, {
        from: SELLER,
        contract: LAB,
        value: 0.1
      });
      await updateDistributionMints();

      expect(await counts(LAB)).toEqual({ minted: 0, total: 1, cursor: 105 });
    });
  }
);
