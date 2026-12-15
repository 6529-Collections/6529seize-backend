import { performance } from 'node:perf_hooks';
import fc from 'fast-check';
import { Logger } from '@/logging';
import {
  logSlowMarketDepthWrite,
  MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE,
  MARKET_DEPTH_SLOW_WRITE_MESSAGE,
  MarketDepthLockContext,
  marketDepthLockErrorCode,
  marketDepthSqlShape,
  MarketDepthWriteTimer,
  withMarketDepthLockDiagnostics
} from './market-depth-lock-diagnostics';

const CONTEXT: MarketDepthLockContext = {
  operation: 'append_events',
  source: 'opensea-rest',
  contract: '0x1234567890abcdef1234567890abcdef12345678',
  collection_slug: 'project-a',
  rows: 3
};

function lockTimeout(): Error {
  return Object.assign(new Error('Lock wait timeout exceeded'), {
    code: 'ER_LOCK_WAIT_TIMEOUT',
    errno: 1205
  });
}

type Rows = Record<string, unknown>[];

function fakeLockTables(overrides: Record<string, Rows | Error> = {}) {
  const tables: Record<string, Rows | Error> = {
    INNODB_TRX: [
      {
        trx_id: '4242',
        thread_id: 17,
        state: 'RUNNING',
        operation_state: null,
        isolation: 'REPEATABLE READ',
        age_s: 61,
        wait_s: null,
        tables_locked: '1',
        lock_structs: '3',
        rows_locked: '1000',
        rows_modified: 0,
        query: null
      }
    ],
    events_statements_current: [
      {
        thread_id: 17,
        digest:
          "DELETE FROM `market_depth_events` WHERE `event_id` IN ( 'e1' , 'e2' )",
        running: 0
      }
    ],
    data_lock_waits: [
      {
        waiting_trx_id: '4243',
        blocking_trx_id: '4242',
        waiting_thread_id: 18,
        blocking_thread_id: 17,
        table_name: 'market_depth_events',
        index_name: 'PRIMARY',
        lock_type: 'RECORD',
        waiting_mode: 'S',
        blocking_mode: 'X,REC_NOT_GAP'
      }
    ],
    'performance_schema.data_locks l': [
      {
        trx_id: 4242,
        table_name: 'market_depth_events',
        index_name: 'PRIMARY',
        lock_type: 'RECORD',
        lock_mode: 'X,REC_NOT_GAP',
        lock_status: 'GRANTED',
        locks: '1000'
      }
    ],
    ...overrides
  };
  return jest.fn(async (sql: string, _params?: Record<string, unknown>) => {
    const table = Object.keys(tables).find((name) => sql.includes(name));
    const rows = table === undefined ? [] : tables[table];
    if (rows instanceof Error) throw rows;
    return rows;
  });
}

describe('marketDepthLockErrorCode', () => {
  it('finds lock errors by code, errno or cause', () => {
    expect(marketDepthLockErrorCode(lockTimeout())).toBe(
      'ER_LOCK_WAIT_TIMEOUT'
    );
    expect(marketDepthLockErrorCode({ errno: 1213 })).toBe('ER_LOCK_DEADLOCK');
    expect(
      marketDepthLockErrorCode(
        Object.assign(new Error('budget'), {
          cause: Object.assign(new Error('work'), { cause: lockTimeout() })
        })
      )
    ).toBe('ER_LOCK_WAIT_TIMEOUT');
  });

  it('ignores other errors and unreadable values', () => {
    expect(marketDepthLockErrorCode(new Error('boom'))).toBeNull();
    expect(marketDepthLockErrorCode({ code: 'ER_DUP_ENTRY' })).toBeNull();
    expect(marketDepthLockErrorCode(null)).toBeNull();
    const hostile = {
      get code(): string {
        throw new Error('getter');
      }
    };
    expect(marketDepthLockErrorCode(hostile)).toBeNull();
  });
});

