import type { DataSource } from 'typeorm';
import { TRANSACTIONS_TABLE } from '@/constants';
import {
  TRANSACTIONS_BLOCK_VALUE_INDEX,
  TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX
} from '@/entities/ITransaction';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

export const TRANSACTIONS_TYPE_FILTER_INDEXES_SCOPE =
  'transactions-type-filter-indexes';

const INDEXES = [
  TRANSACTIONS_BLOCK_VALUE_INDEX,
  TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX
];

/**
 * Creates the two indexes that serve type-filtered transaction pages in
 * order from index entries, online, and makes matching invisible ones
 * visible. Returns the number of indexes changed.
 */
export function applyTransactionsTypeFilterIndexes(
  source?: DataSource
): Promise<number> {
  return applyOnlineSecondaryIndexes(
    {
      table: TRANSACTIONS_TABLE,
      label: 'Transactions type filter',
      tableLabel: TRANSACTIONS_TABLE
    },
    INDEXES,
    source
  );
}
