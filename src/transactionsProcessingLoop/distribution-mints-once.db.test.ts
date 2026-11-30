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

    it('gives contracts without distributions no say in its cursor', async () => {
      await transfer(FIRST, 101);
      await transfer(GRADIENTS_SALE, 105, {
        from: SELLER,
        contract: GRADIENT_CONTRACT,
        value: 0.1
      });

      await updateDistributionMints();

      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: 101 });
    });

    it('counts a mint the slower loop commits after the faster one moved ahead', async () => {
      // The memes loop is at block 105 (a mint), the Meme Lab loop at 101.
      await transfer(FIRST, 105);
      await transfer(LAB_SALE, 101, {
        from: SELLER,
        contract: LAB,
        value: 0.1
      });
      await updateDistributionMints();
      // Counted up to the slower loop's block: the memes mint waits.
      expect(await counts()).toEqual({ minted: 0, total: 1, cursor: 101 });

      // The Meme Lab loop then commits a mint in block 103, below 105.
      await transfer(LAB_MINT, 103, { contract: LAB });
      await updateDistributionMints();
      expect(await counts(LAB)).toEqual({ minted: 1, total: 2, cursor: 103 });

      // It catches up past 105: the memes mint is counted, each once.
      await transfer(LAB_LATER_SALE, 106, {
        from: SELLER,
        contract: LAB,
        value: 0.1
      });
      await updateDistributionMints();
      await updateDistributionMints();
      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: 105 });
      expect(await counts(LAB)).toEqual({ minted: 1, total: 2, cursor: 105 });
    });

    it('stays a fixed distance behind the newest block while a contract is quiet', async () => {
      // Meme Lab's last transfer is far behind: it is taken as quiet.
      await transfer(LAB_SALE, 101, {
        from: SELLER,
        contract: LAB,
        value: 0.1
      });
      await transfer(FIRST, 300);
      await transfer(SECOND, 500);
      await updateDistributionMints();
      const behind = 500 - bound.QUIET_CONTRACT_BLOCKS;
      expect(await counts()).toEqual({ minted: 1, total: 2, cursor: behind });

      await transfer(THIRD, 700, { from: SELLER, value: 0.1 });
      await updateDistributionMints();
      expect(await counts()).toEqual({
        minted: 2,
        total: 3,
        cursor: 700 - bound.QUIET_CONTRACT_BLOCKS
      });
    });
  }
);