describe('marketDepthSqlShape', () => {
  it('keeps the statement shape without literal values', () => {
    expect(
      marketDepthSqlShape(`DELETE FROM market_depth_events
        WHERE event_id IN ('a\\'b', "c") AND contract=0xAbC123 AND n>=42.5`)
    ).toBe(
      'DELETE FROM market_depth_events WHERE event_id IN (?, ?) AND contract=? AND n>=?'
    );
    expect(marketDepthSqlShape(`SELECT ${'x, '.repeat(500)}1`)).toHaveLength(
      300
    );
    expect(marketDepthSqlShape('  ')).toBeNull();
    expect(marketDepthSqlShape(null)).toBeNull();
  });

  it('hides a quoted value that MySQL cut off before its closing quote', () => {
    expect(
      marketDepthSqlShape(
        `INSERT INTO market_depth_events (event_id, raw) VALUES ('e1', '{"maker":"0xabc`
      )
    ).toBe('INSERT INTO market_depth_events (event_id, raw) VALUES (?, ?');
    expect(marketDepthSqlShape(`SELECT "a\\`)).toBe('SELECT ?');
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{8,40}$/),
        fc.constantFrom("'", '"'),
        fc.integer({ min: 0, max: 900 }),
        (value, quote, padding) => {
          // Escaped as the MySQL client escapes interpolated strings.
          const payload = `{"payload":"${value}`.replace(/["'\\]/g, '\\$&');
          const truncated = `INSERT INTO t (a, raw) VALUES (${'1, '.repeat(
            padding
          )}${quote}${payload}`;
          expect(marketDepthSqlShape(truncated)).not.toContain(value);
        }
      )
    );
  });

  it('never logs a quoted value', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9]{8,40}$/), (value) => {
        const shape = marketDepthSqlShape(
          `SELECT * FROM t WHERE a='${value}' AND b="${value}"`
        );
        expect(shape).not.toContain(value);
      })
    );
  });
});

