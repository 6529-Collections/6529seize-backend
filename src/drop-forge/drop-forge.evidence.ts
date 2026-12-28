import { DROP_FORGE_EVIDENCE_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { DbPoolName } from '@/db-query.options';
import { RequestContext } from '@/request.context';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { DropForgeConfig } from '@/drop-forge/drop-forge.config';

type ClaimEvidence = { hash: string; action?: string; museum_transfer?: true };

export function isMuseumEvidence(proof: ClaimEvidence): boolean {
  return (
    proof.action === 'NETWORK_MUSEUM_AIRDROP' || proof.museum_transfer === true
  );
}

export async function evidenceForClaim(
  config: Pick<DropForgeConfig, 'creator' | 'chainId'>,
  claim: number,
  ctx: RequestContext
): Promise<ClaimEvidence[]> {
  const timer = 'DropForgeEvidence->hashes';
  ctx.timer?.start(timer);
  try {
    const rows = await sqlExecutor.execute<{
      hash: string;
      action: string | null;
      museum_transfer: number;
    }>(
      `SELECT hash, action, museum_transfer FROM ${DROP_FORGE_EVIDENCE_TABLE} WHERE contract = :contract AND claim_id = :claim AND chain_id = :chain`,
      { contract: config.creator.toLowerCase(), claim, chain: config.chainId },
      { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
    );
    return rows.map((row) => ({
      hash: row.hash,
      ...(row.action ? { action: row.action } : {}),
      ...(row.museum_transfer ? { museum_transfer: true as const } : {})
    }));
  } finally {
    ctx.timer?.stop(timer);
  }
}
export async function storeEvidence(
  config: Pick<DropForgeConfig, 'creator' | 'chainId'>,
  claim: number,
  hash: string,
  action: string | undefined,
  ctx: RequestContext,
  replaceAction?: string,
  museumTransfer = false
): Promise<void> {
  const timer = 'DropForgeEvidence->store';
  ctx.timer?.start(timer);
  try {
    await sqlExecutor.execute(
      `INSERT IGNORE INTO ${DROP_FORGE_EVIDENCE_TABLE}
        (id, contract, claim_id, chain_id, hash, action, museum_transfer)
        VALUES (:id, :contract, :claim, :chain, :hash, :action, :museumTransfer)
        ON DUPLICATE KEY UPDATE
          action = IF(contract = VALUES(contract) AND claim_id = VALUES(claim_id),
            IF(action = :replaceAction, VALUES(action), COALESCE(action, VALUES(action))), action),
          museum_transfer = IF(contract = VALUES(contract) AND claim_id = VALUES(claim_id),
            museum_transfer OR VALUES(museum_transfer), museum_transfer)`,
      {
        id: `${config.chainId}:${hash.toLowerCase()}`,
        contract: config.creator.toLowerCase(),
        claim,
        chain: config.chainId,
        hash,
        action: action ?? null,
        replaceAction: replaceAction ?? null,
        museumTransfer: museumTransfer ? 1 : 0
      },
      { wrappedConnection: ctx.connection }
    );
    const existing = await sqlExecutor.oneOrNull<{
      contract: string;
      claim_id: number;
      action: string | null;
    }>(
      `SELECT contract, claim_id, action FROM ${DROP_FORGE_EVIDENCE_TABLE} WHERE id = :id`,
      { id: `${config.chainId}:${hash.toLowerCase()}` },
      { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
    );
    if (
      existing?.contract.toLowerCase() !== config.creator.toLowerCase() ||
      Number(existing.claim_id) !== claim ||
      (!museumTransfer &&
        existing.action &&
        action &&
        existing.action !== action)
    )
      throw new LaunchSafetyError(
        'Transaction evidence is already assigned to another claim or action'
      );
  } finally {
    ctx.timer?.stop(timer);
  }
}
