import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { Logger } from '@/logging';
import { evictRedisCacheForPathWithTimeout } from '@/redis';

const logger = Logger.get('DISTRIBUTIONS');
const CACHE_EVICTION_TIMEOUT_MS = 1_500;

async function evictDistributionCacheForPathWithTimeout(
  contract: string,
  cardId: number,
  cacheEviction: {
    label: string;
    path: string;
  }
) {
  const evictionResult = await evictRedisCacheForPathWithTimeout({
    path: cacheEviction.path,
    timeoutMs: CACHE_EVICTION_TIMEOUT_MS
  });

  if (evictionResult.success) {
    logger.info(
      `[CACHE_EVICT_DONE] [contract ${contract}] [card_id ${cardId}] [cache ${cacheEviction.label}] [elapsed_ms ${
        evictionResult.elapsed_ms
      }]`
    );
  } else {
    logger.warn(
      `[CACHE_EVICT_FAILED] [contract ${contract}] [card_id ${cardId}] [cache ${cacheEviction.label}] [elapsed_ms ${
        evictionResult.elapsed_ms
      }]`,
      'error' in evictionResult ? evictionResult.error : undefined
    );
  }
}

/**
 * Evicts the cached distribution overview of a card after an admin write:
 * the airdrop uploads, normalize and the GitHub upload.
 */
export async function invalidateDistributionOverviewCache(
  contract: string,
  cardId: number
) {
  await giveReadReplicaTimeToCatchUp();
  await Promise.allSettled([
    evictDistributionCacheForPathWithTimeout(contract, cardId, {
      label: 'distribution-overview',
      path: `/api/distributions/${contract}/${cardId}/overview`
    })
  ]);
}
