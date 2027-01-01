import { usesSubscriptionQueues } from '@/drop-forge/drop-forge.subscription-queue';
import {
  DISTRIBUTION_TABLE,
  DROP_FORGE_READINESS_TABLE,
  MEMES_CONTRACT,
  MEMES_EXTENDED_DATA_TABLE,
  MINTING_MERKLE_ROOTS_TABLE,
  NFTS_TABLE
} from '@/constants';
import { subscriptionTables } from '@/subscriptions-identity/identity/subscription-tables';
import { DbPoolName } from '@/db-query.options';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';

interface ReadinessAllocation {
  phase: string;
  wallet: string;
  total: number;
}

const primary = { forcePool: DbPoolName.WRITE };

export async function hasPublishedMemePage(
  claimId: number,
  ctx?: RequestContext
): Promise<boolean> {
  // The public card page needs both the indexed NFT and its Memes metadata.
  const card = await sqlExecutor.oneOrNull<{ id: number }>(
    `SELECT nft.id
     FROM ${NFTS_TABLE} nft
     INNER JOIN ${MEMES_EXTENDED_DATA_TABLE} metadata ON metadata.id = nft.id
     WHERE nft.contract = :contract AND nft.id = :claimId
     LIMIT 1`,
    { contract: MEMES_CONTRACT, claimId },
    ctx?.connection ? { wrappedConnection: ctx.connection } : primary
  );
  return card !== null;
}

export function readinessMerkleRoots(contract: string, claim: number) {
  return sqlExecutor.execute<{ phase: string; merkle_root: string }>(
    `SELECT phase, merkle_root FROM ${MINTING_MERKLE_ROOTS_TABLE}
     WHERE contract = :contract AND card_id = :claim`,
    { contract: contract.toLowerCase(), claim },
    primary
  );
}

export async function readinessAllocations(contract: string, claim: number) {
  const params = { contract: contract.toLowerCase(), claim };
  // The final rows the subscriptions switch names: after it, the identity
  // rows, which hold every subscriber; the legacy copy lacks the keys too
  // long for its columns.
  const final = (await subscriptionTables()).final;
  return Promise.all([
    sqlExecutor.execute<ReadinessAllocation>(
      `SELECT phase, LOWER(wallet) AS wallet, SUM(count_airdrop) AS total
       FROM ${DISTRIBUTION_TABLE}
       WHERE contract = :contract AND card_id = :claim AND count_airdrop > 0
       GROUP BY phase, LOWER(wallet)`,
      params,
      primary
    ),
    usesSubscriptionQueues(contract, claim)
      ? Promise.resolve([] as ReadinessAllocation[])
      : sqlExecutor.execute<ReadinessAllocation>(
          `SELECT 'Public' AS phase, LOWER(airdrop_address) AS wallet, COUNT(*) AS total
       FROM ${final}
       WHERE contract = :contract AND token_id = :claim
         AND (phase IS NULL OR phase = 'Public')
       GROUP BY LOWER(airdrop_address)`,
          params,
          primary
        )
  ]);
}

export async function recordReadinessCheck(
  id: string,
  post: (ctx: RequestContext) => Promise<{
    drop_id: string;
    pending_push_notification_ids: number[];
  }>
): Promise<number[]> {
  return sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
    const options = { wrappedConnection: connection };
    await sqlExecutor.execute(
      `INSERT INTO ${DROP_FORGE_READINESS_TABLE} (id) VALUES (:id)
       ON DUPLICATE KEY UPDATE id = :id`,
      { id },
      options
    );
    const row = await sqlExecutor.oneOrNull<{ checked_at: number }>(
      `SELECT checked_at FROM ${DROP_FORGE_READINESS_TABLE} WHERE id = :id FOR UPDATE`,
      { id },
      options
    );
    if (Number(row?.checked_at) > 0) return [];
    const report = await post({ connection });
    await sqlExecutor.execute(
      `UPDATE ${DROP_FORGE_READINESS_TABLE}
       SET checked_at = :checkedAt, drop_id = :dropId WHERE id = :id`,
      { id, checkedAt: Date.now(), dropId: report.drop_id },
      options
    );
    return report.pending_push_notification_ids;
  });
}
