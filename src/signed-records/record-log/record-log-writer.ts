import { deviceGrantProofSource } from '../record-grants';
import { recordLogDb } from './record-log.db';
import { RecordLogWriter } from './record-log.service';

/**
 * The writer the lanes append to, in their own transactions. Entries wait
 * in signed_record_log_entries until the loop closes a segment; with the
 * loop off they wait, and nothing is lost.
 */
export const recordLog = new RecordLogWriter(
  recordLogDb,
  deviceGrantProofSource
);
