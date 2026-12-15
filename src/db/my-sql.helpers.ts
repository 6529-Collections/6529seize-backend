import { AsyncResource } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  budgetOf,
  ConnectionWrapper,
  SqlTransactionOptions
} from '../sql-executor';
import type { PoolConnection } from 'mysql2';
import { Time } from '../time';
import { Logger } from '../logging';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import { SqlOperationTiming } from '@/db/sql-operation-timing';
import {
  closeAfterCommitScope,
  openAfterCommitScope,
  runBeforeCommitChecks,
  runAfterCommitCallbacks
} from '@/db/after-commit';
import {
  isLegacyCompetitionGetFacadeScope,
  LEGACY_GET_BOOLEAN_FIELDS
} from '@/competitions/legacy-competition-get-facade';
import {
  executeBudgetedSqlTransaction,
  withSqlBudgetQueryOptions,
  SqlExecutionBudgetExceededError
} from '@/db/sql-execution-budget';
import {
  captureProxyPinScope,
  markProxySessionPinned,
  oversizedStatementBytes,
  ProxyPinPool,
  ProxyPinScopeRef,
  releaseOrRetireProxySession,
  retireProxySession,
  sqlFingerprint
} from '@/db/proxy-session-pinning';
import {
  assertNamedParametersBindable,
  formatNamedParameters
} from '@/db/sql-named-parameters';
import {
  mysqljsTypeCast,
  mysqljsWriteResult,
  TypeCastFunction,
  withMysqljsErrorCode
} from '@/db/mysql-driver-compat';

const logger = Logger.get('MYSQL_HELPERS');

const BigIntToNumberCaster: TypeCastFunction = function castField(field, next) {
  if (field.type === 'LONGLONG') {
    const text = field.string();

    if (text === null) return null;

    const num = Number(text);

    if (num > Number.MAX_SAFE_INTEGER || num < Number.MIN_SAFE_INTEGER) {
      return BigInt(text);
    }
    return num;
  }
  return next();
};

const TinyIntToBooleanCaster: TypeCastFunction = function castField(
  field,
  next
) {
  if (field.type === 'TINY') {
    const value = field.string();
    if (value === null) {
      return null;
    }

    const res = Number(value);
    return !!res;
  }

  return next();
};

// The pools never set supportBigNumbers, dateStrings or a time zone.
const MysqljsDefaultTypeCaster = mysqljsTypeCast();

export const CustomTypeCaster: TypeCastFunction = (field, next) =>
  TinyIntToBooleanCaster(field, () =>
    BigIntToNumberCaster(field, () => MysqljsDefaultTypeCaster(field, next))
  );

/**
 * CustomTypeCaster for a connection that is itself mysqljs (`mysql`): the
 * same two conversions, then mysqljs's own defaults, so no emulation step.
 * Only dbDumpsDaily's replica snapshot still runs on mysqljs.
 */
export const MysqljsCustomTypeCaster: TypeCastFunction = (field, next) =>
  TinyIntToBooleanCaster(field, () => BigIntToNumberCaster(field, next));

const LegacyCompetitionGetTypeCaster: TypeCastFunction = (field, next) => {
  if (LEGACY_GET_BOOLEAN_FIELDS.has(field.name)) {
    const value = field.string();
    return value === null ? null : value === '1' || value === 'true';
  }
  return CustomTypeCaster(field, next);
};

type PrivateQueryFamily =
  | 'e2ee messaging'
  | 'artwork documentation'
  | 'market depth'
  | 'content moderation'
  | 'CMS agent'
  | 'competition authorization'
  | 'membership runtime'
  | 'signed records';

function privateQueryFamily(sql: string): PrivateQueryFamily | null {
  // Encrypted-messaging rows carry ciphertext, KeyPackages, welcomes and
  // notify hints; neither statements nor bound values may reach logs.
  if (/\be2ee_[a-z_]+\b/i.test(sql)) {
    return 'e2ee messaging';
  }
  // Signed records and their log carry people's settings (whom they mute or
  // block) and private entries; the head keys name them too.
  if (/\bsigned_record_[a-z_]+\b/i.test(sql)) {
    return 'signed records';
  }
  if (
    /\bcompetition_(?:entry_content_versions|signature_nonces|commands)\b/i.test(
      sql
    )
  ) {
    return 'competition authorization';
  }
  if (
    /\b(?:content_moderation_[a-z_]+|abusiveness_detection_results)\b/i.test(
      sql
    )
  ) {
    return 'content moderation';
  }
  if (/\bartwork_documentation_[a-z_]+\b/i.test(sql)) {
    return 'artwork documentation';
  }
  if (/\bmarket_depth_[a-z_]+\b/i.test(sql)) {
    return 'market depth';
  }
  if (/\bprofile_cms_agent_(?:grants|proposals|events)\b/i.test(sql)) {
    return 'CMS agent';
  }
  if (
    /\bmembership_(?:refresh_runs|refresh_targets|runtime_checkpoints|runtime_fixture_control|source_states|source_jobs|group_versions|publications|generation_members)\b/i.test(
      sql
    )
  ) {
    return 'membership runtime';
  }
  return null;
}

