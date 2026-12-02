import { dbSupplier, LazyDbAccessCompatibleService } from '../sql-executor';
import {
  TRANSACTIONS_TABLE,
  UNVERIFIED_MINT_PRICING_ALERTS_TABLE
} from '@/constants';
import { RequestContext } from '@/request.context';
import { refreshTransactionUsdAtWrite } from '@/eth-prices/transaction-usd';
import { Transaction } from '../entities/ITransaction';
import {
  transferReconciliationDb,
  transferWallets
} from './transfer-reconciliation.db';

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

  async claimUnverifiedMintPricingAlerts(
    chainId: number,
    contract: string,
    hashes: readonly string[],
    dropId: string,
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!hashes.length) return new Set();
    if (!ctx.connection) {
      throw new Error(
        'Mint pricing alert claims require a database transaction'
      );
    }
    const timerName = `${this.constructor.name}->claimUnverifiedMintPricingAlerts`;
    ctx.timer?.start(timerName);
    try {
      const parameters: Record<string, string | number> = {
        chainId,
        contract: contract.toLowerCase(),
        dropId
      };
      const values = [...hashes]
        .sort((a, b) => a.localeCompare(b))
        .map((hash, i) => {
          parameters[`hash${i}`] = hash.toLowerCase();
          return `(:chainId, :contract, :hash${i}, :dropId)`;
        });
      const options = { wrappedConnection: ctx.connection };
      // The primary key also serializes live and finalized scans racing to
      // report the same hash. Only rows owned by this drop may be published.
      await this.db.execute(
        `INSERT INTO ${UNVERIFIED_MINT_PRICING_ALERTS_TABLE}
          (chain_id, contract, tx_hash, drop_id) VALUES ${values.join(', ')}
          ON DUPLICATE KEY UPDATE drop_id = drop_id`,
        parameters,
        options
      );
      const claimed = await this.db.execute<{ tx_hash: string }>(
        `SELECT tx_hash FROM ${UNVERIFIED_MINT_PRICING_ALERTS_TABLE} WHERE drop_id = :dropId`,
        { dropId },
        options
      );
      return new Set(claimed.map(({ tx_hash }) => tx_hash));
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async batchUpsertTransactions(transactions: Transaction[]): Promise<void> {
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
