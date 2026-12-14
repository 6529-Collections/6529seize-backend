import type { DataSource } from 'typeorm';
import { MARKET_DEPTH_EVENTS_TABLE } from '@/constants';
import {
  applyOnlineSecondaryIndexes,
  type OnlineSecondaryIndex
} from './online-secondary-indexes';

export type MarketDepthEventIndex = OnlineSecondaryIndex;

/**
 * Creates the given secondary indexes on the market depth events table online
 * (INPLACE, no lock) and makes matching invisible indexes visible. Every
 * existing definition is checked before anything changes; an incompatible one
 * fails the migration. Returns the number of indexes changed.
 */
export function applyMarketDepthEventIndexes(
  indexes: readonly MarketDepthEventIndex[],
  label: string,
  source?: DataSource
): Promise<number> {
  return applyOnlineSecondaryIndexes(
    {
      table: MARKET_DEPTH_EVENTS_TABLE,
      label: `Market depth ${label}`,
      tableLabel: 'events'
    },
    indexes,
    source
  );
}
