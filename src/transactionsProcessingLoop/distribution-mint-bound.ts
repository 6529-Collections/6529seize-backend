import {
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  TRANSACTIONS_TABLE
} from '@/constants';
import { ConnectionWrapper, SqlExecutor } from '@/sql-executor';

/** The contracts whose cards are distributed: their mints are counted. */
export const DISTRIBUTION_MINT_CONTRACTS: readonly string[] = [
  MEMES_CONTRACT,
  MEMELAB_CONTRACT
].map((contract) => contract.toLowerCase());

/**
 * How many blocks (about 30 minutes) a counted contract's newest transfer
 * may trail the newest of them all and still hold the bound back. A
 * contract further behind is taken as quiet, not as a loop that has not yet
 * caught up: Meme Lab can go days without a transfer, and holding the bound
 * at its last one would stop the memes counts for as long.
 */
export const QUIET_CONTRACT_BLOCKS = 150;

/**
 * The block the distribution loop counts mints up to, and records as its
 * cursor, from the newest block of each counted contract that has any
 * transfer: the slowest of them, but never more than QUIET_CONTRACT_BLOCKS
 * behind the newest. Each transactions loop commits whole blocks in block
 * order, so no counted contract commits a mint at or below this block later,
 * unless its loop is more than QUIET_CONTRACT_BLOCKS behind the others.
 * Other contracts (gradients, NextGen) have no distributions and no say.
 */
export function distributionMintBound(
  newestBlocks: readonly number[]
): number | null {
  if (!newestBlocks.length) return null;
  const newest = Math.max(...newestBlocks);
  const slowest = Math.min(...newestBlocks);
  return Math.max(slowest, newest - QUIET_CONTRACT_BLOCKS);
}

/**
 * The bound from the transactions table, with the date of the newest
 * transfer at or below it for the cursor row; null without any transfer of
 * a counted contract. The distribution loop and the mint log's rebuilder
 * both count up to it, so a rebuild records the cursor the loop would.
 */
export async function fetchDistributionMintBound(
  db: SqlExecutor,
  connection?: ConnectionWrapper<any>
): Promise<{ block: number; timestamp: number } | null> {
  const options = connection ? { wrappedConnection: connection } : undefined;
  const rows = await db.execute<{ max_block: number | string | null }>(
    `select max(block) as max_block from ${TRANSACTIONS_TABLE}
     where contract in (:contracts)
     group by contract`,
    { contracts: DISTRIBUTION_MINT_CONTRACTS },
    options
  );
  const block = distributionMintBound(
    rows
      .map((row) => Number(row.max_block))
      .filter((max) => Number.isSafeInteger(max) && max > 0)
  );
  if (block === null) return null;
  const [at] = await db.execute<{ transaction_date: Date | string }>(
    `select transaction_date from ${TRANSACTIONS_TABLE}
     where block <= :block
     order by block desc
     limit 1`,
    { block },
    options
  );
  return {
    block,
    timestamp: at ? new Date(at.transaction_date).getTime() : 0
  };
}
