import type { DataSource } from 'typeorm';
import { COMPETITION_VOTE_HISTORY_TABLE } from '@/constants';
import {
  COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX,
  COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX
} from '@/entities/ICompetitionRuntime';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

export const COMPETITION_VOTE_HISTORY_RETAINED_INDEXES_SCOPE =
  'competition-vote-history-retained-indexes';

const INDEXES = [
  COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX,
  COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX
];

/**
 * Adds the two indexes that let a competition's Activity list read a page of
 * retained logs without reading the whole archive. Returns the number changed.
 */
export function applyCompetitionVoteHistoryRetainedIndexes(
  source?: DataSource
): Promise<number> {
  return applyOnlineSecondaryIndexes(
    {
      table: COMPETITION_VOTE_HISTORY_TABLE,
      label: 'Competition vote history retained'
    },
    INDEXES,
    source
  );
}
