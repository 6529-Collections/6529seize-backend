import type { DataSource } from 'typeorm';
import { COMPETITION_VOTE_HISTORY_TABLE } from '@/constants';
import { getDataSource } from '@/db';
import { SCHEMA_SYNC_LOCK_WAIT_SECONDS } from '@/db/bounded-schema-sync';

const columnTypes = {
  competition_id: 'varchar(36)',
  entry_id: 'varchar(36)',
  value: 'bigint',
  previous_value: 'bigint',
  aggregate_value: 'bigint',
  credit_delta: 'bigint',
  occurred_at: 'bigint'
} as const;

interface HistoryColumn {
  name: keyof typeof columnTypes;
  type: string;
  charset: string | null;
  collation: string | null;
}

/** Relax the archive-only fields together, refusing DDL that blocks writes. */
export async function expandCompetitionVoteHistory(
  source: DataSource = getDataSource()
): Promise<void> {
  const runner = source.createQueryRunner('master');
  let priorTimeout: number | undefined;
  try {
    const names = Object.keys(columnTypes);
    const columns: HistoryColumn[] = await runner.query(
      `select COLUMN_NAME name, COLUMN_TYPE type, CHARACTER_SET_NAME charset,
              COLLATION_NAME collation
       from information_schema.columns
       where TABLE_SCHEMA = database() and TABLE_NAME = ?
         and COLUMN_NAME in (${names.map(() => '?').join(', ')})
         and IS_NULLABLE = 'NO'`,
      [COMPETITION_VOTE_HISTORY_TABLE, ...names]
    );
    if (!columns.length) return;
    const changes = columns.map(({ name, type, charset, collation }) => {
      if (columnTypes[name] !== type) {
        throw new Error(
          `Unexpected competition vote history column type for ${name}`
        );
      }
      const encoding =
        charset && collation
          ? ` CHARACTER SET \`${charset}\` COLLATE \`${collation}\``
          : '';
      return `MODIFY COLUMN \`${name}\` ${type}${encoding} NULL`;
    });
    const [settings]: { timeout: number | string }[] = await runner.query(
      'select @@session.lock_wait_timeout timeout'
    );
    priorTimeout = Number(settings.timeout);
    await runner.query('set session lock_wait_timeout = ?', [
      SCHEMA_SYNC_LOCK_WAIT_SECONDS
    ]);
    await runner.query(
      `ALTER TABLE \`${COMPETITION_VOTE_HISTORY_TABLE}\`
       ${changes.join(', ')}, ALGORITHM=INPLACE, LOCK=NONE`
    );
  } finally {
    try {
      if (priorTimeout !== undefined) {
        await runner.query('set session lock_wait_timeout = ?', [priorTimeout]);
      }
    } finally {
      await runner.release();
    }
  }
}
