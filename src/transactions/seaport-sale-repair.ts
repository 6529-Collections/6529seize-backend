import { MEMES_CONTRACT, TRANSACTIONS_TABLE } from '@/constants';
import { DbPoolName } from '@/db-query.options';
import type { Transaction } from '@/entities/ITransaction';
import type { RequestContext } from '@/request.context';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import {
  SEAPORT_SALE_REPAIR_TARGETS,
  type SeaportSaleRepairTarget
} from '@/transactions/seaport-sale-repair-targets';
import { transferReconciliationDb } from '@/transactions/transfer-reconciliation.db';

const REPAIR_JOB = 'SEAPORT_MEMES_SALE_PRICE_REPAIR';
const CONTRACT = MEMES_CONTRACT.toLowerCase();
// One tenth of the smallest value the indexer records in ETH. Use the same
// absolute threshold in USD to allow negligible variation in the conversion.
const STORED_AMOUNT_TOLERANCE = 1e-9;

interface RepairRequest {
  readonly mode: 'DRY_RUN' | 'APPLY';
  readonly target: SeaportSaleRepairTarget;
}

type StoredSale = Pick<
  Transaction,
  | 'block'
  | 'from_address'
  | 'to_address'
  | 'token_id'
  | 'token_count'
  | 'value'
  | 'value_usd'
  | 'eth_price_usd'
>;

interface SaleCorrection {
  readonly tokenId: number;
  readonly seller: string;
  readonly oldPriceEth: number;
  readonly priceEth: number;
  readonly oldPriceUsd: number;
  readonly priceUsd: number;
}

interface RepairResult {
  readonly mode: RepairRequest['mode'];
  readonly transactionHash: string;
  readonly changes: SaleCorrection[];
}

export function isSeaportSalePriceRepairEvent(
  event: unknown
): event is Record<string, unknown> {
  return (
    !!event &&
    typeof event === 'object' &&
    'job' in event &&
    event.job === REPAIR_JOB
  );
}

export function parseSeaportSalePriceRepairRequest(
  event: Record<string, unknown>
): RepairRequest {
  const { mode, transaction_hash: hash } = event;
  if (mode !== 'DRY_RUN' && mode !== 'APPLY') {
    throw new Error('Seaport sale price repair mode must be DRY_RUN or APPLY');
  }
  const target =
    typeof hash === 'string'
      ? SEAPORT_SALE_REPAIR_TARGETS.find(
          (entry) => entry.hash === hash.toLowerCase()
        )
      : undefined;
  if (!target) {
    throw new Error(
      'Seaport sale price repair requires a known transaction_hash'
    );
  }
  return { mode, target };
}

class SeaportSaleRepairDb extends LazyDbAccessCompatibleService {
  async readSales(hash: string, ctx: RequestContext): Promise<StoredSale[]> {
    const timerName = 'SeaportSaleRepairDb->readSales';
    ctx.timer?.start(timerName);
    try {
      return await this.db.execute<StoredSale>(
        `SELECT block, from_address, to_address, token_id, token_count,
                value, value_usd, eth_price_usd
         FROM ${TRANSACTIONS_TABLE}
         WHERE transaction = :hash AND contract = :contract
         ORDER BY token_id, from_address, to_address
         ${ctx.connection ? 'FOR UPDATE' : ''}`,
        { hash, contract: CONTRACT },
        { forcePool: DbPoolName.WRITE, wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async updateSalePrices(
    target: SeaportSaleRepairTarget,
    sales: SaleCorrection[],
    ctx: RequestContext
  ): Promise<void> {
    const timerName = 'SeaportSaleRepairDb->updateSalePrices';
    ctx.timer?.start(timerName);
    try {
      for (const { tokenId, seller, priceEth, priceUsd } of sales) {
        await this.db.execute(
          // NOSONAR -- Updates share the locked transaction connection.
          `UPDATE ${TRANSACTIONS_TABLE}
           SET value = :priceEth, value_usd = :priceUsd
           WHERE transaction = :hash AND contract = :contract
             AND token_id = :tokenId AND from_address = :seller
             AND to_address = :buyer`,
          {
            hash: target.hash,
            contract: CONTRACT,
            tokenId,
            seller,
            buyer: target.buyer,
            priceEth,
            priceUsd
          },
          { wrappedConnection: ctx.connection }
        );
      }
    } finally {
      ctx.timer?.stop(timerName);
    }
  }
}

const repairDb = new SeaportSaleRepairDb(dbSupplier);

function matchesStoredAmount(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= STORED_AMOUNT_TOLERANCE;
}

function planCorrections(
  target: SeaportSaleRepairTarget,
  rows: StoredSale[]
): SaleCorrection[] {
  if (rows.length !== target.listings.length) {
    throw new Error(
      `Expected ${target.listings.length} Memes sales for ${target.hash}, found ${rows.length}`
    );
  }
  const byToken = new Map(rows.map((row) => [Number(row.token_id), row]));
  if (byToken.size !== rows.length) {
    throw new Error(`Duplicate Memes sale token for ${target.hash}`);
  }
  return target.listings.flatMap(([tokenId, seller, priceEth]) => {
    const row = byToken.get(tokenId);
    if (
      !row ||
      row.block !== target.block ||
      row.from_address.toLowerCase() !== seller ||
      row.to_address.toLowerCase() !== target.buyer ||
      row.token_count !== 1
    ) {
      throw new Error(
        `Unexpected Memes sale for ${target.hash} token ${tokenId}`
      );
    }
    const matchesCorrectedPrice = matchesStoredAmount(row.value, priceEth);
    if (
      !matchesCorrectedPrice &&
      !matchesStoredAmount(row.value, target.incorrectPriceEth)
    ) {
      throw new Error(
        `Unexpected stored ETH price for ${target.hash} token ${tokenId}`
      );
    }
    if (!Number.isFinite(row.eth_price_usd) || row.eth_price_usd < 0) {
      throw new Error(
        `Invalid ETH/USD rate for ${target.hash} token ${tokenId}`
      );
    }
    const priceUsd = priceEth * row.eth_price_usd;
    return matchesCorrectedPrice && matchesStoredAmount(row.value_usd, priceUsd)
      ? []
      : [
          {
            tokenId,
            seller,
            oldPriceEth: row.value,
            priceEth,
            oldPriceUsd: row.value_usd,
            priceUsd
          }
        ];
  });
}

export async function repairSeaportSalePrices({
  target,
  mode
}: RepairRequest): Promise<RepairResult> {
  const plan = async (ctx: RequestContext) =>
    planCorrections(target, await repairDb.readSales(target.hash, ctx));

  if (mode === 'DRY_RUN') {
    return { mode, transactionHash: target.hash, changes: await plan({}) };
  }

  return repairDb.executeNativeQueriesInTransaction(async (connection) => {
    const ctx = { connection };
    // Rebuild the plan from locked rows so concurrent repairs see committed prices.
    const changes = await plan(ctx);
    if (changes.length > 0) {
      await repairDb.updateSalePrices(target, changes, ctx);
      await transferReconciliationDb.enqueue(
        [target.buyer, ...target.listings.map(([, seller]) => seller)],
        ['activity'],
        ctx
      );
    }
    return { mode, transactionHash: target.hash, changes };
  });
}
