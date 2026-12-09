import type { DataSource } from 'typeorm';
import { MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX } from '@/entities/IMarketDepth';
import { applyMarketDepthEventIndexes } from './market-depth-event-indexes';

export const MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX_SCOPE =
  'market-depth-collection-activity-index';

export function applyMarketDepthCollectionActivityIndex(
  source?: DataSource
): Promise<number> {
  return applyMarketDepthEventIndexes(
    [MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX],
    'collection activity',
    source
  );
}