function describeQuery(sql: string, params?: Record<string, unknown>): string {
  // Every private family, so a new one can't leak SQL or params into the
  // slow-query log by missing a branch here.
  const family = privateQueryFamily(sql);
  if (family) return `[private ${family} query]`;
  const normalized = sql.replace('\n', ' ');
  if (!params) return normalized;
  return `${normalized} with params ${JSON.stringify(params)}`;
}

function privateQueryError(
  original: unknown,
  family: PrivateQueryFamily
): Error {
  // Budget errors already have fixed diagnostics and carry transaction authority
  // outcomes that callers must retain, including an ambiguous COMMIT.
  if (original instanceof SqlExecutionBudgetExceededError) return original;
  const sanitized = new Error(`Private ${family} database operation failed`);
  if (
    family === 'membership runtime' &&
    original &&
    typeof original === 'object' &&
    (('errno' in original && original.errno === 3572) ||
      ('code' in original && original.code === 'ER_LOCK_NOWAIT'))
  ) {
    // mysql's symbol table can label MySQL 8 NOWAIT as unknown. Preserve only
    // this known numeric condition, never arbitrary driver fields or SQL text.
    Object.assign(sanitized, { code: 'ER_LOCK_NOWAIT', errno: 3572 });
    return sanitized;
  }
  if (original && typeof original === 'object' && 'code' in original) {
    const code = original.code;
    if (typeof code === 'string' && /^(ER_|PROTOCOL_)[A-Z0-9_]+$/.test(code)) {
      Object.assign(sanitized, { code });
    }
  }
  return sanitized;
}

export async function execNativeTransactionally<T>(
  executable: (connectionWrapper: ConnectionWrapper<any>) => Promise<T>,
  connection: PoolConnection,
  options?: SqlTransactionOptions
): Promise<T> {
  const budget = budgetOf(options);
  if (budget) {
    let accepted = false;
    try {
      return await execBudgetedNativeTransactionally(
        executable,
        () => {
          accepted = true;
          return Promise.resolve(connection);
        },
        budget
      );
    } finally {
      if (!accepted) connection.release();
    }
  }
  let committed: { result: T; afterCommit: (() => unknown)[] };
  try {
    if (options?.isolationLevel) {
      await beginIsolatedTransaction(connection, options);
    } else {
      // Preserve the existing lifecycle for legacy callers. Membership always
      // opts into the awaited BEGIN/rollback path; changing all legacy callers
      // requires its own compatibility validation and deployment inventory.
      // mysqljs sent an error without a callback to the connection's 'error'
      // listener; mysql2 would throw it, so it is ignored here instead.
      connection.beginTransaction(ignoreError);
    }
    openAfterCommitScope(connection);
    const result = await executable({ connection: connection });
    runBeforeCommitChecks(connection);
    await new Promise<void>((resolve, reject) => {
      connection.commit((err: unknown) => {
        if (err) {
          reject(withMysqljsErrorCode(err, connection));
        } else {
          resolve();
        }
      });
    });
    committed = { result, afterCommit: closeAfterCommitScope(connection) };
  } catch (e) {
    closeAfterCommitScope(connection);
    if (options?.isolationLevel) {
      await new Promise<void>((resolve) =>
        connection.rollback(() => resolve())
      );
    } else {
      connection.rollback(ignoreError);
    }
    throw e;
  } finally {
    // A statement in this transaction may have pinned the proxy session.
    releaseOrRetireProxySession(connection, 'TRANSACTION');
  }
  // Cache invalidations and similar effects must not see the transaction
  // before other readers can: run them only after COMMIT, never on rollback.
  await runAfterCommitCallbacks(committed.afterCommit);
  return committed.result;
}

