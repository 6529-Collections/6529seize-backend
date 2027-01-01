import type { DataSource } from 'typeorm';
import { TRANSACTIONS_TABLE } from '@/constants';
import {
  TRANSACTIONS_FROM_ADDRESS_DATE_INDEX,
  TRANSACTIONS_TO_ADDRESS_DATE_INDEX
} from '@/entities/ITransaction';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

export const TRANSACTIONS_ADDRESS_DATE_INDEXES_SCOPE =
  'transactions-address-date-indexes';

const INDEXES = [
  TRANSACTIONS_FROM_ADDRESS_DATE_INDEX,
  TRANSACTIONS_TO_ADDRESS_DATE_INDEX
];

/**
 * Adds the sender/date and receiver/date indexes that let a wallet's latest
 * transfer be read from one index entry. Returns the number changed.
 */
export function applyTransactionsAddressDateIndexes(
  source?: DataSource
): Promise<number> {
  return applyOnlineSecondaryIndexes(
    { table: TRANSACTIONS_TABLE, label: 'Transactions address date' },
    INDEXES,
    source
  );
}
