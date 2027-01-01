import { EntityManager } from 'typeorm';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  MANIFOLD,
  NULL_ADDRESS,
  TRANSACTIONS_TABLE
} from '@/constants';
import { getDataSource } from '../db';
import { DistributionNormalized } from '../entities/IDistribution';
import { Transaction } from '../entities/ITransaction';
import { TransactionsProcessedDistributionBlock } from '../entities/ITransactionsProcessing';
import { Logger } from '../logging';
import { sqlExecutor } from '../sql-executor';
import {
  getLastProcessingBlock,
  persistBlock
} from './db.transactions_processing';
import { fetchDistributionMintBound } from './distribution-mint-bound';

const logger = Logger.get('TRANSACTIONS_PROCESSING_DISTRIBUTIONS');

export const updateDistributionMints = async (reset?: boolean) => {
  let blockRepo = getDataSource().getRepository(
    TransactionsProcessedDistributionBlock
  );
  const lastProcessingBlock = await getLastProcessingBlock(blockRepo, reset);
  // The newest memes block (distribution-mint-bound.ts), read once: mints
  // are counted up to it and it is recorded as the cursor, so a mint
  // committed later above it is counted by a later run, once. The mint log's
  // rebuilder (mint-log-rebuild.ts) counts up to the same bound.
  const bound = await fetchDistributionMintBound(sqlExecutor);
  if (!bound) {
    logger.info(`[NO MEMES TRANSACTIONS TO COUNT UP TO]`);
    return;
  }
  if (bound.block <= Number(lastProcessingBlock)) {
    logger.info(
      `[NOTHING NEW] [BOUND ${bound.block}] [CURSOR ${lastProcessingBlock}]`
    );
    return;
  }
  const cursor = {
    block: bound.block,
    transaction_date: new Date(bound.timestamp)
  };

  const transactions: Transaction[] = await sqlExecutor.execute(
    `SELECT * FROM ${TRANSACTIONS_TABLE}
    WHERE block > :lastProcessingBlock
    AND block <= :maxBlock
    AND from_address IN (:manifold, :nullAddress)
    AND value > 0
    ORDER BY block asc;`,
    {
      lastProcessingBlock,
      maxBlock: bound.block,
      manifold: MANIFOLD,
      nullAddress: NULL_ADDRESS
    }
  );

  if (transactions.length === 0) {
    logger.info(`[NO TRANSACTIONS TO PROCESS]`);
    await persistBlock(blockRepo, cursor);
    logger.info(`[BLOCK ${cursor.block} PERSISTED]`);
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
    await persistBlock(blockRepo, cursor);
    logger.info(`[BLOCK ${cursor.block} PERSISTED]`);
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

  const distribution: Pick<DistributionNormalized, 'wallet' | 'contract'>[] =
    await entityManager.query(
      `SELECT wallet, contract FROM ${DISTRIBUTION_NORMALIZED_TABLE} ${filters}`,
      filterParams
    );

  if (distribution.length === 0) {
    logger.info(
      `[MINT WITH NO DISTRIBUTION FOUND FOR HASH ${transaction.transaction}] : [CONTRACT ${transaction.contract}] :[TOKEN ID ${transaction.token_id}]`
    );
  }

  if (distribution.length === 1) {
    const [{ wallet, contract }] = distribution;
    // MySQL evaluates these single-table assignments left to right. Compute
    // total_count from the locked row before incrementing its minted column.
    await entityManager.query(
      `UPDATE ${DISTRIBUTION_NORMALIZED_TABLE}
      SET total_count = minted + airdrops + ?, minted = minted + ?
      WHERE card_id = ? AND contract = ? AND wallet = ?`,
      [
        transaction.token_count,
        transaction.token_count,
        transaction.token_id,
        contract,
        wallet
      ]
    );
  }

  if (distribution.length > 1) {
    logger.error(
      `[DUPLICATE DISTRIBUTIONS FOUND FOR ${transaction.to_address} ${transaction.contract} ${transaction.token_id}]`
    );
  }
}
