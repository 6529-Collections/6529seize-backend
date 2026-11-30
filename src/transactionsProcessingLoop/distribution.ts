import { EntityManager } from 'typeorm';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  MANIFOLD,
  NULL_ADDRESS,
  TRANSACTIONS_TABLE
} from '@/constants';
import { fetchMaxTransactionByBlockNumber, getDataSource } from '../db';
import { DistributionNormalized } from '../entities/IDistribution';
import { Transaction } from '../entities/ITransaction';
import { TransactionsProcessedDistributionBlock } from '../entities/ITransactionsProcessing';
import { Logger } from '../logging';
import { sqlExecutor } from '../sql-executor';
import {
  getLastProcessingBlock,
  persistBlock
} from './db.transactions_processing';

const logger = Logger.get('TRANSACTIONS_PROCESSING_DISTRIBUTIONS');

export const updateDistributionMints = async (reset?: boolean) => {
  let blockRepo = getDataSource().getRepository(
    TransactionsProcessedDistributionBlock
  );
  const lastProcessingBlock = await getLastProcessingBlock(blockRepo, reset);
  const maxBlockTransaction = await fetchMaxTransactionByBlockNumber();

  if (!maxBlockTransaction) {
    throw new Error('No max transaction block');
  }

  // Only up to the block this run records as processed: a mint committed in
  // a later block after the read above is left to the next run, which starts
  // after that block. Unbounded, it was counted now and again by the next run.
  //
  // One cursor for every contract: the highest block of all transactions.
  // The transactions loops keep their own cursors and can be ahead of each
  // other, so a mint a slower loop commits at or below this cursor later is
  // not counted. A cursor per contract needs a contract column in the cursor
  // table, a schema change. The mint log's rebuilder (mint-log-rebuild.ts)
  // counts by the same rule: after the cursor, up to the highest block.
  const transactions: Transaction[] = await sqlExecutor.execute(
    `SELECT * FROM ${TRANSACTIONS_TABLE}
    WHERE block > :lastProcessingBlock
    AND block <= :maxBlock
    AND from_address IN (:manifold, :nullAddress)
    AND value > 0
    ORDER BY block asc;`,
    {
      lastProcessingBlock,
      maxBlock: maxBlockTransaction.block,
      manifold: MANIFOLD,
      nullAddress: NULL_ADDRESS
    }
  );

  if (transactions.length === 0) {
    logger.info(`[NO TRANSACTIONS TO PROCESS]`);
    await persistBlock(blockRepo, maxBlockTransaction);
    logger.info(`[BLOCK ${maxBlockTransaction.block} PERSISTED]`);
    return;
  }

  logger.info(`[${transactions.length} TRANSACTIONS TO PROCESS]`);

  await getDataSource().transaction(async (entityManager) => {
    for (const tr of transactions) {
      await processTransaction(tr, entityManager);
    }
    blockRepo = entityManager.getRepository(
      TransactionsProcessedDistributionBlock
    );
    await persistBlock(blockRepo, maxBlockTransaction);
    logger.info(`[BLOCK ${maxBlockTransaction.block} PERSISTED]`);
  });
};

async function processTransaction(
  transaction: Transaction,
  entityManager: EntityManager
) {
  const filters = `
    WHERE LOWER(${DISTRIBUTION_NORMALIZED_TABLE}.wallet) = LOWER(?)
    AND LOWER(${DISTRIBUTION_NORMALIZED_TABLE}.contract) = LOWER(?)
    AND ${DISTRIBUTION_NORMALIZED_TABLE}.card_id = ?`;
  const filterParams = [
    transaction.to_address,
    transaction.contract,
    transaction.token_id
  ];

  const distribution: DistributionNormalized[] = await entityManager.query(
    `SELECT * FROM ${DISTRIBUTION_NORMALIZED_TABLE} ${filters}`,
    filterParams
  );

  if (distribution.length === 0) {
    logger.info(
      `[MINT WITH NO DISTRIBUTION FOUND FOR HASH ${transaction.transaction}] : [CONTRACT ${transaction.contract}] :[TOKEN ID ${transaction.token_id}]`
    );
  }

  if (distribution.length === 1) {
    const newMinted = distribution[0].minted + transaction.token_count;
    const newTotal = newMinted + distribution[0].airdrops;
    await entityManager.query(
      `UPDATE ${DISTRIBUTION_NORMALIZED_TABLE}
      SET minted = ?, total_count = ?
      ${filters}`,
      [newMinted, newTotal, ...filterParams]
    );
  }

  if (distribution.length > 1) {
    logger.error(
      `[DUPLICATE DISTRIBUTIONS FOUND FOR ${transaction.to_address} ${transaction.contract} ${transaction.token_id}]`
    );
  }
}
