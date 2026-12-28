import { GRADIENT_CONTRACT, TRANSACTIONS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { buildTransaction } from '@/tests/test.transactions.helpers';
import { GRADIENT_DUTCH_SALES } from '@/transactions/gradient-dutch-sales';
import {
  parseSalePriceRepairRequest,
  repairSalePrices
} from '@/transactions/sale-price-repair';
import { transferReconciliationDb } from '@/transactions/transfer-reconciliation.db';

const seeds = GRADIENT_DUTCH_SALES.map((target) => {
  const [token, seller] = target.listings[0];
  return {
    ...buildTransaction(
      seller,
      target.buyer,
      GRADIENT_CONTRACT,
      token,
      1,
      target.incorrectPriceEth
    ),
    transaction: target.hash,
    block: target.block,
    eth_price_usd: 4000,
    value_usd: target.incorrectPriceEth * 4000
  };
});
const hash =
  '0x58eb6a17b75e4ce39b5d329621a877d819430fe47c0bf05eca6a1f2c23aad2c5';
function run(mode: 'DRY_RUN' | 'APPLY', transactionHash = hash) {
  return repairSalePrices(
    parseSalePriceRepairRequest({
      job: 'WYVERN_GRADIENT_DUTCH_PRICE_REPAIR',
      transaction_hash: transactionHash,
      mode
    })
  );
}
function prices() {
  return sqlExecutor.execute<{
    token_id: number;
    value: number;
    value_usd: number;
  }>(
    `SELECT token_id, value, value_usd FROM ${TRANSACTIONS_TABLE} WHERE contract = :contract ORDER BY token_id`,
    { contract: GRADIENT_CONTRACT }
  );
}

describeWithSeed(
  'Gradient price repair',
  { table: TRANSACTIONS_TABLE, rows: seeds },
  () => {
    it('previews and changes only #35, then does nothing on retry', async () => {
      const before = await prices();
      const preview = await run('DRY_RUN');
      expect(preview.changes).toEqual([
        expect.objectContaining({
          tokenId: 35,
          oldPriceEth: 2.49211043,
          priceEth: 1.22416991
        })
      ]);
      expect(await prices()).toEqual(before);
      expect((await run('APPLY')).changes).toEqual(preview.changes);
      expect(await prices()).toEqual(
        before.map((row) =>
          Number(row.token_id) === 35
            ? { ...row, value: 1.22416991, value_usd: 1.22416991 * 4000 }
            : row
        )
      );
      expect((await run('APPLY')).changes).toEqual([]);
      expect(await transferReconciliationDb.pending('activity')).toHaveLength(
        2
      );
    });

    it('repairs all 13 settlements and leaves no changes to replay', async () => {
      for (const target of GRADIENT_DUTCH_SALES) {
        const preview = await run('DRY_RUN', target.hash);
        expect(preview.changes).toHaveLength(1);
        expect((await run('APPLY', target.hash)).changes).toEqual(
          preview.changes
        );
        expect((await run('DRY_RUN', target.hash)).changes).toEqual([]);
      }
      const repaired = await prices();
      expect(repaired).toHaveLength(13);
      expect(
        repaired.reduce((sum, row) => sum + Math.round(row.value * 1e8), 0)
      ).toBe(2985620881);
      for (const row of repaired) {
        expect(row.value_usd).toBeCloseTo(row.value * 4000, 8);
      }
      // One buyer won two auctions. Queue each wallet only once.
      expect(await transferReconciliationDb.pending('activity')).toHaveLength(
        13
      );
    });

    it('refuses an unexpected existing price', async () => {
      await sqlExecutor.execute(
        `UPDATE ${TRANSACTIONS_TABLE} SET value=99 WHERE transaction=:hash`,
        { hash }
      );
      await expect(run('APPLY')).rejects.toThrow('Unexpected stored ETH price');
      expect(await transferReconciliationDb.pending('activity')).toEqual([]);
    });
  }
);
