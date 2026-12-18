import type { DataSource, QueryRunner } from 'typeorm';
import { DISTRIBUTION_NORMALIZED_TABLE } from '@/constants';
import { getDataSource } from '@/db';
import { DISTRIBUTION_NORMALIZED_PHASES_INDEX } from '@/entities/IDistribution';

export const DISTRIBUTION_NORMALIZED_PHASES_INDEX_SCOPE =
  'distribution-normalized-phases-index';

const TABLE = DISTRIBUTION_NORMALIZED_TABLE;
const { name: INDEX, keyPart: KEY_PART } = DISTRIBUTION_NORMALIZED_PHASES_INDEX;
const LABEL = 'Distribution normalized phases';

interface IndexKeyPart {
  expression: string | null;
  non_unique: number | string;
  index_type: string;
  is_visible: string;
}

/** information_schema prints the key part as cast(`phases` as char(50) array). */
function isExpectedKeyPart(expression: string | null): boolean {
  return expression?.toLowerCase() === KEY_PART.toLowerCase();
}

async function pendingChange(runner: QueryRunner): Promise<string | null> {
  const keyParts: IndexKeyPart[] = await runner.query(
    `SELECT expression AS expression, non_unique AS non_unique,
            index_type AS index_type, is_visible AS is_visible
     FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
    [TABLE, INDEX]
  );
  if (!keyParts.length) return `ADD INDEX \`${INDEX}\` ((${KEY_PART}))`;
  const [keyPart] = keyParts;
  const visibility = keyPart.is_visible;
  if (
    keyParts.length !== 1 ||
    !isExpectedKeyPart(keyPart.expression) ||
    Number(keyPart.non_unique) !== 1 ||
    keyPart.index_type !== 'BTREE' ||
    (visibility !== 'YES' && visibility !== 'NO')
  )
    throw new Error(`${LABEL} index ${INDEX} is incompatible`);
  return visibility === 'NO' ? `ALTER INDEX \`${INDEX}\` VISIBLE` : null;
}

/**
 * Adds the multi-valued index on distribution_normalized.phases, or makes a
 * matching invisible one visible, after checking any existing definition.
 * MySQL cannot build a functional index with LOCK=NONE, so the build runs
 * with LOCK=SHARED: reads go on, and writes to the table wait until it ends
 * (about a minute for five million rows). The metadata lock wait is two
 * seconds, so a busy table fails the run instead of queueing its readers
 * behind the ALTER. Returns the number of indexes changed.
 */
export async function applyDistributionNormalizedPhasesIndex(
  source: DataSource = getDataSource()
): Promise<number> {
  const runner = source.createQueryRunner('master');
  let priorLockWaitTimeout: number | undefined;
  try {
    if (!(await runner.hasTable(TABLE)))
      throw new Error(`${LABEL} index requires the ${TABLE} table`);

    const change = await pendingChange(runner);
    if (change === null) return 0;

    const [settings]: { lock_wait_timeout: number | string }[] =
      await runner.query(
        'SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout'
      );
    const timeout = Number(settings.lock_wait_timeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 31536000)
      throw new Error('Invalid session metadata lock timeout');
    priorLockWaitTimeout = timeout;
    await runner.query('SET SESSION lock_wait_timeout = 2');
    await runner.query(
      `ALTER TABLE \`${TABLE}\` ${change}, ALGORITHM=INPLACE, LOCK=SHARED`
    );
    if ((await pendingChange(runner)) !== null)
      throw new Error(`${LABEL} index is not visible`);
    return 1;
  } finally {
    try {
      if (priorLockWaitTimeout !== undefined)
        await runner.query('SET SESSION lock_wait_timeout = ?', [
          priorLockWaitTimeout
        ]);
    } finally {
      await runner.release();
    }
  }
}
