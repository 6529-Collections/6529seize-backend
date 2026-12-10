import type { DataSource } from 'typeorm';
import { MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX } from '@/entities/IMarketDepth';
import { applyMarketDepthEventIndexes } from './market-depth-event-indexes';

export const MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX_SCOPE =
  'market-depth-token-kind-activity-index';

export function applyMarketDepthTokenKindActivityIndex(
  source?: DataSource
): Promise<number> {
  return applyMarketDepthEventIndexes(
    [MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX],
    'token kind activity',
    source
  );
}
