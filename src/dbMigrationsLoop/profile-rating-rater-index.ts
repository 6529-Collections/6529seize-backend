import type { DataSource } from 'typeorm';
import { IDENTITY_CHAIN_RATING_EVENTS_TABLE } from '@/constants';
import { IDENTITY_CHAIN_RATING_RATER_INDEX } from '@/entities/IIdentityChainMirror';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

export const PROFILE_RATING_RATER_INDEX_SCOPE = 'profile-rating-rater-index';

export function applyProfileRatingRaterIndex(
  source?: DataSource
): Promise<number> {
  return applyOnlineSecondaryIndexes(
    {
      table: IDENTITY_CHAIN_RATING_EVENTS_TABLE,
      label: 'Profile rating rater'
    },
    [IDENTITY_CHAIN_RATING_RATER_INDEX],
    source
  );
}
