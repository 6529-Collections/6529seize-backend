import { AssetTransfersCategory } from '@/alchemy-sdk';
import { getAlchemyInstance } from '@/alchemy';
import {
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  TRANSACTIONS_TABLE
} from '@/constants';
import { Logger } from '@/logging';
import { ConnectionWrapper, SqlExecutor } from '@/sql-executor';

const logger = Logger.get('DISTRIBUTION_MINT_BOUND');

/** The contracts whose cards are distributed: their mints are counted. */
export const DISTRIBUTION_MINT_CONTRACTS: readonly string[] = [
  MEMES_CONTRACT,
  MEMELAB_CONTRACT
].map((contract) => contract.toLowerCase());

/**
 * Whether the chain has no transfer of `contract` in [fromBlock, toBlock]:
 * then its transactions loop has nothing left to commit there, and the
 * contract is quiet, not behind.
 */
export type QuietCheck = (
  contract: string,
  fromBlock: number,
  toBlock: number
) => Promise<boolean>;

/** Asks Alchemy, the provider the transactions loops index from. */
export const alchemyQuietCheck: QuietCheck = async (
  contract,
  fromBlock,
  toBlock
) => {
  const { transfers } = await getAlchemyInstance().core.getAssetTransfers({
    category: [AssetTransfersCategory.ERC1155, AssetTransfersCategory.ERC721],
    contractAddresses: [contract],
    fromBlock: `0x${fromBlock.toString(16)}`,
    toBlock: `0x${toBlock.toString(16)}`,
    withMetadata: false,
    maxCount: 1
  });
  return transfers.length === 0;
};

/** Swappable in tests; the rebuild run's shim answers the same call. */
export const quietCheck: { isQuiet: QuietCheck } = {
  isQuiet: alchemyQuietCheck
};

/**
 * The block the distribution loop counts mints up to, and records as its
 * cursor, from the newest block of each counted contract with a transfer.
 * A contract behind the newest holds the bound at its own newest block
 * unless the chain shows it has no transfer after that, up to the newest:
 * a stalled or lagging loop holds the bound, a quiet contract does not.
 * When the chain cannot be asked, it holds. Each transactions loop commits
 * whole blocks in block order, so no counted contract commits a mint at or
 * below this block later. Other contracts (gradients, NextGen) have no
 * distributions and no say.
 */
export async function distributionMintBound(
  newestByContract: ReadonlyMap<string, number>,
  isQuiet: QuietCheck = (c, f, t) => quietCheck.isQuiet(c, f, t)
): Promise<number | null> {
  if (!newestByContract.size) return null;
  const newest = Math.max(...Array.from(newestByContract.values()));
  let bound = newest;
  for (const [contract, block] of Array.from(newestByContract.entries())) {
    if (block >= newest) continue;
    let quiet = false;
    try {
      quiet = await isQuiet(contract, block + 1, newest);
    } catch {
      logger.warn(
        `[QUIET CHECK FAILED] [CONTRACT ${contract}] [HOLDING AT ${block}]`
      );
    }
    if (!quiet) bound = Math.min(bound, block);
  }
  return bound;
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
  const rows = await db.execute<{
    contract: string;
    max_block: number | string | null;
  }>(
    `select contract, max(block) as max_block from ${TRANSACTIONS_TABLE}
     where contract in (:contracts)
     group by contract`,
    { contracts: DISTRIBUTION_MINT_CONTRACTS },
    options
  );
  const newestByContract = new Map<string, number>();
  for (const row of rows) {
    const max = Number(row.max_block);
    if (Number.isSafeInteger(max) && max > 0) {
      newestByContract.set(row.contract.toLowerCase(), max);
    }
  }
  const block = await distributionMintBound(newestByContract);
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
