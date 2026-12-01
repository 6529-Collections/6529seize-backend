import { MEMES_CONTRACT, TRANSACTIONS_TABLE } from '@/constants';
import type { Transaction } from '@/entities/ITransaction';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { buildTransaction } from '@/tests/test.transactions.helpers';
import {
  parseSeaportSalePriceRepairRequest,
  repairSeaportSalePrices
} from '@/transactions/seaport-sale-repair';
import {
  SEAPORT_SALE_REPAIR_TARGETS,
  type SeaportSaleRepairTarget
} from '@/transactions/seaport-sale-repair-targets';
import { transferReconciliationDb } from '@/transactions/transfer-reconciliation.db';

const [november, september] = SEAPORT_SALE_REPAIR_TARGETS;
const ETH_USD = 1636.5;

const seeds = SEAPORT_SALE_REPAIR_TARGETS.flatMap((target) =>
  target.listings.map(([tokenId, seller]) => ({
    ...buildTransaction(
      seller,
      target.buyer,
      MEMES_CONTRACT.toLowerCase(),
      tokenId,
      1,
      target.incorrectPriceEth
    ),
    transaction: target.hash,
    block: target.block,
    eth_price_usd: ETH_USD,
    value_usd: target.incorrectPriceEth * ETH_USD,
    gas: 0.0002,
    gas_usd: 0.0002 * ETH_USD,
    royalties: 0.001
  }))
);

function storedSales(target: SeaportSaleRepairTarget): Promise<Transaction[]> {
  return sqlExecutor.execute(
    `SELECT * FROM ${TRANSACTIONS_TABLE}
     WHERE transaction = :hash ORDER BY token_id`,
    { hash: target.hash }
  );
}

function run(target: SeaportSaleRepairTarget, mode: 'DRY_RUN' | 'APPLY') {
  return repairSeaportSalePrices(
    parseSeaportSalePriceRepairRequest({ mode, transaction_hash: target.hash })
  );
}

describeWithSeed(
  'Seaport Memes sale repair',
  { table: TRANSACTIONS_TABLE, rows: seeds },
  () => {
    it('previews the 34 corrected listing prices without writing', async () => {
      const before = await storedSales(november);
      const preview = await run(november, 'DRY_RUN');
      expect(preview.changes).toHaveLength(34);
      expect(preview.changes[0]).toMatchObject({
        tokenId: 48,
        oldPriceEth: 2.877079,
        priceEth: 0.0399,
        priceUsd: 0.0399 * ETH_USD
      });
      expect(
        preview.changes.reduce((total, sale) => total + sale.priceEth, 0)
      ).toBeCloseTo(2.877079, 8);
      expect(await storedSales(november)).toEqual(before);
      expect(await transferReconciliationDb.pending('activity')).toEqual([]);
    });

    it('applies ETH and USD prices, queues activity, and can be retried', async () => {
      const before = await storedSales(september);
      const unrelated = await storedSales(november);
      const result = await run(september, 'APPLY');
      expect(
        result.changes.map((sale) => [sale.tokenId, sale.priceEth])
      ).toEqual([
        [55, 0.0179489],
        [56, 0.01755],
        [60, 0.0169],
        [73, 0.01967]
      ]);
      expect(await storedSales(september)).toEqual(
        before.map((row, index) => {
          const correction = result.changes[index];
          return {
            ...row,
            value: correction.priceEth,
            value_usd: correction.priceUsd
          };
        })
      );
      expect(await storedSales(november)).toEqual(unrelated);
      const queued = await transferReconciliationDb.pending('activity');
      expect(new Set(queued.map((row) => row.wallet))).toEqual(
        new Set([september.buyer, ...before.map((row) => row.from_address)])
      );
      expect(await transferReconciliationDb.pending('owners')).toEqual([]);
      expect((await run(september, 'APPLY')).changes).toEqual([]);
      expect(await transferReconciliationDb.pending('activity')).toEqual(
        queued
      );
    });

    it('refuses to overwrite a sale with an unexpected stored price', async () => {
      await sqlExecutor.execute(
        `UPDATE ${TRANSACTIONS_TABLE} SET value = 0.3
         WHERE transaction = :hash AND token_id = :tokenId`,
        { hash: september.hash, tokenId: 73 }
      );
      const before = await storedSales(september);
      await expect(run(september, 'APPLY')).rejects.toThrow(
        'Unexpected stored ETH price'
      );
      expect(await storedSales(september)).toEqual(before);
      expect(await transferReconciliationDb.pending('activity')).toEqual([]);
    });

    it('rolls back the price changes when wallet refresh cannot be queued', async () => {
      const before = await storedSales(september);
      const enqueue = jest
        .spyOn(transferReconciliationDb, 'enqueue')
        .mockRejectedValueOnce(new Error('activity queue unavailable'));
      try {
        await expect(run(september, 'APPLY')).rejects.toThrow(
          'activity queue unavailable'
        );
        expect(await storedSales(september)).toEqual(before);
        expect(await transferReconciliationDb.pending('activity')).toEqual([]);
      } finally {
        enqueue.mockRestore();
      }
    });
  }
);