export async function execBudgetedNativeTransactionally<T>(
  executable: (connection: ConnectionWrapper<PoolConnection>) => Promise<T>,
  acquire: () => Promise<PoolConnection>,
  budget: NonNullable<SqlTransactionOptions['executionBudget']>
): Promise<T> {
  let scoped: object | undefined;
  let result: T;
  try {
    result = await executeBudgetedSqlTransaction(
      async () => {
        const connection = await acquire();
        return {
          handle: connection,
          physical: connection,
          release: () => releaseOrRetireProxySession(connection, 'TRANSACTION'),
          // Budget session variables pin the RDS Proxy session; retire it
          // instead of restoring the variables and returning it to the pool.
          retire: () =>
            retireProxySession(connection, 'TRANSACTION', {
              reason: 'session_settings'
            })
        };
      },
      budget,
      async (handle) => {
        scoped = handle;
        openAfterCommitScope(handle);
        const work = await executable({
          connection: handle as PoolConnection
        });
        runBeforeCommitChecks(handle);
        return work;
      }
    );
  } catch (e) {
    if (scoped) closeAfterCommitScope(scoped);
    throw e;
  }
  // Resolving means the COMMIT was acknowledged (see the budget executor).
  await runAfterCommitCallbacks(scoped ? closeAfterCommitScope(scoped) : []);
  return result;
}

async function beginIsolatedTransaction(
  connection: PoolConnection,
  options: SqlTransactionOptions
): Promise<void> {
  if (
    options.isolationLevel !== 'REPEATABLE READ' &&
    options.isolationLevel !== 'READ COMMITTED'
  ) {
    throw new Error('Unsupported explicit transaction isolation');
  }
  // SET TRANSACTION applies to the next transaction only, avoiding pooled
  // connection session-setting leaks into unrelated legacy requests.
  await new Promise<void>((resolve, reject) => {
    connection.query(
      `SET TRANSACTION ISOLATION LEVEL ${options.isolationLevel}`,
      (error) =>
        error ? reject(withMysqljsErrorCode(error, connection)) : resolve()
    );
  });
  await new Promise<void>((resolve, reject) => {
    connection.beginTransaction((error) =>
      error ? reject(withMysqljsErrorCode(error, connection)) : resolve()
    );
  });
}

function ignoreError(): void {
  // See the callers.
}

/** Times the whole API operation, including a pool wait before SQL is sent. */
export async function execSQLWithConnection<T>(
  sql: string,
  source:
    | { connection: PoolConnection }
    | { pool: DbPoolName; acquire: () => Promise<PoolConnection> },
  params?: Record<string, unknown>,
  options?: DbQueryOptions
): Promise<T[]> {
  const supplied = 'connection' in source;
  const timing = new SqlOperationTiming(
    supplied ? 'supplied' : source.pool,
    () => describeQuery(sql, params)
  );
  let outcome: 'completed' | 'failed' = 'failed';
  try {
    const connection = supplied ? source.connection : await source.acquire();
    if (!supplied) timing.acquired();
    const result = await execSQLWithParams<T>(
      sql,
      connection,
      !supplied,
      params,
      options,
      timing
    );
    outcome = 'completed';
    return result;
  } finally {
    timing.finish(outcome);
  }
}

