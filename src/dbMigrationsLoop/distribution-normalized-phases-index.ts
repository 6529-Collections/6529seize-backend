import type { DataSource, QueryRunner } from 'typeorm';
import { DISTRIBUTION_NORMALIZED_TABLE } from '@/constants';
import { getDataSource } from '@/db';
import { DISTRIBUTION_NORMALIZED_PHASES_INDEX } from '@/entities/IDistribution';
import { Logger } from '@/logging';
import { Time } from '@/time';

export const DISTRIBUTION_NORMALIZED_PHASES_INDEX_SCOPE =
  'distribution-normalized-phases-index';

const TABLE = DISTRIBUTION_NORMALIZED_TABLE;
const { name: INDEX, keyPart: KEY_PART } = DISTRIBUTION_NORMALIZED_PHASES_INDEX;
const LABEL = 'Distribution normalized phases';
const PHASE_KEY_LENGTH = 50;
const logger = Logger.get('DISTRIBUTION_NORMALIZED_PHASES_INDEX');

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

/**
 * Rows whose phases the index would hold differently from the JSON: a
 * member that is not a string (CAST turns 1 into "1", so phase=1 would
 * match), longer than the key, or phases that is not an array. The writers
 * store string arrays built from distribution.phase, a VARCHAR(50).
 */
async function assertPhasesFitTheIndex(runner: QueryRunner): Promise<void> {
  const startedAt = Time.currentMillis();
  const [row]: { total: number | string; bad: number | string }[] =
    await runner.query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(
         dn.phases IS NOT NULL AND (
           JSON_TYPE(dn.phases) <> 'ARRAY' OR EXISTS (
             SELECT 1 FROM JSON_TABLE(dn.phases, '$[*]' COLUMNS (member JSON PATH '$')) m
             WHERE JSON_TYPE(m.member) <> 'STRING'
                OR CHAR_LENGTH(JSON_UNQUOTE(m.member)) > ?))), 0) AS bad
       FROM \`${TABLE}\` dn`,
      [PHASE_KEY_LENGTH]
    );
  const rejected = Number(row.bad);
  logger.info(
    `[PRE-BUILD CHECK] rows=${Number(row.total)} rejected=${rejected} took_ms=${Time.currentMillis() - startedAt}`
  );
  if (rejected > 0)
    throw new Error(
      `${LABEL} index not built: ${rejected} row(s) hold phases that are not an array of strings of at most ${PHASE_KEY_LENGTH} characters`
    );
}

async function readSecondaryIndexBytes(runner: QueryRunner): Promise<number> {
  const [setting]: { expiry: number | string }[] = await runner.query(
    'SELECT @@SESSION.information_schema_stats_expiry AS expiry'
  );
  const expiry = Number(setting.expiry);
  if (!Number.isInteger(expiry) || expiry < 0 || expiry > 31536000)
    throw new Error('Invalid session statistics expiry');
  await runner.query('SET SESSION information_schema_stats_expiry = 0');
  try {
    const [row]: { bytes: number | string }[] = await runner.query(
      `SELECT index_length AS bytes FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = ?`,
      [TABLE]
    );
    const bytes = Number(row?.bytes);
    if (!Number.isFinite(bytes)) throw new Error('No index length');
    return bytes;
  } finally {
    await runner.query('SET SESSION information_schema_stats_expiry = ?', [
      expiry
    ]);
  }
}

/**
 * For the log only: the table's secondary index bytes, read past the cached
 * statistics, or null when they cannot be read. Their growth across the
 * build is the new index's size. A failed read never fails the step.
 */
async function secondaryIndexBytes(
  runner: QueryRunner
): Promise<number | null> {
  try {
    return await readSecondaryIndexBytes(runner);
  } catch (e) {
    logger.warn(`[INDEX SIZE] unavailable: ${(e as Error).message}`);
    return null;
  }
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
 * Before a build it reads every row and refuses if any phases value would
 * answer a phase filter differently through the index.
 * MySQL cannot build a functional index with LOCK=NONE, so the build runs
 * with LOCK=SHARED: reads go on, and writes to the table wait until it ends
 * (about a minute for five million rows). The metadata lock wait is two
 * seconds, at the start and again when the build commits, so a busy table
 * fails the run instead of queueing its readers behind the ALTER; a failure
 * at commit discards the finished build. Returns the number of indexes
 * changed.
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
    if (change.startsWith('ADD INDEX')) await assertPhasesFitTheIndex(runner);

    const [settings]: { lock_wait_timeout: number | string }[] =
      await runner.query(
        'SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout'
      );
    const timeout = Number(settings.lock_wait_timeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 31536000)
      throw new Error('Invalid session metadata lock timeout');
    priorLockWaitTimeout = timeout;
    const bytesBefore = await secondaryIndexBytes(runner);
    await runner.query('SET SESSION lock_wait_timeout = 2');
    const startedAt = Time.currentMillis();
    logger.info(
      `[ALTER START] at=${new Date(startedAt).toISOString()} change=${change}`
    );
    try {
      await runner.query(
        `ALTER TABLE \`${TABLE}\` ${change}, ALGORITHM=INPLACE, LOCK=SHARED`
      );
    } catch (e) {
      logger.error(
        `[ALTER FAILED] at=${new Date().toISOString()} took_ms=${Time.currentMillis() - startedAt}`
      );
      throw e;
    }
    const endedAt = Time.currentMillis();
    const bytesAfter = await secondaryIndexBytes(runner);
    const growth =
      bytesBefore === null || bytesAfter === null
        ? 'unknown'
        : bytesAfter - bytesBefore;
    logger.info(
      `[ALTER END] at=${new Date(endedAt).toISOString()} took_ms=${endedAt - startedAt} secondary_index_bytes=${bytesBefore ?? 'unknown'}->${bytesAfter ?? 'unknown'} growth=${growth}`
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
