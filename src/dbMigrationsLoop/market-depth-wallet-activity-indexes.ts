import type { DataSource } from 'typeorm';
import {
  MARKET_DEPTH_MAKER_ACTIVITY_INDEX,
  MARKET_DEPTH_TAKER_ACTIVITY_INDEX
} from '@/entities/IMarketDepth';
import { applyMarketDepthEventIndexes } from './market-depth-event-indexes';

export const MARKET_DEPTH_WALLET_ACTIVITY_INDEXES_SCOPE =
  'market-depth-wallet-activity-indexes';

const INDEXES = [
  MARKET_DEPTH_MAKER_ACTIVITY_INDEX,
  MARKET_DEPTH_TAKER_ACTIVITY_INDEX
];

export function applyMarketDepthWalletActivityIndexes(
  source?: DataSource
): Promise<number> {
  return applyMarketDepthEventIndexes(INDEXES, 'wallet activity', source);
}