export async function execSQLWithParams<T>(
  sql: string,
  connection: PoolConnection,
  closeConnection: boolean,
  params?: Record<string, any>,
  options?: DbQueryOptions,
  timing?: SqlOperationTiming
): Promise<T[]> {
  // Check parameter values before the driver formats the statement: a throw
  // from queryFormat would skip onResult and keep a borrowed connection.
  try {
    assertNamedParametersBindable(sql, params);
  } catch (error) {
    settleProxySession({
      connection,
      sql,
      statementBytes: null,
      privateFamily: null,
      closeConnection,
      pool: timing?.pool,
      pinScope: captureProxyPinScope()
    });
    throw error;
  }
  return withSqlBudgetQueryOptions(
    connection,
    options,
    () =>
      new Promise((resolve, reject) => {
        // mysql2 formats synchronously inside query(), so this measures this
        // statement's final SQL before any other statement can reuse the hook.
        let measured = false;
        let statementBytes: number | null = null;
        // The driver invokes onResult in the socket's async context, not this
        // request's; capture the request's pin scope now.
        const pinScope = captureProxyPinScope();
        // mysql2 shares this config across the pool, so another connection's
        // statement can call the hook too; it does so only after setting its
        // own. mysql2 passes [] when a statement has no values: format nothing.
        connection.config.queryFormat = function (query, values) {
          const formatted =
            values && !Array.isArray(values)
              ? prepareStatement(query, values)
              : query;
          if (!measured) {
            measured = true;
            statementBytes = oversizedStatementBytes(formatted);
          }
          return formatted;
        };
        const timer = Time.now();
        timing?.queryStarted();
        const onResult = (driverError: unknown, result: unknown) => {
          timing?.queryFinished(!!driverError);
          const err = withMysqljsErrorCode(driverError, connection);
          // Private records and membership authority tokens must stay out of
          // infrastructure logs. Bulk inserts can embed values directly in SQL,
          // so hide both statements and parameters for these table families.
          const privateFamily = privateQueryFamily(sql);
          const queryDescription = describeQuery(sql, params);
          const queryTook = timer.diffFromNow();
          if (!timing && queryTook.gt(Time.seconds(1))) {
            logger.warn(
              `SQL query took ${queryTook.toMillis()} ms to execute: ${queryDescription}`
            );
          }
          settleProxySession({
            connection,
            sql,
            // mysql2 always formats through queryFormat; the template fallback
            // only covers drivers that skip it and cannot see bound values.
            statementBytes: measured
              ? statementBytes
              : oversizedStatementBytes(sql),
            privateFamily,
            closeConnection,
            pool: timing?.pool,
            pinScope
          });
          if (err) {
            let description: string;
            if (err instanceof SqlExecutionBudgetExceededError)
              description = `${err.code} phase=${err.phase} commit=${err.commitOutcome}`;
            else if (privateFamily)
              description = `Database error executing private ${privateFamily} query`;
            else {
              let message = 'Unknown database error';
              if (err instanceof Error) message = err.toString();
              else if (typeof err === 'string') message = err;
              description = `Error "${message}" executing SQL query ${queryDescription}\n`;
            }
            logger.error(description);
            reject(privateFamily ? privateQueryError(err, privateFamily) : err);
          } else {
            resolve(
              Object.values(
                JSON.parse(JSON.stringify(mysqljsWriteResult(result)))
              )
            );
          }
        };
        // mysql sockets can outlive a Lambda invocation. Bind both logging and
        // operational contexts at registration, not the socket's callback context.
        connection.query(
          {
            sql,
            values: params,
            // Field parsing runs on pooled sockets before onResult. Capture
            // this query's conversion mode instead of reading the socket scope.
            typeCast: isLegacyCompetitionGetFacadeScope()
              ? LegacyCompetitionGetTypeCaster
              : CustomTypeCaster
          },
          options?.bindInvocationContext
            ? AsyncResource.bind(onResult)
            : onResult
        );
      })
  );
}

/**
 * An oversized statement pins the proxy session even when it fails. A
 * connection borrowed for this statement is retired now; a caller-owned or
 * transaction connection is retired when its owner releases it.
 */
function settleProxySession({
  connection,
  sql,
  statementBytes,
  privateFamily,
  closeConnection,
  pool,
  pinScope
}: {
  connection: PoolConnection;
  sql: string;
  statementBytes: number | null;
  privateFamily: PrivateQueryFamily | null;
  closeConnection: boolean;
  pool: DbPoolName | 'supplied' | undefined;
  pinScope: ProxyPinScopeRef | null;
}): void {
  if (statementBytes !== null) {
    markProxySessionPinned(connection, {
      reason: 'oversized_statement',
      fingerprint: privateFamily
        ? privateFingerprint(privateFamily, sql)
        : sqlFingerprint(sql),
      statementBytes
    });
  }
  if (closeConnection) {
    const label: ProxyPinPool = pool === DbPoolName.READ ? 'READ' : 'WRITE';
    releaseOrRetireProxySession(connection, label, pinScope);
  }
}

/**
 * Private families never log statement text. A short hash of the scrubbed
 * template (no literals, no bound values) still tells query shapes apart.
 */
function privateFingerprint(family: PrivateQueryFamily, sql: string): string {
  const shape = createHash('sha256')
    .update(sqlFingerprint(sql))
    .digest('hex')
    .slice(0, 8);
  return `[private ${family} query #${shape}]`;
}

function prepareStatement(query: string, values: Record<string, any>) {
  return formatNamedParameters(query, values);
}
