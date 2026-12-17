import type { DataSource } from 'typeorm';
import { COMPETITION_OUTBOX_TABLE } from '@/constants';
import { getDataSource } from '@/db';
import { COMPETITION_OUTBOX_CREATED_ENTRY_INDEX } from '@/entities/ICompetitionRuntime';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

export const COMPETITION_OUTBOX_CREATED_ENTRY_INDEX_SCOPE =
  'competition-outbox-created-entry-index';

/**
 * Builds the (created_entry_id, competition_id) index on competition_outbox
 * online, so the entry-origin check reads one event instead of the
 * competition's whole outbox. created_entry_id is a VIRTUAL generated column
 * that schema sync adds (a metadata-only change); this step refuses to run
 * before it exists rather than fail inside the ALTER.
 */
export async function applyCompetitionOutboxCreatedEntryIndex(
  source: DataSource = getDataSource()
): Promise<number> {
  const columns: { extra: string | null }[] = await source.query(
    `SELECT extra AS extra FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'created_entry_id'`,
    [COMPETITION_OUTBOX_TABLE]
  );
  if (!/\bVIRTUAL GENERATED\b/i.test(columns[0]?.extra ?? ''))
    throw new Error(
      `${COMPETITION_OUTBOX_TABLE}.created_entry_id is missing or not a virtual generated column; run a schema sync of the outbox first`
    );
  return applyOnlineSecondaryIndexes(
    {
      table: COMPETITION_OUTBOX_TABLE,
      label: 'Competition outbox created entry'
    },
    [COMPETITION_OUTBOX_CREATED_ENTRY_INDEX],
    source
  );
}
