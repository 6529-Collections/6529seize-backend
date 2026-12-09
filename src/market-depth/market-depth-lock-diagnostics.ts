import { performance } from 'node:perf_hooks';
import { Logger } from '@/logging';

const logger = Logger.get('MARKET_DEPTH_LOCKS');

export const MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE =
  '[MARKET DEPTH LOCK DIAGNOSTICS]';
export const MARKET_DEPTH_SLOW_WRITE_MESSAGE = '[MARKET DEPTH SLOW WRITE]';
// Writers give up after 3 s, so a holder that blocks them shows up here.
const SLOW_WRITE_MS = 1_000;

const LOCK_ERRORS = new Map<number, string>([
  [1205, 'ER_LOCK_WAIT_TIMEOUT'],
  [1213, 'ER_LOCK_DEADLOCK']
]);
const LOCK_ERROR_CODES = new Set(LOCK_ERRORS.values());
const MAX_CAUSE_DEPTH = 4;
const MAX_TRANSACTIONS = 20;
const MAX_LOCK_WAITS = 20;
const MAX_LOCK_GROUPS = 40;
const SQL_SHAPE_LENGTH = 300;
// A lock storm fails many writes at once, and their snapshots would show the
// same state while adding reads to a contended writer.
const SNAPSHOT_COOLDOWN_MS = 30_000;
// Four reads capped at 1 s each, plus a pooled connection.
const SNAPSHOT_RESERVE_MS = 5_000;
// String, hex and number literals, so a logged statement keeps its shape only.
// MySQL cuts INNODB_TRX.trx_query at 1024 characters, so a quoted value may
// run to the end of the text without its closing quote.
const SQL_LITERALS =
  /'(?:[^'\\]|\\.)*(?:'|\\?$)|"(?:[^"\\]|\\.)*(?:"|\\?$)|\b0x[0-9a-f]+\b|\b\d+(?:\.\d+)?\b/gi;

// Every diagnostic read is a bounded SELECT on MySQL's own lock tables.
const TRANSACTIONS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(1000) */
    t.trx_id AS trx_id, t.trx_mysql_thread_id AS thread_id,
    t.trx_state AS state, t.trx_operation_state AS operation_state,
    t.trx_isolation_level AS isolation,
    TIMESTAMPDIFF(SECOND, t.trx_started, NOW()) AS age_s,
    TIMESTAMPDIFF(SECOND, t.trx_wait_started, NOW()) AS wait_s,
    t.trx_tables_locked AS tables_locked, t.trx_lock_structs AS lock_structs,
    t.trx_rows_locked AS rows_locked, t.trx_rows_modified AS rows_modified,
    t.trx_query AS query
  FROM information_schema.INNODB_TRX t
  ORDER BY t.trx_started ASC, t.trx_id ASC
  LIMIT ${MAX_TRANSACTIONS}`;

// The latest statement of each thread, including one idle in a transaction.
const STATEMENTS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(1000) */
    th.PROCESSLIST_ID AS thread_id, s.DIGEST_TEXT AS digest,
    s.END_EVENT_ID IS NULL AS running
  FROM performance_schema.threads th
  INNER JOIN performance_schema.events_statements_current s
    ON s.THREAD_ID=th.THREAD_ID
  WHERE th.PROCESSLIST_ID IN (:threadIds)`;

const LOCK_WAITS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(1000) */
    w.REQUESTING_ENGINE_TRANSACTION_ID AS waiting_trx_id,
    w.BLOCKING_ENGINE_TRANSACTION_ID AS blocking_trx_id,
    wt.PROCESSLIST_ID AS waiting_thread_id,
    bt.PROCESSLIST_ID AS blocking_thread_id,
    r.OBJECT_NAME AS table_name, r.INDEX_NAME AS index_name,
    r.LOCK_TYPE AS lock_type, r.LOCK_MODE AS waiting_mode,
    b.LOCK_MODE AS blocking_mode
  FROM performance_schema.data_lock_waits w
  LEFT JOIN performance_schema.data_locks r
    ON r.ENGINE=w.ENGINE AND r.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
  LEFT JOIN performance_schema.data_locks b
    ON b.ENGINE=w.ENGINE AND b.ENGINE_LOCK_ID=w.BLOCKING_ENGINE_LOCK_ID
  LEFT JOIN performance_schema.threads wt ON wt.THREAD_ID=w.REQUESTING_THREAD_ID
  LEFT JOIN performance_schema.threads bt ON bt.THREAD_ID=w.BLOCKING_THREAD_ID
  LIMIT ${MAX_LOCK_WAITS}`;

// Lock counts per index and mode, only for the transactions listed above.
const LOCKS_SQL = `SELECT /*+ MAX_EXECUTION_TIME(1000) */
    l.ENGINE_TRANSACTION_ID AS trx_id, l.OBJECT_NAME AS table_name,
    l.INDEX_NAME AS index_name, l.LOCK_TYPE AS lock_type,
    l.LOCK_MODE AS lock_mode, l.LOCK_STATUS AS lock_status, COUNT(*) AS locks
  FROM performance_schema.data_locks l
  WHERE l.ENGINE='INNODB' AND l.ENGINE_TRANSACTION_ID IN (:trxIds)
  GROUP BY l.ENGINE_TRANSACTION_ID, l.OBJECT_NAME, l.INDEX_NAME,
    l.LOCK_TYPE, l.LOCK_MODE, l.LOCK_STATUS
  ORDER BY locks DESC
  LIMIT ${MAX_LOCK_GROUPS}`;

type Row = Record<string, unknown>;
type Section = 'transactions' | 'statements' | 'lock_waits' | 'locks';

export type MarketDepthLockDiagnosticsQuery = (
  sql: string,
  params?: Record<string, unknown>
) => Promise<Row[]>;

export interface MarketDepthLockOptions {
  /** The caller's execution deadline on the performance.now() clock. */
  readonly deadlineMonotonicMillis?: number;
  /** Where the write was when it failed, read only after a lock error. */
  readonly detail?: () => Record<string, unknown>;
}

/**
 * Times the statements of one market-depth write by phase, so a write that
 * held locks for long can report itself and a failed one can say where it
 * was waiting.
 */
export class MarketDepthWriteTimer {
  private readonly startedAt = Date.now();
  private readonly started = performance.now();
  private current: string | null = null;
  private currentStarted = this.started;
  private readonly durations = new Map<string, number>();

  phase(next: string): void {
    const now = performance.now();
    if (this.current !== null)
      this.durations.set(
        this.current,
        (this.durations.get(this.current) ?? 0) + now - this.currentStarted
      );
    this.current = next;
    this.currentStarted = now;
  }

  get currentPhase(): string | null {
    return this.current;
  }

  timings() {
    const now = performance.now();
    const phaseMs: Record<string, number> = {};
    this.durations.forEach((ms, name) => {
      phaseMs[name] = Math.round(ms);
    });
    if (this.current !== null)
      phaseMs[this.current] = Math.round(
        (this.durations.get(this.current) ?? 0) + now - this.currentStarted
      );
    return {
      started_at: new Date(this.startedAt).toISOString(),
      total_ms: Math.round(now - this.started),
      phase_ms: phaseMs
    };
  }
}

/** Logs a write that took long enough to make another writer wait. */
export function logSlowMarketDepthWrite(
  context: MarketDepthLockContext,
  timer: MarketDepthWriteTimer,
  outcome: 'committed' | 'error'
): void {
  const timings = timer.timings();
  if (timings.total_ms < SLOW_WRITE_MS) return;
  logger.info(MARKET_DEPTH_SLOW_WRITE_MESSAGE, {
    ...context,
    outcome,
    phase: timer.currentPhase,
    ...timings
  });
}

export interface MarketDepthLockContext {
  readonly operation: 'append_events' | 'purge_events' | 'publish_snapshot';
  readonly contract: string;
  readonly source?: string;
  readonly collection_slug?: string;
  readonly rows: number;
}

const ACCESS_DENIED = new Set([
  'ER_TABLEACCESS_DENIED_ERROR',
  'ER_SPECIFIC_ACCESS_DENIED_ERROR',
  'ER_DBACCESS_DENIED_ERROR'
]);
interface SnapshotState {
  // Lock tables the database user may not read. A denied read is not retried
  // in the same process: each one also logs a SQL error.
  readonly denied: Map<Section, string>;
  lastSnapshotAt: number | null;
}

const snapshotStates = new WeakMap<
  MarketDepthLockDiagnosticsQuery,
  SnapshotState
>();

function snapshotState(query: MarketDepthLockDiagnosticsQuery): SnapshotState {
  let state = snapshotStates.get(query);
  if (state === undefined) {
    state = { denied: new Map(), lastSnapshotAt: null };
    snapshotStates.set(query, state);
  }
  return state;
}

function property(value: unknown, key: string): unknown {
  try {
    return value !== null && typeof value === 'object'
      ? Reflect.get(value, key)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The lock error in an error or its causes, by MySQL code or errno. */
export function marketDepthLockErrorCode(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth++) {
    const code = property(current, 'code');
    if (typeof code === 'string' && LOCK_ERROR_CODES.has(code)) return code;
    const errno = property(current, 'errno');
    if (typeof errno === 'number' && LOCK_ERRORS.has(errno))
      return LOCK_ERRORS.get(errno) ?? null;
    current = property(current, 'cause');
  }
  return null;
}

/** A statement without its literal values, for logging. */
export function marketDepthSqlShape(sql: unknown): string | null {
  if (typeof sql !== 'string') return null;
  const shape = sql
    .replace(SQL_LITERALS, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SQL_SHAPE_LENGTH);
  return shape.length ? shape : null;
}

function count(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint')
    return value.toString();
  return null;
}

function errorCode(error: unknown): string {
  const code = property(error, 'code');
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
    ? code
    : 'UNKNOWN';
}

class LockSnapshot {
  readonly unavailable: Partial<Record<Section, string>> = {};

  constructor(
    private readonly query: MarketDepthLockDiagnosticsQuery,
    private readonly denied: Map<Section, string>
  ) {}

  async read(
    section: Section,
    sql: string,
    params?: Record<string, unknown>
  ): Promise<Row[]> {
    const denied = this.denied.get(section);
    if (denied !== undefined) {
      this.unavailable[section] = denied;
      return [];
    }
    try {
      return await this.query(sql, params);
    } catch (error) {
      const code = errorCode(error);
      if (ACCESS_DENIED.has(code)) this.denied.set(section, code);
      this.unavailable[section] = code;
      return [];
    }
  }

  async capture() {
    const transactions = await this.read('transactions', TRANSACTIONS_SQL);
    const threadIds = transactions
      .map((row) => count(row.thread_id))
      .filter((id): id is number => id !== null);
    const trxIds = transactions
      .map((row) => text(row.trx_id))
      .filter((id): id is string => id !== null);
    const statements = threadIds.length
      ? await this.read('statements', STATEMENTS_SQL, { threadIds })
      : [];
    const lockWaits = await this.read('lock_waits', LOCK_WAITS_SQL);
    const locks = trxIds.length
      ? await this.read('locks', LOCKS_SQL, { trxIds })
      : [];
    const latest = new Map(
      statements.map((row) => [count(row.thread_id), row] as const)
    );
    return {
      transactions: transactions.map((row) => {
        const statement = latest.get(count(row.thread_id));
        return {
          trx_id: text(row.trx_id),
          thread_id: count(row.thread_id),
          state: text(row.state),
          operation_state: text(row.operation_state),
          isolation: text(row.isolation),
          age_s: count(row.age_s),
          wait_s: count(row.wait_s),
          tables_locked: count(row.tables_locked),
          lock_structs: count(row.lock_structs),
          rows_locked: count(row.rows_locked),
          rows_modified: count(row.rows_modified),
          query: marketDepthSqlShape(row.query),
          last_statement: marketDepthSqlShape(statement?.digest),
          last_statement_running:
            statement === undefined ? null : count(statement.running) === 1
        };
      }),
      lock_waits: lockWaits.map((row) => ({
        waiting_trx_id: text(row.waiting_trx_id),
        blocking_trx_id: text(row.blocking_trx_id),
        waiting_thread_id: count(row.waiting_thread_id),
        blocking_thread_id: count(row.blocking_thread_id),
        table_name: text(row.table_name),
        index_name: text(row.index_name),
        lock_type: text(row.lock_type),
        waiting_mode: text(row.waiting_mode),
        blocking_mode: text(row.blocking_mode)
      })),
      locks: locks.map((row) => ({
        trx_id: text(row.trx_id),
        table_name: text(row.table_name),
        index_name: text(row.index_name),
        lock_type: text(row.lock_type),
        lock_mode: text(row.lock_mode),
        lock_status: text(row.lock_status),
        locks: count(row.locks)
      })),
      unavailable: this.unavailable
    };
  }
}

function readDetail(options: MarketDepthLockOptions): Record<string, unknown> {
  try {
    return options.detail?.() ?? {};
  } catch {
    return {};
  }
}

function snapshotSkipReason(
  state: SnapshotState,
  now: number,
  options: MarketDepthLockOptions
): 'budget' | 'cooldown' | null {
  if (
    options.deadlineMonotonicMillis !== undefined &&
    options.deadlineMonotonicMillis - now < SNAPSHOT_RESERVE_MS
  )
    return 'budget';
  if (
    state.lastSnapshotAt !== null &&
    now - state.lastSnapshotAt < SNAPSHOT_COOLDOWN_MS
  )
    return 'cooldown';
  return null;
}

async function logLockFailure(
  context: MarketDepthLockContext,
  mysqlCode: string,
  elapsedMs: number,
  query: MarketDepthLockDiagnosticsQuery,
  options: MarketDepthLockOptions
): Promise<void> {
  const failure = {
    ...context,
    ...readDetail(options),
    mysql_code: mysqlCode,
    elapsed_ms: Math.round(elapsedMs)
  };
  const state = snapshotState(query);
  const started = performance.now();
  const skipped = snapshotSkipReason(state, started, options);
  if (skipped !== null) {
    logger.warn(MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE, {
      ...failure,
      snapshot_skipped: skipped
    });
    return;
  }
  state.lastSnapshotAt = started;
  try {
    const snapshot = await new LockSnapshot(query, state.denied).capture();
    logger.warn(MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE, {
      ...failure,
      snapshot_ms: Math.round(performance.now() - started),
      ...snapshot
    });
  } catch (error) {
    logger.warn(MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE, {
      ...failure,
      snapshot_error: errorCode(error)
    });
  }
}

/**
 * Runs a market-depth write and, when MySQL gives up on a lock, logs every
 * open transaction with its locks and latest statement before rethrowing.
 * The snapshot is taken after this write's wait ended, so it shows the
 * transactions still open then and any other writer still waiting. At most
 * one snapshot runs per cooldown, and none when the caller's deadline is
 * near; those failures log without one.
 */
export async function withMarketDepthLockDiagnostics<T>(
  context: MarketDepthLockContext,
  query: MarketDepthLockDiagnosticsQuery,
  action: () => Promise<T>,
  options: MarketDepthLockOptions = {}
): Promise<T> {
  const started = performance.now();
  try {
    return await action();
  } catch (error) {
    const mysqlCode = marketDepthLockErrorCode(error);
    if (mysqlCode !== null)
      await logLockFailure(
        context,
        mysqlCode,
        performance.now() - started,
        query,
        options
      );
    throw error;
  }
}