describe('withMarketDepthLockDiagnostics', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest
      .spyOn(Logger.get('MARKET_DEPTH_LOCKS'), 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => warn.mockRestore());

  it('returns the result without reading lock tables', async () => {
    const query = fakeLockTables();
    await expect(
      withMarketDepthLockDiagnostics(CONTEXT, query, async () => 'done')
    ).resolves.toBe('done');
    expect(query).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('rethrows other errors without reading lock tables', async () => {
    const query = fakeLockTables();
    const failure = new Error('boom');
    await expect(
      withMarketDepthLockDiagnostics(CONTEXT, query, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    expect(query).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs open transactions, waits and locks, then rethrows the lock error', async () => {
    const query = fakeLockTables();
    const failure = lockTimeout();
    await expect(
      withMarketDepthLockDiagnostics(CONTEXT, query, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    expect(query.mock.calls[1][1]).toEqual({ threadIds: [17] });
    expect(query.mock.calls[3][1]).toEqual({ trxIds: ['4242'] });
    expect(warn).toHaveBeenCalledWith(MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE, {
      ...CONTEXT,
      mysql_code: 'ER_LOCK_WAIT_TIMEOUT',
      elapsed_ms: expect.any(Number),
      snapshot_ms: expect.any(Number),
      transactions: [
        {
          trx_id: '4242',
          thread_id: 17,
          state: 'RUNNING',
          operation_state: null,
          isolation: 'REPEATABLE READ',
          age_s: 61,
          wait_s: null,
          tables_locked: 1,
          lock_structs: 3,
          rows_locked: 1000,
          rows_modified: 0,
          query: null,
          last_statement:
            'DELETE FROM `market_depth_events` WHERE `event_id` IN ( ? , ? )',
          last_statement_running: false
        }
      ],
      lock_waits: [
        {
          waiting_trx_id: '4243',
          blocking_trx_id: '4242',
          waiting_thread_id: 18,
          blocking_thread_id: 17,
          table_name: 'market_depth_events',
          index_name: 'PRIMARY',
          lock_type: 'RECORD',
          waiting_mode: 'S',
          blocking_mode: 'X,REC_NOT_GAP'
        }
      ],
      locks: [
        {
          trx_id: '4242',
          table_name: 'market_depth_events',
          index_name: 'PRIMARY',
          lock_type: 'RECORD',
          lock_mode: 'X,REC_NOT_GAP',
          lock_status: 'GRANTED',
          locks: 1000
        }
      ],
      unavailable: {}
    });
  });

  it('logs what it could read when a lock table is unavailable', async () => {
    const denied = Object.assign(new Error('denied'), {
      code: 'ER_TABLEACCESS_DENIED_ERROR'
    });
    const query = fakeLockTables({
      events_statements_current: denied,
      data_lock_waits: denied,
      'performance_schema.data_locks l': denied
    });
    await expect(
      withMarketDepthLockDiagnostics(
        { operation: 'purge_events', contract: CONTEXT.contract, rows: 11 },
        query,
        async () => {
          throw Object.assign(new Error('timeout'), { errno: 1205 });
        }
      )
    ).rejects.toMatchObject({ errno: 1205 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toMatchObject({
      operation: 'purge_events',
      rows: 11,
      transactions: [{ trx_id: '4242', last_statement: null }],
      lock_waits: [],
      locks: [],
      unavailable: {
        statements: 'ER_TABLEACCESS_DENIED_ERROR',
        lock_waits: 'ER_TABLEACCESS_DENIED_ERROR',
        locks: 'ER_TABLEACCESS_DENIED_ERROR'
      }
    });
  });

  it('logs later failures in the cooldown without another snapshot', async () => {
    const query = fakeLockTables();
    for (let i = 0; i < 3; i++) {
      await expect(
        withMarketDepthLockDiagnostics(CONTEXT, query, async () => {
          throw lockTimeout();
        })
      ).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
    }
    expect(query).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0][1]).toHaveProperty('transactions');
    for (const [, logged] of warn.mock.calls.slice(1)) {
      expect(logged).toEqual({
        ...CONTEXT,
        mysql_code: 'ER_LOCK_WAIT_TIMEOUT',
        elapsed_ms: expect.any(Number),
        snapshot_skipped: 'cooldown'
      });
    }
  });

  it('skips the snapshot when the caller has too little time left', async () => {
    const query = fakeLockTables();
    await expect(
      withMarketDepthLockDiagnostics(
        CONTEXT,
        query,
        async () => {
          throw lockTimeout();
        },
        { deadlineMonotonicMillis: performance.now() + 1000 }
      )
    ).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(query).not.toHaveBeenCalled();
    expect(warn.mock.calls[0][1]).toMatchObject({
      operation: 'append_events',
      snapshot_skipped: 'budget'
    });
  });

  it('adds where the write was waiting to the failure', async () => {
    const query = fakeLockTables();
    await expect(
      withMarketDepthLockDiagnostics(
        CONTEXT,
        query,
        async () => {
          throw lockTimeout();
        },
        { detail: () => ({ phase: 'cursor', phase_ms: { cursor: 3001 } }) }
      )
    ).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(warn.mock.calls[0][1]).toMatchObject({
      ...CONTEXT,
      phase: 'cursor',
      phase_ms: { cursor: 3001 },
      mysql_code: 'ER_LOCK_WAIT_TIMEOUT'
    });
  });

  it('still logs the failure when the detail cannot be read', async () => {
    const query = fakeLockTables();
    await expect(
      withMarketDepthLockDiagnostics(
        CONTEXT,
        query,
        async () => {
          throw lockTimeout();
        },
        {
          detail: () => {
            throw new Error('detail');
          }
        }
      )
    ).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(warn.mock.calls[0][1]).toMatchObject({
      operation: 'append_events',
      mysql_code: 'ER_LOCK_WAIT_TIMEOUT'
    });
  });

  it('skips per-transaction reads when no transaction is open', async () => {
    const query = fakeLockTables({ INNODB_TRX: [] });
    await expect(
      withMarketDepthLockDiagnostics(CONTEXT, query, async () => {
        throw lockTimeout();
      })
    ).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(query).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][1]).toMatchObject({
      transactions: [],
      locks: [],
      unavailable: {}
    });
  });
});

describe('MarketDepthWriteTimer', () => {
  let now: jest.SpyInstance;
  let clock: number;
  let info: jest.SpyInstance;

  beforeEach(() => {
    clock = 1_000;
    now = jest.spyOn(performance, 'now').mockImplementation(() => clock);
    info = jest
      .spyOn(Logger.get('MARKET_DEPTH_LOCKS'), 'info')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    now.mockRestore();
    info.mockRestore();
  });

  it('adds up time per phase, including the one still running', () => {
    const timer = new MarketDepthWriteTimer();
    timer.phase('cursor');
    clock += 40;
    timer.phase('events');
    clock += 1_200;
    timer.phase('cursor');
    clock += 10;
    expect(timer.currentPhase).toBe('cursor');
    expect(timer.timings()).toEqual({
      started_at: expect.any(String),
      total_ms: 1_250,
      phase_ms: { cursor: 50, events: 1_200 }
    });
  });

  it('logs only writes long enough to make another writer wait', () => {
    const timer = new MarketDepthWriteTimer();
    timer.phase('delete');
    clock += 999;
    logSlowMarketDepthWrite(CONTEXT, timer, 'committed');
    expect(info).not.toHaveBeenCalled();
    clock += 1;
    logSlowMarketDepthWrite(CONTEXT, timer, 'error');
    expect(info).toHaveBeenCalledWith(MARKET_DEPTH_SLOW_WRITE_MESSAGE, {
      ...CONTEXT,
      outcome: 'error',
      phase: 'delete',
      started_at: expect.any(String),
      total_ms: 1_000,
      phase_ms: { delete: 1_000 }
    });
  });
});
