import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM as museumPhase } from '@/airdrop-phases';
import {
  deleteAirdropDistributions,
  fetchDistributionPhaseAirdrops
} from '@/api/distributions/api.distributions.db';
import { upsertAutomaticAirdropsForPhase } from '@/api/distributions/api.distributions.service';
import { MEMES_CONTRACT, MINTING_CLAIMS_TABLE } from '@/constants';
import { afterCommitAwaited } from '@/db/after-commit';
import {
  NETWORK_MUSEUM_ENS,
  NetworkMuseumPreparationError,
  resolveNetworkMuseumAllocation,
  singleNetworkMuseumAirdrop,
  usesNetworkMuseumPolicy
} from '@/minting-claims/memes-airdrop-policy';
import { mintCard } from '@/mint-log/mint-log-http';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { evictRedisCacheForPathWithTimeout } from '@/redis';
import type { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { airdropAttempts } from './drop-forge.airdrops.repository';
import { evidenceForClaim, isMuseumEvidence } from './drop-forge.evidence';
import { dropForgeRepository, launchId } from './drop-forge.repository';

function requiresMuseumAllocation(contract: string, claim: number): boolean {
  if (contract.toLowerCase() !== MEMES_CONTRACT.toLowerCase()) return false;
  try {
    return usesNetworkMuseumPolicy(claim);
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

// Both EMMA paths call this while holding the same claim preparation lock.
export async function ensureNetworkMuseumAllocation(
  contract: string,
  claim: number,
  ctx: RequestContext,
  recorder = mintLogRecorder
): Promise<void> {
  if (!requiresMuseumAllocation(contract, claim)) return;
  const { connection } = ctx;
  if (!connection) throw new Error('Museum preparation requires a transaction');
  const rows = await fetchDistributionPhaseAirdrops(
    contract,
    claim,
    museumPhase,
    connection
  );
  if (singleNetworkMuseumAirdrop(rows)) return;
  if (rows.length)
    throw new NetworkMuseumPreparationError(
      409,
      'Expected one Network Museum wallet with one copy. Check the distribution.'
    );
  const existing = await sqlExecutor.oneOrNull(
    `SELECT claim_id FROM ${MINTING_CLAIMS_TABLE} WHERE contract = :contract AND claim_id = :claim`,
    { contract: contract.toLowerCase(), claim },
    { wrappedConnection: connection }
  );
  if (!existing)
    throw new NetworkMuseumPreparationError(400, 'Minting claim not found.');

  const allocation = await resolveNetworkMuseumAllocation();
  await recorder.writeWithin(
    {
      kind: 'dist.airdrops',
      card: mintCard(contract, claim),
      actor: { type: 'service', wallet: null, authority: 'emma-preparation' },
      intent: {
        route: 'EMMA Network Museum preparation',
        params: { contract, claim_id: String(claim) },
        body: { ens: NETWORK_MUSEUM_ENS, wallet: allocation.address }
      }
    },
    connection,
    () =>
      upsertAutomaticAirdropsForPhase(
        contract,
        claim,
        museumPhase,
        [allocation],
        connection
      )
  );
  const normalized = contract.toLowerCase();
  await afterCommitAwaited(connection, async () => {
    await Promise.allSettled([
      evictRedisCacheForPathWithTimeout({
        path: `/api/minting-claims/${normalized}/${claim}/`
      }),
      evictRedisCacheForPathWithTimeout({
        path: `/api/distributions/${normalized}/${claim}/overview`
      })
    ]);
  });
}

export async function clearNetworkMuseumAllocation(
  contract: string,
  claim: number,
  ctx: RequestContext
): Promise<void> {
  if (!requiresMuseumAllocation(contract, claim)) return;
  // The claim also locks Museum reservations when no Launch plan exists.
  if (!(await dropForgeRepository.lockClaim(contract, claim, ctx))) return;
  for (const chainId of [1, 11155111]) {
    const attempts = await airdropAttempts.list(
      launchId(chainId, contract, claim),
      ctx
    );
    const evidence = await evidenceForClaim(
      { creator: contract, chainId },
      claim,
      ctx
    );
    if (
      attempts.some((attempt) =>
        attempt.batches.some(
          (batch) => batch.action === 'NETWORK_MUSEUM_AIRDROP'
        )
      ) ||
      evidence.some(isMuseumEvidence)
    )
      throw new NetworkMuseumPreparationError(
        409,
        'The Network Museum allocation cannot be reset once a Museum transaction is reserved or recorded.'
      );
  }
  await deleteAirdropDistributions(
    contract,
    claim,
    ctx.connection,
    museumPhase
  );
}
