import type { DataSource } from 'typeorm';
import { PROFILES_ACTIVITY_LOGS_TABLE } from '@/constants';
import { PROFILE_ACTIVITY_LOG_WAVE_INDEX } from '@/entities/IProfileActivityLog';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

export const PROFILE_ACTIVITY_LOG_WAVE_INDEX_SCOPE =
  'profile-activity-log-wave-index';

/**
 * Builds the (wave, type, created_at) index on the activity log online. Only
 * this scope runs it: the table is large and busy, so a full run never
 * carries the build. Returns the number of indexes changed.
 */
export function applyProfileActivityLogWaveIndex(
  source?: DataSource
): Promise<number> {
  return applyOnlineSecondaryIndexes(
    {
      table: PROFILES_ACTIVITY_LOGS_TABLE,
      label: 'Profile activity log wave'
    },
    [PROFILE_ACTIVITY_LOG_WAVE_INDEX],
    source
  );
}
