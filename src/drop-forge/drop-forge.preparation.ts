import { usesSubscriptionQueues } from './drop-forge.subscription-queue';
import { createHash } from 'node:crypto';
import { ensureNetworkMuseumAllocation } from './drop-forge.museum-preparation';
import {
  populateDistribution,
  populateDistributionNormalized
} from '@/api/distributions/api.distributions.service';
import {
  fetchPhaseName,
  fetchPhaseResults,
  getPublicSubscriptions,
  prepareSubscriptionQueue,
  splitAllowlistResults,
  validateDistribution
} from '@/api/subscriptions/api.subscriptions.allowlist';
import { evictRedisCacheForPathWithTimeout } from '@/redis';
import {
  dropForgePreparationRepository,
  PhasePreparationResult
} from '@/drop-forge/drop-forge.preparation.repository';
import { canonicalMemePhaseName } from '@/drop-forge/drop-forge.emma-phases';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { RequestContext } from '@/request.context';

export async function prepareDistributionPhase(
  contract: string,
  claim: number,
  plan: string,
  phase: string,
  auth: string,
  ctx: RequestContext = {},
  frozenInput?: {
    name: string;
    rows: Awaited<ReturnType<typeof fetchPhaseResults>>;
  }
): Promise<PhasePreparationResult> {
  const key = JSON.stringify([plan, phase]);
  const cachedResult = await dropForgePreparationRepository.findResult(
    contract,
    claim,
    key,
    ctx
  );
  const sourceHash = frozenInput
    ? createHash('sha256').update(JSON.stringify(frozenInput)).digest('hex')
    : undefined;
  if (sourceHash && cachedResult && cachedResult.source_hash !== sourceHash)
    throw new LaunchSafetyError(
      'EMMA inputs changed since prior processing; reset the distribution before processing again'
    );
  let phaseInput: {
    name: string;
    rows: Awaited<ReturnType<typeof fetchPhaseResults>>;
  } | null = frozenInput ?? null;
  if (!cachedResult && !frozenInput) {
    // Network work must not hold the claim's preparation lock. Recheck the
    // cache and freeze state under the lock before publishing any DB writes.
    const valid = await validateDistribution(auth, plan, phase, 'background');
    if (!valid.valid)
      throw new LaunchSafetyError(
        valid.statusText ?? 'EMMA distribution is not valid'
      );
    if (phase !== 'public') {
      const [name, rows] = await Promise.all([
        fetchPhaseName(auth, plan, phase, 'background'),
        fetchPhaseResults(auth, plan, phase, 'background')
      ]);
      phaseInput = { name, rows };
    }
  }
  const result = await dropForgePreparationRepository.run(
    contract,
    claim,
    async (cached, txCtx) => {
      await ensureNetworkMuseumAllocation(contract, claim, txCtx);
      const queued = usesSubscriptionQueues(contract, claim);
      if (cached[key]) {
        if (queued && !cached[key].queue)
          throw new LaunchSafetyError(
            'Reset legacy preparation before processing'
          );
        if (sourceHash && cached[key].source_hash !== sourceHash)
          throw new LaunchSafetyError(
            'EMMA inputs changed; reset before processing'
          );
        return cached[key];
      }
      if (cachedResult)
        throw new LaunchSafetyError(
          'Preparation was reset during result retrieval; retry the request'
        );
      let result: PhasePreparationResult;
      if (queued) {
        const name =
          phase === 'public'
            ? 'Public'
            : canonicalMemePhaseName(phaseInput?.name ?? '');
        if (!name)
          throw new LaunchSafetyError('Expected a numbered EMMA phase');
        result = await prepareSubscriptionQueue(
          contract,
          claim,
          name,
          phaseInput?.rows ?? [],
          cached,
          txCtx
        );
      } else if (phase === 'public') {
        const { airdrops } = await getPublicSubscriptions(
          contract,
          claim,
          txCtx
        );
        result = {
          phase: 'Public',
          airdrops,
          airdrops_unconsolidated: airdrops,
          allowlists: []
        };
      } else {
        if (!phaseInput)
          throw new LaunchSafetyError('EMMA phase input missing');
        const name = canonicalMemePhaseName(phaseInput.name) ?? phaseInput.name;
        if (
          Object.values(cached).some(
            (it) => (canonicalMemePhaseName(it.phase) ?? it.phase) === name
          )
        )
          throw new LaunchSafetyError(
            'A different preparation already used this phase name; reset explicitly before replacing it'
          );
        result = {
          phase: name,
          ...(await splitAllowlistResults(
            contract,
            claim,
            name,
            phaseInput.rows,
            txCtx
          ))
        };
      }
      if (sourceHash) result.source_hash = sourceHash;
      await populateDistribution(contract, claim, result.phase, result, txCtx);
      cached[key] = result;
      return result;
    },
    ctx
  );
  // Invalidation is retried by a replay too, after the durable DB result exists.
  await Promise.allSettled([
    evictRedisCacheForPathWithTimeout({
      path: `/api/minting-claims/${contract}/${claim}/`
    }),
    evictRedisCacheForPathWithTimeout({
      path: `/api/distributions/${contract}/${claim}/overview`
    })
  ]);
  if (result.queue) {
    const {
      phase,
      airdrops,
      airdrops_unconsolidated,
      allowlists,
      source_hash
    } = result;
    return {
      phase,
      airdrops,
      airdrops_unconsolidated,
      allowlists,
      source_hash
    };
  }
  return result;
}
export async function finalizeDistribution(
  contract: string,
  claim: number,
  ctx: RequestContext = {},
  manual = false
): Promise<void> {
  await dropForgePreparationRepository.run(
    contract,
    claim,
    async (_, txCtx) => {
      await ensureNetworkMuseumAllocation(contract, claim, txCtx);
      await populateDistributionNormalized(contract, claim, txCtx);
    },
    ctx,
    false,
    false,
    manual ? 'MANUAL' : undefined
  );
}
