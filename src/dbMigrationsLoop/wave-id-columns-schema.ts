import {
  ACTIVITY_EVENTS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE
} from '@/constants';
import { ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH } from '@/entities/IActivityEvent';
import { IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH } from '@/entities/IIdentitySubscription';
import type { SqlExecutor } from '@/sql-executor';

/**
 * Columns that hold the id of a wave a drop is posted in or a person joins,
 * with the width their entities declare. A wave made on the 6529 Network
 * has a 66-character id, so they were widened from varchar(50). In utf8mb4
 * that is a table copy, so it is run before this code deploys.
 */
export const WAVE_ID_COLUMNS: readonly {
  readonly table: string;
  readonly column: string;
  readonly length: number;
}[] = [
  {
    table: IDENTITY_SUBSCRIPTIONS_TABLE,
    column: 'target_id',
    length: IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH
  },
  {
    table: ACTIVITY_EVENTS_TABLE,
    column: 'target_id',
    length: ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH
  }
];

/**
 * Refuses a full schema synchronization while any of these columns is
 * narrower in the live database than its entity. TypeORM changes a
 * column's length by dropping the column and adding it back, so the sync
 * would empty it; in report mode the plan check only logs that. A table or
 * column that doesn't exist yet passes: the sync creates it at full width.
 */
export async function assertWaveIdColumnsWidened(
  db: SqlExecutor
): Promise<void> {
  const rows = await db.execute<{
    table_name: string;
    column_name: string;
    max_length: number | string | null;
  }>(
    `select TABLE_NAME as table_name, COLUMN_NAME as column_name,
            CHARACTER_MAXIMUM_LENGTH as max_length
     from information_schema.COLUMNS
     where TABLE_SCHEMA = database() and TABLE_NAME in (:tables)`,
    { tables: WAVE_ID_COLUMNS.map((it) => it.table) }
  );
  const lengths = new Map(
    rows.map((row) => [`${row.table_name}.${row.column_name}`, row.max_length])
  );
  const narrow = WAVE_ID_COLUMNS.flatMap(({ table, column, length }) => {
    const live = lengths.get(`${table}.${column}`);
    return live !== undefined && live !== null && Number(live) < length
      ? [`${table}.${column} is varchar(${live}), needs varchar(${length})`]
      : [];
  });
  if (narrow.length) {
    throw new Error(
      `Columns that hold wave ids are narrower than their entities: ${narrow.join(
        '; '
      )}. Widen each online first (MODIFY COLUMN to the entity's width, keeping its character set, collation and NOT NULL); a full schema synchronization would drop and re-add them`
    );
  }
}
