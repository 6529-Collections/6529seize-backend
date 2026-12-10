import type { DataSource } from 'typeorm';
import { MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX } from '@/entities/IMarketDepth';
import { applyMarketDepthEventIndexes } from './market-depth-event-indexes';

export const MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX_SCOPE =
  'market-depth-kind-first-activity-index';

export function applyMarketDepthKindFirstActivityIndex(
  source?: DataSource
): Promise<number> {
  return applyMarketDepthEventIndexes(
    [MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX],
    'kind-first activity',
    source
  );
}
