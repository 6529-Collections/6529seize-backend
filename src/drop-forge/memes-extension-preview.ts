import { fetchAllNftFinalSubscriptionsForContractAndToken } from '@/api/subscriptions/api.subscriptions.db';
import { MEMES_CONTRACT } from '@/constants';
import type { RequestContext } from '@/request.context';
import type { LaunchPlanInput } from './drop-forge.plan';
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
  initializeAt: number,
  schedule?: LaunchPlanInput
) {
  return sqlExecutor.executeNativeQueriesInTransaction(
    async (connection) =>
      (
        await readExtensionSnapshot(
          config,
          deployment,
          now,
          initializeAt,
          { connection },
          schedule
        )
      ).plan
  );
}

export async function readExtensionSnapshot(
  config: ReleaseConfig,
  deployment: Deployment,
  now: number,
  initializeAt: number,
  ctx: RequestContext,
  schedule?: LaunchPlanInput
) {
  check(
    deployment.chainId === 1 &&
      address(deployment.core) === MEMES_CONTRACT &&
      address(deployment.network) === address(config.network) &&
      address(deployment.extension) === address(config.extension) &&
      address(deployment.verifier) === address(config.verifier),
    'Deployment does not match reviewed configuration'
  );

  const contract = MEMES_CONTRACT.toLowerCase();
  const source = await dropForgeRepository.source(contract, config.token, ctx);
  const final = await fetchAllNftFinalSubscriptionsForContractAndToken(
    contract,
    config.token,
    undefined,
    ctx
  );
  const input =
    schedule ?? extensionSchedule(config.token, source, initializeAt);
  check(input.initialize_at === initializeAt, 'Initialization time changed');
  const plan = prepareRelease(config, input, source, final, now);
  // Check Finalize with the stored Manifold roots only. The new contract uses different proofs.
  await dropForgeRepository.assertPrepared(
    { contract, claim_id: config.token, phases: plan.prepared },
    source.rows,
    ctx
  );
  return { plan, snapshot: { config, input, source, final } };
}
