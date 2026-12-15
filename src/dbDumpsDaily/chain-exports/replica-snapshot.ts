import * as mysql from 'mysql';
import { mysqlSslConnectionOptions } from '@/db-ssl';
import { DbQueryOptions } from '@/db-query.options';
import {
  execSQLWithConnection,
  MysqljsCustomTypeCaster
} from '@/db/my-sql.helpers';
import type { PoolConnection as Mysql2PoolConnection } from 'mysql2';
import { Logger } from '@/logging';
import { ConnectionWrapper, SqlExecutor } from '@/sql-executor';
import { Time } from '@/time';

/**
 * The chain exports (dbDumpsDaily jobs) read 6529.io's database only through
 * the read replica, in one read-only transaction with a consistent snapshot.
 * Nothing here writes, and nothing sets the global SQL executor, so no other
 * code in the invocation can reach the primary by accident.
 */

export class ReplicaGuardError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'ReplicaGuardError';
  }
}

export interface ReplicaTarget {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The read replica's connection settings from the shared secret. Refuses
 * unless DB_HOST and DB_HOST_READ are both set and differ.
 */
export function replicaTarget(env: Env = process.env): ReplicaTarget {
  const host = env.DB_HOST_READ?.trim();
  const primary = env.DB_HOST?.trim();
  if (!host) {
    throw new ReplicaGuardError(
      'DB_HOST_READ is not set: the export runs only on the read replica'
    );
  }
  if (!primary) {
    throw new ReplicaGuardError(
      'DB_HOST is not set: without it the export cannot tell the replica from the primary'
    );
  }
  if (host.toLowerCase() === primary.toLowerCase()) {
    throw new ReplicaGuardError(
      'DB_HOST_READ is the primary (DB_HOST): the export runs only on the read replica'
    );
  }
  const port = Number(env.DB_PORT);
  const user = env.DB_USER_READ;
  const password = env.DB_PASS_READ;
  const database = env.DB_NAME;
  if (!Number.isSafeInteger(port) || port <= 0 || !user || !password) {
    throw new ReplicaGuardError(
      'DB_PORT, DB_USER_READ and DB_PASS_READ must be set for the read replica'
    );
  }
  if (!database) {
    throw new ReplicaGuardError('DB_NAME is not set');
  }
  return { host, port, user, password, database };
}

/** What the server said about the transaction the export read in. */
export interface ReadOnlyEvidence {
  /**
   * Which endpoint the export read: always the reader, DB_HOST_READ. The
   * hostname itself stays out of the evidence, which the manifest carries
   * under a pinned sha256; it is only in the function's log.
   */
  readonly endpoint: 'reader';
  /**
   * The session's @@SESSION.transaction_read_only as read inside the
   * transaction. That is the session's default for its next transactions,
   * not this one's own mode (READ ONLY in its START), so it usually reads
   * false. Recorded only: the export can't write because its transaction is
   * READ ONLY in its START and its executor runs only SELECTs; the server's
   * read_only or innodb_read_only shows it reads the replica.
   */
  readonly transactionReadOnly: boolean;
  /** The server's global read_only, or null when it couldn't be read. */
  readonly serverReadOnly: boolean | null;
  /** Aurora readers report innodb_read_only; null when not available. */
  readonly innodbReadOnly: boolean | null;
  /** The server's clock (UTC) when the snapshot was taken. */
  readonly snapshotAt: string;
  /**
   * How far this Aurora reader was behind the writer, in milliseconds, as
   * its newest row in information_schema.replica_host_status says; null
   * when the row has no lag (not Aurora, no row, no lag).
   */
  readonly replicaLagMs: number | null;
  /**
   * How old that row was at the snapshot, in milliseconds: a lagging
   * reader's row can be stale, so the lag held to the gap is
   * replicaLagMs + replicaLagAgeMs. Null when the age can't be known: no
   * lag, no timestamp, or a timestamp ahead of UTC.
   */
  readonly replicaLagAgeMs: number | null;
  /**
   * Why the lag or its age is unknown: the server's error code and number
   * (never its message, which can name the user and host; that goes to the
   * log only), or the export's own reason.
   */
  readonly replicaLagError: string | null;
  /**
   * Why the lag can't be trusted: `unreadable` (an error, no row, no lag,
   * no timestamp) or `dated_ahead` (the row is dated ahead of UTC: its time
   * zone may not be UTC). Null when lag and age were both read.
   */
  readonly replicaLagUnknown: ReplicaLagUnknown | null;
  /**
   * How far ahead of UTC the row is dated, in milliseconds, when it is
   * (`dated_ahead`); null otherwise. A time zone offset keeps it constant;
   * a reader that stopped updating makes it shrink.
   */
  readonly replicaLagAheadMs: number | null;
}

export type ReplicaLagUnknown = 'unreadable' | 'dated_ahead';

export interface ReadOnlySnapshot {
  readonly executor: SqlExecutor;
  readonly evidence: ReadOnlyEvidence;
  /** Ends the transaction (nothing was written) and closes the connection. */
  close(): Promise<void>;
}

const READ_STATEMENT = /^\s*(\(\s*)?(select|with)\b/i;

/** Runs SELECTs on the snapshot's one connection; refuses anything else. */
export class ReadOnlySnapshotExecutor extends SqlExecutor {
  private connectionChecked: Promise<void> | null = null;

  /**
   * @param checked the session the snapshot's checks read: before the
   * export's first query, the connection must still be the one they ran on.
   */
  constructor(
    private readonly connection: mysql.PoolConnection,
    private readonly checked: SessionValues
  ) {
    super();
  }

  async execute<T>(
    sql: string,
    params?: Record<string, any>,
    options?: DbQueryOptions
  ): Promise<T[]> {
    if (!READ_STATEMENT.test(sql)) {
      throw new Error('The export snapshot runs only SELECT statements');
    }
    await this.sameConnection();
    return execSQLWithConnection<T>(
      sql,
      // A mysqljs connection: the shared helpers call only query() and
      // config.queryFormat on it, which mysqljs has as mysql2 does.
      { connection: this.connection as unknown as Mysql2PoolConnection },
      params,
      { ...options, wrappedConnection: undefined }
    );
  }

  async executeNativeQueriesInTransaction<T>(
    _executable: (connectionHolder: ConnectionWrapper<any>) => Promise<T>
  ): Promise<T> {
    throw new Error('The export snapshot cannot open a write transaction');
  }

  /** Checked once, before the first query; a refusal stays for every later one. */
  private sameConnection(): Promise<void> {
    if (!this.connectionChecked) {
      this.connectionChecked = (async () => {
        const [row] = await query(
          this.connection,
          'SELECT CONNECTION_ID() AS cid'
        );
        if (text(row?.cid) !== text(this.checked.connectionId)) {
          refuse(
            `The export connection changed under the transaction: ${raw(this.checked.connectionId)} at the checks, ${raw(row?.cid)} now`,
            this.checked
          );
        }
      })();
    }
    return this.connectionChecked;
  }
}

/**
 * This Aurora reader's lag behind the writer, from its newest row, with
 * that row's age: a lagging reader's row "might be outdated" (AWS), so a
 * small lag on an old row says little. The alias is not `lag`: LAG is a
 * reserved word since MySQL 8.0.2, and `AS lag` fails to parse.
 *
 * The age takes LAST_UPDATE_TIMESTAMP as UTC, against UTC_TIMESTAMP(6).
 * That relies on Aurora's time zone being UTC, its default unless the
 * cluster's time_zone parameter sets another; the snapshot's session is in
 * UTC too. Were the row in a zone ahead of UTC, it would look dated in the
 * future, which is read as an unknown lag; in a zone behind UTC, it would
 * only look older, and the check refuses rather than passes.
 */
export const REPLICA_LAG_SQL =
  'SELECT REPLICA_LAG_IN_MILLISECONDS AS lag_ms, TIMESTAMPDIFF(MICROSECOND, LAST_UPDATE_TIMESTAMP, UTC_TIMESTAMP(6)) / 1000 AS age_ms FROM information_schema.replica_host_status WHERE SERVER_ID = @@aurora_server_id ORDER BY LAST_UPDATE_TIMESTAMP DESC LIMIT 1';

/** A row dated this far ahead of the server's clock is not clock jitter. */
const FUTURE_ROW_TOLERANCE_MS = 1_000;

/**
 * How much younger than it is a row's age can read: a row dated up to
 * FUTURE_ROW_TOLERANCE_MS ahead reads as age 0, and a timestamp kept in
 * whole seconds can be rounded up to 0.5 s. A lag check adds this margin
 * to lag plus age.
 */
export const REPLICA_LAG_AGE_MARGIN_MS = FUTURE_ROW_TOLERANCE_MS + 500;

/**
 * The lag the row reports and its age in milliseconds. When either is
 * unknown, `unknown` says why and `error` gives the reason; the lag is
 * kept whenever the row has one, so a check can still hold it to the gap.
 */
export interface ReplicaLagReading {
  readonly lagMs: number | null;
  readonly ageMs: number | null;
  readonly error: string | null;
  readonly unknown: ReplicaLagUnknown | null;
  /** How far ahead of UTC the row is dated, when it is. */
  readonly aheadMs: number | null;
}

const logger = Logger.get('REPLICA_SNAPSHOT');

function unknownLag(
  error: string,
  unknown: ReplicaLagUnknown = 'unreadable',
  lagMs: number | null = null,
  aheadMs: number | null = null
): ReplicaLagReading {
  return { lagMs, ageMs: null, error, unknown, aheadMs };
}

/** Why the lag can't be read on this server: no row for it. */
export const NO_LAG_ROW =
  'information_schema.replica_host_status has no row for this server';
/** Why the lag can't be read on this server: its row has no lag. */
export const NULL_LAG = 'REPLICA_LAG_IN_MILLISECONDS is null';
/** Why the lag's age can't be read on this server: its row has no timestamp. */
export const NULL_LAG_TIMESTAMP =
  "LAST_UPDATE_TIMESTAMP is null: the row's age is unknown";

/**
 * Whether an unreadable lag is one a run may accept: the "can't read the
 * lag on this server" cases. That is a server that isn't Aurora (no table,
 * no variable: MySQL errors 1109 and 1193), or an Aurora reader with no row
 * for itself, a null lag or a null timestamp. A timeout, a refusal or any
 * other error can come from a reader falling behind, and is never one.
 */
export function isAcceptableUnreadableLag(error: string | null): boolean {
  return (
    error === 'ER_UNKNOWN_TABLE 1109' ||
    error === 'ER_UNKNOWN_SYSTEM_VARIABLE 1193' ||
    error === NO_LAG_ROW ||
    error === NULL_LAG ||
    error === NULL_LAG_TIMESTAMP
  );
}

/**
 * An error as its code and number only, e.g. `ER_UNKNOWN_TABLE 1109`. The
 * message stays out: a server's can name the user and host
 * ('user'@'host'), a connection error's the hostname (ENOTFOUND <host>).
 */
export function errorCode(error: unknown): string {
  const { code, errno, name } = (error ?? {}) as {
    code?: unknown;
    errno?: unknown;
    name?: unknown;
  };
  const id = code ?? name;
  const parts = [id, errno === id ? undefined : errno].filter(
    (it) => it !== undefined && it !== null && it !== ''
  );
  return parts.length ? parts.map(String).join(' ') : 'unknown error';
}

/**
 * Reads the lag on the snapshot's connection. A server that isn't Aurora
 * has neither the table nor the variable (MySQL errors 1109 and 1193); the
 * error is kept, never swallowed, so a parse error can't pass as "not
 * Aurora".
 */
export async function readReplicaLag(
  connection: Queryable,
  sql: string = REPLICA_LAG_SQL
): Promise<ReplicaLagReading> {
  let row: any;
  try {
    [row] = await query(connection, sql);
  } catch (error) {
    const code = errorCode(error);
    // The full message, which can name the host, goes to the log only.
    logger.warn(
      `[REPLICA LAG NOT READ] [${code}] ${String((error as Error)?.message ?? error)}`
    );
    return unknownLag(code);
  }
  if (row === undefined) {
    return unknownLag(NO_LAG_ROW);
  }
  if (row.lag_ms === null || row.lag_ms === undefined) {
    return unknownLag(NULL_LAG);
  }
  const lag = numberOrNull(row.lag_ms);
  if (lag === null || lag < 0) {
    return unknownLag(
      `REPLICA_LAG_IN_MILLISECONDS is ${String(row.lag_ms)}: not a lag`
    );
  }
  const age = numberOrNull(row.age_ms);
  if (age === null) {
    return unknownLag(NULL_LAG_TIMESTAMP, 'unreadable', lag);
  }
  if (age < -FUTURE_ROW_TOLERANCE_MS) {
    return unknownLag(
      `LAST_UPDATE_TIMESTAMP is ${-age} ms ahead of UTC_TIMESTAMP: not UTC, so the row's age is unknown`,
      'dated_ahead',
      lag,
      -age
    );
  }
  return {
    lagMs: lag,
    ageMs: Math.max(0, age),
    error: null,
    unknown: null,
    aheadMs: null
  };
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

type Queryable = Pick<mysql.Connection, 'query'>;

function query(connection: Queryable, sql: string): Promise<any[]> {
  return new Promise((resolve, reject) =>
    connection.query(sql, (error, rows) =>
      error ? reject(error) : resolve(rows as any[])
    )
  );
}

/**
 * A server flag as MySQL or a driver may give it: 1 or 0, '1' or '0',
 * 'ON' or 'OFF', true or false, or a Buffer holding one of those. Null
 * when it is missing or not one of them.
 */
export function flag(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (Buffer.isBuffer(value)) {
    if (value.length === 1 && (value[0] === 0 || value[0] === 1)) {
      return value[0] === 1;
    }
    return flag(value.toString('utf8'));
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (Number(value) === 1) return true;
    return Number(value) === 0 ? false : null;
  }
  const text = String(value).trim().toUpperCase();
  if (text === '1' || text === 'ON' || text === 'TRUE') return true;
  if (text === '0' || text === 'OFF' || text === 'FALSE') return false;
  return null;
}

/** A session value as text: a Buffer read as UTF-8, null when missing. */
function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
}

/** A value as the server gave it, with its JavaScript type, for the log. */
function raw(value: unknown): string {
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')} (Buffer)`;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  return `${JSON.stringify(typeof value === 'bigint' ? String(value) : value)} (${typeof value})`;
}

/** The session the export's transaction runs in, as read inside it. */
export interface SessionValues {
  /** The status flags of the reply to the in-transaction SET. */
  readonly serverStatus: unknown;
  readonly tz: unknown;
  readonly isolation: unknown;
  readonly tro: unknown;
  readonly ro: unknown;
  readonly iro: unknown;
  readonly connectionId: unknown;
}

/** The server's in-transaction flag in a reply's status (SERVER_STATUS_IN_TRANS). */
const SERVER_STATUS_IN_TRANS = 1;

const SESSION_SQL =
  'SELECT @@SESSION.time_zone AS tz, @@SESSION.transaction_isolation AS isolation, @@SESSION.transaction_read_only AS tro, @@GLOBAL.read_only AS ro, CONNECTION_ID() AS cid';

/** Read on its own: a server without it gives null, as before. */
const INNODB_READ_ONLY_SQL = 'SELECT @@GLOBAL.innodb_read_only AS iro';

function describeSession(values: SessionValues): string {
  return `[server_status ${raw(values.serverStatus)}] [time_zone ${raw(values.tz)}] [isolation ${raw(values.isolation)}] [transaction_read_only ${raw(values.tro)}] [read_only ${raw(values.ro)}] [innodb_read_only ${raw(values.iro)}] [connection ${raw(values.connectionId)}]`;
}

/** Refuses with `message` followed by the session's raw values, and logs them. */
function refuse(message: string, values: SessionValues): never {
  const described = describeSession(values);
  logger.warn(`[READ ONLY SNAPSHOT REFUSED] ${described}`);
  throw new ReplicaGuardError(`${message} ${described}`);
}

/** Reads the session back on the transaction's connection. */
async function readSession(
  connection: Queryable,
  serverStatus: unknown
): Promise<SessionValues> {
  const [row] = await query(connection, SESSION_SQL);
  let iro: unknown = null;
  try {
    const [innodbRow] = await query(connection, INNODB_READ_ONLY_SQL);
    iro = innodbRow?.iro;
  } catch {
    iro = null;
  }
  return {
    serverStatus,
    tz: row?.tz,
    isolation: row?.isolation,
    tro: row?.tro,
    ro: row?.ro,
    iro,
    connectionId: row?.cid
  };
}

/** Refuses unless the session is the replica's, in UTC, in REPEATABLE READ. */
function checkSession(session: SessionValues): void {
  // A reader endpoint can route to the writer when no reader is up: only
  // a server that is itself read-only is the replica.
  if (flag(session.ro) !== true && flag(session.iro) !== true) {
    refuse(
      'DB_HOST_READ is not a read-only server (read_only and innodb_read_only both off): the export runs only on the read replica',
      session
    );
  }
  // The in-transaction SET's reply must show a transaction open where it
  // ran. One that doesn't (the START went to another backend, the
  // transaction ended, or something in between answered the SET itself)
  // doesn't show the reads are in the snapshot, so the export refuses.
  if (
    typeof session.serverStatus !== 'number' ||
    (session.serverStatus & SERVER_STATUS_IN_TRANS) === 0
  ) {
    refuse(
      `The reply to the in-transaction SET doesn't show an open transaction: its status reads ${raw(session.serverStatus)}`,
      session
    );
  }
  if (text(session.tz) !== '+00:00') {
    refuse(
      `The export session's time_zone reads ${raw(session.tz)}, not '+00:00': its times would be read in another zone`,
      session
    );
  }
  if (text(session.isolation) !== 'REPEATABLE-READ') {
    refuse(
      `The export transaction's isolation reads ${raw(session.isolation)}, not REPEATABLE-READ`,
      session
    );
  }
  const connectionId = text(session.connectionId);
  if (connectionId === null || connectionId === '') {
    refuse("The export connection's id could not be read", session);
  }
}

/**
 * Opens one connection to the replica and starts the export's transaction:
 * UTC session time, REPEATABLE READ, READ ONLY, with a consistent snapshot,
 * so every read sees the database as it was at one moment.
 */
export async function openReadOnlySnapshot(
  target: ReplicaTarget,
  createPool: (config: mysql.PoolConfig) => mysql.Pool = mysql.createPool
): Promise<ReadOnlySnapshot> {
  const pool = createPool({
    connectionLimit: 1,
    connectTimeout: Time.seconds(30).toMillis(),
    acquireTimeout: Time.seconds(30).toMillis(),
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    charset: 'utf8mb4',
    // This pool is mysqljs, so it takes the caster without mysql2's
    // emulation of mysqljs defaults.
    typeCast: MysqljsCustomTypeCaster as unknown as mysql.TypeCast,
    ...mysqlSslConnectionOptions()
  });
  const endPool = () =>
    new Promise<void>((resolve) => pool.end(() => resolve()));
  let connection: mysql.PoolConnection;
  try {
    connection = await new Promise<mysql.PoolConnection>((resolve, reject) =>
      pool.getConnection((error, conn) =>
        error ? reject(error) : resolve(conn)
      )
    );
  } catch (error) {
    await endPool();
    throw error;
  }
  const release = async () => {
    try {
      await query(connection, 'ROLLBACK');
    } finally {
      connection.release();
      await endPool();
    }
  };
  try {
    // The isolation level applies to the next transaction, so it is set
    // before it starts; the transaction's own READ ONLY is in its START.
    await query(
      connection,
      'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ'
    );
    await query(
      connection,
      'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'
    );
    // Inside the transaction, on its own connection: a proxy in front of the
    // reader may not keep a SET made before it on the same backend. The
    // SET's reply shows whether a transaction is open where it ran, and the
    // session is then read back on that same connection.
    const setReply = (await query(
      connection,
      "SET SESSION time_zone = '+00:00'"
    )) as { serverStatus?: unknown } | undefined;
    const session = await readSession(connection, setReply?.serverStatus);
    checkSession(session);
    // The snapshot's moment on the server's clock (the session is in UTC).
    const [clock] = await query(
      connection,
      'SELECT ROUND(UNIX_TIMESTAMP(NOW(6)) * 1000) AS ms'
    );
    const snapshotMs = Number(clock?.ms);
    if (!Number.isSafeInteger(snapshotMs) || snapshotMs <= 0) {
      refuse(
        `The server's clock could not be read: ${raw(clock?.ms)}`,
        session
      );
    }
    const lag = await readReplicaLag(connection);
    logger.info(`[READ ONLY SNAPSHOT CHECKED] ${describeSession(session)}`);
    const evidence: ReadOnlyEvidence = {
      endpoint: 'reader',
      // Recorded, not a gate: the export can't write because its transaction
      // is READ ONLY in its START and its executor runs only SELECTs.
      transactionReadOnly: flag(session.tro) === true,
      serverReadOnly: flag(session.ro),
      innodbReadOnly: flag(session.iro),
      snapshotAt: new Date(snapshotMs).toISOString(),
      replicaLagMs: lag.lagMs,
      replicaLagAgeMs: lag.ageMs,
      replicaLagError: lag.error,
      replicaLagUnknown: lag.unknown,
      replicaLagAheadMs: lag.aheadMs
    };
    return {
      executor: new ReadOnlySnapshotExecutor(connection, session),
      evidence,
      close: release
    };
  } catch (error) {
    // A failed rollback or close must not hide why the snapshot was refused.
    await release().catch(() => undefined);
    throw error;
  }
}
