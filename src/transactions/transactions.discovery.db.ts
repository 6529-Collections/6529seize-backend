import { dbSupplier, LazyDbAccessCompatibleService } from '../sql-executor';
import {
  TRANSACTIONS_TABLE,
  UNVERIFIED_MINT_PRICING_ALERTS_TABLE
} from '@/constants';
import { RequestContext } from '@/request.context';
import { DbPoolName } from '@/db-query.options';
import { collections } from '@/collections';
import { refreshTransactionUsdAtWrite } from '@/eth-prices/transaction-usd';
import { Transaction } from '../entities/ITransaction';
import {
  transferReconciliationDb,
  transferWallets
} from './transfer-reconciliation.db';

export interface UnverifiedMintPricing {
  readonly block: number;
  readonly tx_hash: string;
  readonly row_count: number;
  readonly trace_categories: string;
}

export interface MintPricingAlertScope {
  readonly chainId: number;
  readonly contract: string;
}

export interface MintPricingAlertBatch extends MintPricingAlertScope {
  readonly mints: readonly UnverifiedMintPricing[];
  readonly resolvedHashes: readonly string[];
}

const ALERTS_TABLE = UNVERIFIED_MINT_PRICING_ALERTS_TABLE;
const ALERT_WRITE_BATCH_SIZE = 150;
const DUE_ALERTS =
  'chain_id = :chainId AND contract = :contract AND drop_id IS NULL AND next_attempt_at <= :now';

function alertScope(scope: MintPricingAlertScope) {
  return { chainId: scope.chainId, contract: scope.contract.toLowerCase() };
}

export class TransactionsDiscoveryDb extends LazyDbAccessCompatibleService {
  async getLatestTransactionsBlockForContract(
    contract: string
  ): Promise<number> {
    return this.db
      .execute(
        `select max(t.block) as block from ${TRANSACTIONS_TABLE} t where t.contract = :contract`,
        { contract }
      )
      .then((result: { block: number | null }[]) => result[0]?.block ?? 0);
  }

  async recordMintPricingAlerts(
    batch: MintPricingAlertBatch,
    ctx: RequestContext
  ): Promise<void> {
    if (!ctx.connection)
      throw new Error('Mint pricing alert updates require a transaction');
    const scope = alertScope(batch);
    const options = { wrappedConnection: ctx.connection };
    // A scan can retire a pending item before a delayed retry. Keep delivery
    // receipts, and limit how many transaction hashes any statement binds.
    for (const resolvedHashes of collections.chunkArray(
      [...batch.resolvedHashes],
      ALERT_WRITE_BATCH_SIZE
    )) {
      await this.db.execute(
        `DELETE FROM ${ALERTS_TABLE}
         WHERE chain_id = :chainId AND contract = :contract AND tx_hash IN (:resolvedHashes) AND drop_id IS NULL`,
        { ...scope, resolvedHashes },
        options
      );
    }
    const mints = [...batch.mints].sort((a, b) =>
      a.tx_hash.localeCompare(b.tx_hash)
    );
    for (const chunk of collections.chunkArray(mints, ALERT_WRITE_BATCH_SIZE)) {
      const parameters: Record<string, string | number> = { ...scope };
      const values = chunk.map((mint, index) => {
        parameters[`hash${index}`] = mint.tx_hash.toLowerCase();
        parameters[`block${index}`] = mint.block;
        parameters[`rows${index}`] = mint.row_count;
        parameters[`categories${index}`] = mint.trace_categories;
        return `(:chainId, :contract, :hash${index}, :block${index}, :rows${index}, :categories${index})`;
      });
      // Reorgs and rescans can change a pending mint's block or row details.
      // Keep the original retry deadline and the metadata of delivered alerts.
      await this.db.execute(
        `INSERT INTO ${ALERTS_TABLE} (chain_id, contract, tx_hash, block, row_count, trace_categories)
         VALUES ${values.join(', ')} AS incoming
         ON DUPLICATE KEY UPDATE
           block = IF(${ALERTS_TABLE}.drop_id IS NULL, incoming.block, ${ALERTS_TABLE}.block),
           row_count = IF(${ALERTS_TABLE}.drop_id IS NULL, incoming.row_count, ${ALERTS_TABLE}.row_count),
           trace_categories = IF(${ALERTS_TABLE}.drop_id IS NULL, incoming.trace_categories, ${ALERTS_TABLE}.trace_categories)`,
        parameters,
        options
      );
    }
  }

