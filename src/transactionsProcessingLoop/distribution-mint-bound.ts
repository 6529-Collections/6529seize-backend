import { MEMES_CONTRACT, TRANSACTIONS_TABLE } from '@/constants';
import { ConnectionWrapper, SqlExecutor } from '@/sql-executor';

/** The contract whose newest transfer bounds the distribution mint count. */
export const DISTRIBUTION_BOUND_CONTRACT = MEMES_CONTRACT.toLowerCase();

/**
 * The block the distribution loop counts mints up to, and records as its
 * cursor: the newest block of the memes contract, as the subscription
 * redemptions use (#2532). From the transactions table alone, so the mint
 * log's rebuilder, which counts up to the same bound, replays it.
 *
 * Against the highest block of every contract (the cursor before), it never
 * passes a block that one would not: the memes loop commits whole blocks in
 * block order, so no memes mint is committed at or below it later, and
 * gradients and NextGen no longer move it. A Meme Lab mint above it waits
 * for the memes loop to pass it. One the Meme Lab loop commits later at or
 * below it is still not counted, as before; a cursor per contract needs a
 * contract column in the cursor table (a schema change, left for later).
 */
export async function fetchDistributionMintBound(
  db: SqlExecutor,
  connection?: ConnectionWrapper<any>
): Promise<{ block: number; timestamp: number } | null> {
  const [row] = await db.execute<{
    block: number | string;
    transaction_date: Date | string;
  }>(
    `select block, transaction_date from ${TRANSACTIONS_TABLE}
     where contract = :contract
     order by block desc
     limit 1`,
    { contract: DISTRIBUTION_BOUND_CONTRACT },
    connection ? { wrappedConnection: connection } : undefined
  );
  if (!row) return null;
  return {
    block: Number(row.block),
    timestamp: new Date(row.transaction_date).getTime()
  };
}
