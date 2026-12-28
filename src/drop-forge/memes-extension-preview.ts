import { fetchAllNftFinalSubscriptionsForContractAndToken } from '@/api/subscriptions/api.subscriptions.db';
import { MEMES_CONTRACT } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { dropForgeRepository } from './drop-forge.repository';
import {
  Deployment,
  extensionSchedule,
  prepareRelease,
  ReleaseConfig
} from './memes-extension-plan';
import { address, check } from './memes-extension-subscriptions';

// Read-only. No launch rows, signing, notifications, payment worker or scheduled entry point.
export async function previewExtension(
  config: ReleaseConfig,
  deployment: Deployment,
  now: number,
  initializeAt: number
) {
  check(
    deployment.chainId === 1 &&
      address(deployment.core) === MEMES_CONTRACT &&
      address(deployment.network) === address(config.network) &&
      address(deployment.extension) === address(config.extension) &&
      address(deployment.verifier) === address(config.verifier),
    'Deployment does not match reviewed configuration'
  );
  return sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
    const ctx = { connection };
    const contract = MEMES_CONTRACT.toLowerCase();
    const source = await dropForgeRepository.source(
      contract,
      config.token,
      ctx
    );
    const final = await fetchAllNftFinalSubscriptionsForContractAndToken(
      contract,
      config.token,
      undefined,
      ctx
    );
    const plan = prepareRelease(
      config,
      extensionSchedule(config.token, source, initializeAt),
      source,
      final,
      now
    );
    // Check Finalize with the stored Manifold roots only. The new contract uses different proofs.
    await dropForgeRepository.assertPrepared(
      { contract, claim_id: config.token, phases: plan.prepared },
      source.rows,
      ctx
    );
    return plan;
  });
}