  async pendingMintPricingAlertBlocks(
    scope: MintPricingAlertScope,
    now: number
  ): Promise<number[]> {
    const rows = await this.db.execute<{ block: number }>(
      `SELECT block FROM ${ALERTS_TABLE} WHERE ${DUE_ALERTS}
       GROUP BY block ORDER BY MIN(next_attempt_at), block LIMIT 10`,
      { ...alertScope(scope), now },
      { forcePool: DbPoolName.WRITE }
    );
    return rows.map(({ block }) => block);
  }

  async claimUnverifiedMintPricingAlerts(
    scope: MintPricingAlertScope,
    block: number,
    now: number,
    dropId: string,
    ctx: RequestContext
  ): Promise<UnverifiedMintPricing[]> {
    if (!ctx.connection)
      throw new Error(
        'Mint pricing alert claims require a database transaction'
      );
    const timerName = `${this.constructor.name}->claimUnverifiedMintPricingAlerts`;
    ctx.timer?.start(timerName);
    try {
      const options = { wrappedConnection: ctx.connection };
      // The update locks pending rows until the wave post commits. Rollback
      // leaves them pending for a later invocation.
      await this.db.execute(
        `UPDATE ${ALERTS_TABLE} SET drop_id = :dropId WHERE ${DUE_ALERTS} AND block = :block`,
        { ...alertScope(scope), block, now, dropId },
        options
      );
      return await this.db.execute<UnverifiedMintPricing>(
        `SELECT block, tx_hash, row_count, trace_categories FROM ${ALERTS_TABLE} WHERE drop_id = :dropId ORDER BY tx_hash`,
        { dropId },
        options
      );
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async deferMintPricingAlertBlock(
    scope: MintPricingAlertScope,
    block: number,
    now: number,
    retryAt: number
  ): Promise<void> {
    await this.db.execute(
      `UPDATE ${ALERTS_TABLE} SET next_attempt_at = :retryAt WHERE ${DUE_ALERTS} AND block = :block`,
      { ...alertScope(scope), block, now, retryAt },
      { forcePool: DbPoolName.WRITE }
    );
  }

  async batchUpsertTransactions(
    transactions: Transaction[],
    mintPricingAlerts?: MintPricingAlertBatch
  ): Promise<void> {
    await this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        for (const transaction of transactions) {
          await refreshTransactionUsdAtWrite(transaction, (query, parameters) =>
            this.db.execute(
              query.replace('?', ':timestamp'),
              { timestamp: parameters[0] },
              { wrappedConnection: connection }
            )
          );
          await this.db.execute(
            `
                insert into ${TRANSACTIONS_TABLE} (
                  created_at, 
                  transaction, 
                  block, 
                  transaction_date, 
                  from_address, 
                  to_address, 
                  contract, 
                  token_id, 
                  token_count, 
                  value, 
                  royalties, 
                  gas_gwei, 
                  gas_price, 
                  gas_price_gwei, 
                  gas, 
                  primary_proceeds,
                  eth_price_usd,
                  value_usd,
                  gas_usd
                ) values (
                  :created_at,
                  :transaction,
                  :block,
                  :transaction_date,
                  :from_address,
                  :to_address,
                  :contract,
                  :token_id,
                  :token_count,
                  :value,
                  :royalties,
                  :gas_gwei,
                  :gas_price,
                  :gas_price_gwei,
                  :gas,
                  :primary_proceeds,
                  :eth_price_usd,
                  :value_usd,
                  :gas_usd
                ) on duplicate key update
                    created_at = :created_at,
                    block = :block,
                    transaction_date = :transaction_date,
                    token_count = :token_count,
                    value = :value,
                    royalties = :royalties,
                    gas_gwei = :gas_gwei,
                    gas_price = :gas_price,
                    gas_price_gwei = :gas_price_gwei,
                    gas = :gas,
                    primary_proceeds = :primary_proceeds,
                    eth_price_usd = :eth_price_usd,
                    value_usd = :value_usd,
                    gas_usd = :gas_usd
      `,
            transaction,
            { wrappedConnection: connection }
          );
        }
        if (mintPricingAlerts) {
          await this.recordMintPricingAlerts(mintPricingAlerts, {
            connection
          });
        }
        await transferReconciliationDb.enqueue(
          transferWallets(transactions),
          ['owners', 'activity'],
          { connection }
        );
      },
      { isolationLevel: 'REPEATABLE READ' }
    );
  }
}

export const transactionsDb = new TransactionsDiscoveryDb(dbSupplier);
