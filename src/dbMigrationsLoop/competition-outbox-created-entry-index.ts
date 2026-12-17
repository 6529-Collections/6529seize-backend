import type { DataSource } from 'typeorm';
import { COMPETITION_OUTBOX_TABLE } from '@/constants';
import { getDataSource } from '@/db';
import type { PlannedSchemaStatement } from '@/db/schema-sync-plan-check';
import {
  COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION,
  COMPETITION_OUTBOX_CREATED_ENTRY_INDEX
} from '@/entities/ICompetitionRuntime';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

export const COMPETITION_OUTBOX_CREATED_ENTRY_INDEX_SCOPE =
  'competition-outbox-created-entry-index';

const CREATED_ENTRY_COLUMN_SQL = `ALTER TABLE \`${COMPETITION_OUTBOX_TABLE}\` ADD \`created_entry_id\` varchar(36) AS (${COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION}) VIRTUAL NULL`;
const TYPEORM_METADATA_INSERT_SQL =
  /^INSERT INTO (?:`[^`]+`\.)?`typeorm_metadata`\(`database`, `schema`, `table`, `type`, `name`, `value`\) VALUES \(DEFAULT, \?, \?, \?, \?, \?\)$/;

/**
 * The only statements the scope's schema sync may run: adding
 * created_entry_id and TypeORM's typeorm_metadata row for it. The sync also
 * drops any index on the table that the entity does not declare, such as
 * one added by hand; with this check such a plan is refused before anything
 * is applied, and the run fails.
 */
export function isCompetitionOutboxCreatedEntryColumnStatement(
  statement: PlannedSchemaStatement
): boolean {
  const parameters = statement.parameters ?? [];
  if (statement.query === CREATED_ENTRY_COLUMN_SQL)
    return parameters.length === 0;
  if (!TYPEORM_METADATA_INSERT_SQL.test(statement.query)) return false;
  const [schema, table, type, name, value] = parameters;
  return (
    parameters.length === 5 &&
    typeof schema === 'string' &&
    table === COMPETITION_OUTBOX_TABLE &&
    type === 'GENERATED_COLUMN' &&
    name === 'created_entry_id' &&
    value === COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION
  );
}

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
