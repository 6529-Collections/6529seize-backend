import { Logger } from '@/logging';
import {
  errorCode,
  flag,
  isAcceptableUnreadableLag,
  NO_LAG_ROW,
  NULL_LAG,
  NULL_LAG_TIMESTAMP,
  openReadOnlySnapshot,
  ReadOnlySnapshotExecutor,
  readReplicaLag,
  REPLICA_LAG_SQL,
  ReplicaGuardError,
  replicaTarget
} from './replica-snapshot';

const ENV = {
  DB_HOST: 'primary-host',
  DB_HOST_READ: 'replica-host',
  DB_PORT: '3306',
  DB_USER_READ: 'reader',
  DB_PASS_READ: 'secret',
  DB_NAME: 'app'
};

describe('replicaTarget', () => {
  it('takes the read replica settings', () => {
    expect(replicaTarget(ENV)).toEqual({
      host: 'replica-host',
      port: 3306,
      user: 'reader',
      password: 'secret',
      database: 'app'
    });
  });

  it.each([
    [{ DB_HOST_READ: undefined }],
    [{ DB_HOST_READ: '  ' }],
    [{ DB_HOST_READ: 'primary-host' }],
    [{ DB_HOST_READ: 'Primary-Host ' }],
    [{ DB_HOST: undefined }],
    [{ DB_HOST: ' ' }],
    [{ DB_USER_READ: undefined }],
    [{ DB_PASS_READ: undefined }],
    [{ DB_PORT: 'x' }],
    [{ DB_NAME: undefined }]
  ])('refuses %j', (over) => {
    expect(() => replicaTarget({ ...ENV, ...over })).toThrow(ReplicaGuardError);
  });
});

/** The session a replica reads back by default: UTC, REPEATABLE-READ. */
const SESSION_DEFAULTS = {
  // The in-transaction SET's reply, as MySQL 8.0 gives it: in a
  // transaction (1), autocommit (2), a read-only transaction (0x2000).
  serverStatus: 8195,
  tz: '+00:00',
  isolation: 'REPEATABLE-READ',
  tro: 1,
  ro: 1,
  iro: 0,
  cid: 42
};

/**
 * A pool of one fake connection. The session read-back answers from
 * SESSION_DEFAULTS, overridden by `transaction_read_only` and
 * `innodb_read_only` answers and then by `session`; the later connection id
 * check answers `cidAgain` when given, else the same id.
 */
function fakePool(
  answers: Record<string, unknown[]> = {},
  session: Record<string, unknown> = {},
  cidAgain?: unknown
) {
  const statements: string[] = [];
  const values: Record<string, unknown> = {
    ...SESSION_DEFAULTS,
    ...((answers.transaction_read_only?.[0] as object) ?? {}),
    ...((answers.innodb_read_only?.[0] as object) ?? {}),
    ...session
  };
  const connection: any = {
    query: jest.fn((given: any, second: any, third?: any) => {
      const sql: string = typeof given === 'string' ? given : given.sql;
      const callback = typeof second === 'function' ? second : third;
      statements.push(sql);
      if (sql === "SET SESSION time_zone = '+00:00'") {
        return callback(null, { serverStatus: values.serverStatus });
      }
      if (sql.includes('@@SESSION.transaction_isolation')) {
        return callback(null, [values]);
      }
      if (sql === 'SELECT @@GLOBAL.innodb_read_only AS iro') {
        return values.iro === 'ERROR'
          ? callback(new Error('ER_UNKNOWN_SYSTEM_VARIABLE'))
          : callback(null, [{ iro: values.iro }]);
      }
      if (sql === 'SELECT CONNECTION_ID() AS cid') {
        return callback(null, [
          { cid: cidAgain === undefined ? values.cid : cidAgain }
        ]);
      }
      const key = Object.keys(answers).find((it) => sql.includes(it));
      callback(null, key ? answers[key] : []);
    }),
    // The driver's query helper sets its own formatter here.
    config: {},
    release: jest.fn()
  };
  const pool: any = {
    getConnection: (callback: any) => callback(null, connection),
    end: jest.fn((callback: any) => callback())
  };
  return { pool, connection, statements };
}

describe('openReadOnlySnapshot', () => {
  const target = replicaTarget(ENV);

  it('starts a UTC, read-only transaction with a consistent snapshot and checks it', async () => {
    const { pool, connection, statements } = fakePool({
      transaction_read_only: [{ tro: 1, ro: 1 }],
      innodb_read_only: [{ iro: 0 }],
      'UNIX_TIMESTAMP(NOW(6))': [{ ms: '1795478405123' }],
      replica_host_status: [{ lag_ms: 18.5, age_ms: '250.0000' }]
    });
    const createPool = jest.fn(() => pool);
    const snapshot = await openReadOnlySnapshot(target, createPool);
    expect(createPool).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'replica-host', connectionLimit: 1 })
    );
    // Only the isolation level is set before the transaction starts; the
    // time zone is set inside it, then the session is read back on the same
    // connection.
    expect(statements.slice(0, 5)).toEqual([
      'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ',
      'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY',
      "SET SESSION time_zone = '+00:00'",
      'SELECT @@SESSION.time_zone AS tz, @@SESSION.transaction_isolation AS isolation, @@SESSION.transaction_read_only AS tro, @@GLOBAL.read_only AS ro, CONNECTION_ID() AS cid',
      'SELECT @@GLOBAL.innodb_read_only AS iro'
    ]);
    expect(statements).not.toContain('SET SESSION TRANSACTION READ ONLY');
    // The connection is checked again just before the export's first query,
    // and only once.
    expect(statements).not.toContain('SELECT CONNECTION_ID() AS cid');
    await snapshot.executor.execute('select 1 as one');
    await snapshot.executor.execute('select 2 as two');
    expect(
      statements.filter((it) => it === 'SELECT CONNECTION_ID() AS cid')
    ).toHaveLength(1);
    expect(statements.indexOf('SELECT CONNECTION_ID() AS cid')).toBeLessThan(
      statements.indexOf('select 1 as one')
    );
    expect(snapshot.evidence).toEqual({
      endpoint: 'reader',
      transactionReadOnly: true,
      serverReadOnly: true,
      innodbReadOnly: false,
      snapshotAt: '2026-11-24T00:00:05.123Z',
      replicaLagMs: 18.5,
      replicaLagAgeMs: 250,
      replicaLagError: null,
      replicaLagUnknown: null,
      replicaLagAheadMs: null
    });
    // The hostname stays out of the evidence the manifest carries.
    expect(JSON.stringify(snapshot.evidence)).not.toContain('replica-host');
    expect(statements).toContain(REPLICA_LAG_SQL);
    // The reader's newest row, with its age against the UTC clock.
    expect(REPLICA_LAG_SQL).toBe(
      'SELECT REPLICA_LAG_IN_MILLISECONDS AS lag_ms, TIMESTAMPDIFF(MICROSECOND, LAST_UPDATE_TIMESTAMP, UTC_TIMESTAMP(6)) / 1000 AS age_ms FROM information_schema.replica_host_status WHERE SERVER_ID = @@aurora_server_id ORDER BY LAST_UPDATE_TIMESTAMP DESC LIMIT 1'
    );
    await snapshot.close();
    expect(statements[statements.length - 1]).toBe('ROLLBACK');
    expect(connection.release).toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalled();
  });

  it.each([
    [
      'no row for this server',
      undefined,
      'information_schema.replica_host_status has no row for this server'
    ],
    [
      'a null lag',
      [{ lag_ms: null, age_ms: 10 }],
      'REPLICA_LAG_IN_MILLISECONDS is null'
    ],
    [
      'a negative lag',
      [{ lag_ms: -1, age_ms: 10 }],
      'REPLICA_LAG_IN_MILLISECONDS is -1: not a lag'
    ],
    // The lag is kept when the row has one: only its age is unknown.
    [
      'a row without a timestamp',
      [{ lag_ms: 20, age_ms: null }],
      "LAST_UPDATE_TIMESTAMP is null: the row's age is unknown",
      'unreadable',
      20
    ],
    [
      'a row dated in the future',
      [{ lag_ms: 20, age_ms: '-5000.0000' }],
      "LAST_UPDATE_TIMESTAMP is 5000 ms ahead of UTC_TIMESTAMP: not UTC, so the row's age is unknown",
      'dated_ahead',
      20
    ],
    // The server's code and number only: its message can name user and host.
    ['a table it cannot read', 'error', 'ER_UNKNOWN_TABLE 1109']
  ])(
    'records the lag as unknown with %s, and why',
    async (
      _name,
      answer,
      why,
      unknown = 'unreadable',
      lagMs: number | null = null
    ) => {
      const { pool, connection } = fakePool({
        transaction_read_only: [{ tro: 1, ro: 1 }],
        innodb_read_only: [{ iro: 0 }],
        'UNIX_TIMESTAMP(NOW(6))': [{ ms: 1795478405000 }],
        ...(Array.isArray(answer) ? { replica_host_status: answer } : {})
      });
      if (answer === 'error') {
        const query = connection.query;
        connection.query = jest.fn((sql: string, callback: any) =>
          sql.includes('replica_host_status')
            ? callback(
                Object.assign(new Error('ER_UNKNOWN_TABLE: Unknown table'), {
                  code: 'ER_UNKNOWN_TABLE',
                  errno: 1109,
                  sqlMessage:
                    "Unknown table 'REPLICA_HOST_STATUS' in information_schema"
                })
              )
            : query(sql, callback)
        );
      }
      const snapshot = await openReadOnlySnapshot(target, () => pool);
      expect(snapshot.evidence.replicaLagMs).toBe(lagMs);
      expect(snapshot.evidence.replicaLagAgeMs).toBeNull();
      expect(snapshot.evidence.replicaLagError).toBe(why);
      expect(snapshot.evidence.replicaLagUnknown).toBe(unknown);
      // How far ahead the row is dated, when it is: what Tuesday bounds.
      expect(snapshot.evidence.replicaLagAheadMs).toBe(
        unknown === 'dated_ahead' ? 5000 : null
      );
      expect(snapshot.evidence.snapshotAt).toBe('2026-11-24T00:00:05.000Z');
    }
  );

  it.each([
    [
      'a server refusal naming user and host',
      Object.assign(
        new Error(
          "ER_ACCESS_DENIED_ERROR: Access denied for user 'reader'@'192.0.2.10'"
        ),
        {
          code: 'ER_ACCESS_DENIED_ERROR',
          errno: 1045,
          sqlMessage: "Access denied for user 'reader'@'192.0.2.10'"
        }
      ),
      'ER_ACCESS_DENIED_ERROR 1045'
    ],
    [
      'a lookup naming the host',
      Object.assign(new Error('getaddrinfo ENOTFOUND reader.example.invalid'), {
        code: 'ENOTFOUND',
        errno: -3008,
        hostname: 'reader.example.invalid'
      }),
      'ENOTFOUND -3008'
    ],
    [
      'a code repeated as errno',
      Object.assign(new Error('connect ECONNREFUSED 192.0.2.10:3306'), {
        code: 'ECONNREFUSED',
        errno: 'ECONNREFUSED'
      }),
      'ECONNREFUSED'
    ],
    ['an error with no code', new Error('reader.example.invalid'), 'Error'],
    [
      'a bare string naming the host',
      'lost reader.example.invalid',
      'unknown error'
    ]
  ])('keeps only the code and number of %s', async (_name, error, code) => {
    expect(errorCode(error)).toBe(code);
    const connection = {
      query: jest.fn((_sql: string, callback: any) => callback(error, null))
    };
    const reading = await readReplicaLag(connection as never);
    expect(reading).toEqual({
      lagMs: null,
      ageMs: null,
      error: code,
      unknown: 'unreadable',
      aheadMs: null
    });
    expect(JSON.stringify(reading)).not.toMatch(
      /reader\.example|192\.0\.2\.10|'reader'/
    );
  });

  it.each([
    ['an old row', { lag_ms: 20, age_ms: '360000.0000' }, 20, 360_000],
    ['clock jitter', { lag_ms: 20, age_ms: -300 }, 20, 0],
    ['a fresh row', { lag_ms: '7', age_ms: 0 }, 7, 0]
  ])(
    'reads the lag and the age of its row: %s',
    async (_name, row, lagMs, ageMs) => {
      const connection = {
        query: jest.fn((_sql: string, callback: any) => callback(null, [row]))
      };
      await expect(readReplicaLag(connection as never)).resolves.toEqual({
        lagMs,
        ageMs,
        error: null,
        unknown: null,
        aheadMs: null
      });
    }
  );

  it('takes an Aurora reader (innodb_read_only) as read-only', async () => {
    const { pool } = fakePool({
      transaction_read_only: [{ tro: 1, ro: 0 }],
      innodb_read_only: [{ iro: 1 }],
      'UNIX_TIMESTAMP(NOW(6))': [{ ms: 1795478405000 }]
    });
    const snapshot = await openReadOnlySnapshot(target, () => pool);
    expect(snapshot.evidence.innodbReadOnly).toBe(true);
  });

  it('refuses a server that is not read-only: a reader endpoint routed to the writer', async () => {
    const { pool, connection } = fakePool({
      transaction_read_only: [{ tro: 1, ro: 0 }],
      innodb_read_only: [{ iro: 0 }],
      'UNIX_TIMESTAMP(NOW(6))': [{ ms: 1795478405000 }]
    });
    await expect(openReadOnlySnapshot(target, () => pool)).rejects.toThrow(
      /^DB_HOST_READ is not a read-only server/
    );
    expect(connection.release).toHaveBeenCalled();
  });

  it('keeps the refusal when the rollback also fails', async () => {
    const { pool, connection } = fakePool({
      transaction_read_only: [{ tro: 0, ro: 0 }],
      innodb_read_only: [{ iro: 0 }]
    });
    const query = connection.query;
    connection.query = jest.fn((sql: string, callback: any) =>
      sql === 'ROLLBACK'
        ? callback(new Error('connection lost'))
        : query(sql, callback)
    );
    await expect(openReadOnlySnapshot(target, () => pool)).rejects.toThrow(
      /^DB_HOST_READ is not a read-only server/
    );
    expect(connection.release).toHaveBeenCalled();
  });

  it('refuses and closes a writable server whose transaction is not read-only either', async () => {
    const { pool, connection } = fakePool({
      transaction_read_only: [{ tro: 0, ro: 0 }],
      innodb_read_only: [{ iro: 0 }]
    });
    await expect(openReadOnlySnapshot(target, () => pool)).rejects.toThrow(
      /^DB_HOST_READ is not a read-only server/
    );
    expect(connection.release).toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalled();
  });

  describe('behind a proxy that may not keep a session SET', () => {
    const CLOCK = { 'UNIX_TIMESTAMP(NOW(6))': [{ ms: 1795478405000 }] };
    let info: jest.SpyInstance;
    let warn: jest.SpyInstance;
    beforeEach(() => {
      info = jest.spyOn(Logger.prototype, 'info');
      warn = jest.spyOn(Logger.prototype, 'warn');
    });
    afterEach(() => {
      info.mockRestore();
      warn.mockRestore();
    });

    it('goes on when the transaction mode reads 0 on a read-only server, and logs the raw values', async () => {
      const { pool } = fakePool(CLOCK, { tro: 0, ro: 1, iro: 0 });
      const snapshot = await openReadOnlySnapshot(target, () => pool);
      expect(snapshot.evidence.transactionReadOnly).toBe(false);
      expect(snapshot.evidence.serverReadOnly).toBe(true);
      const lines = info.mock.calls
        .map(([it]) => String(it))
        .filter((it) => it.startsWith('[READ ONLY SNAPSHOT CHECKED]'));
      expect(lines).toHaveLength(1);
      const [line] = lines;
      expect(line).toBe(
        '[READ ONLY SNAPSHOT CHECKED] [server_status 8195 (number)] [time_zone "+00:00" (string)] [isolation "REPEATABLE-READ" (string)] [transaction_read_only 0 (number)] [read_only 1 (number)] [innodb_read_only 0 (number)] [connection 42 (number)]'
      );
      expect(line).not.toContain('replica-host');
      await snapshot.close();
    });

    it('goes on with an Aurora reader (innodb_read_only) whose transaction mode reads 0', async () => {
      const { pool } = fakePool(CLOCK, { tro: 0, ro: 0, iro: 1 });
      const snapshot = await openReadOnlySnapshot(target, () => pool);
      expect(snapshot.evidence.innodbReadOnly).toBe(true);
      expect(snapshot.evidence.transactionReadOnly).toBe(false);
    });

    it.each([
      ['a Buffer', Buffer.from([1]), Buffer.from([1])],
      ["'ON'", 'ON', 'ON'],
      ["'1'", '1', '1']
    ])('reads flags given as %s', async (_name, tro, ro) => {
      const { pool } = fakePool(CLOCK, { tro, ro, iro: 'OFF' });
      const snapshot = await openReadOnlySnapshot(target, () => pool);
      expect(snapshot.evidence.transactionReadOnly).toBe(true);
      expect(snapshot.evidence.serverReadOnly).toBe(true);
      expect(snapshot.evidence.innodbReadOnly).toBe(false);
    });

    it('takes a SET reply with only the in-transaction and autocommit flags (3)', async () => {
      const { pool } = fakePool(CLOCK, { serverStatus: 3 });
      await expect(
        openReadOnlySnapshot(target, () => pool)
      ).resolves.toBeDefined();
    });

    it('takes a time zone and isolation given as Buffers', async () => {
      const { pool } = fakePool(CLOCK, {
        tz: Buffer.from('+00:00'),
        isolation: Buffer.from('REPEATABLE-READ')
      });
      await expect(
        openReadOnlySnapshot(target, () => pool)
      ).resolves.toBeDefined();
    });

    it.each([
      ['another zone', { tz: '-05:00' }, /time_zone reads "-05:00" \(string\)/],
      ["the server's zone", { tz: 'SYSTEM' }, /time_zone reads "SYSTEM"/],
      ['no zone', { tz: undefined }, /time_zone reads undefined/],
      [
        'another isolation',
        { isolation: 'READ-COMMITTED' },
        /isolation reads "READ-COMMITTED" \(string\), not REPEATABLE-READ/
      ],
      ['no connection id', { cid: null }, /connection's id could not be read/],
      [
        'a SET reply without the in-transaction flag',
        { serverStatus: 2 },
        /^The reply to the in-transaction SET doesn't show an open transaction: its status reads 2 \(number\)/
      ],
      [
        'a SET reply without a status',
        { serverStatus: undefined },
        /^The reply to the in-transaction SET doesn't show an open transaction: its status reads undefined/
      ],
      [
        'a writable server',
        { tro: 0, ro: 0, iro: 0 },
        /^DB_HOST_READ is not a read-only server/
      ],
      [
        'unreadable server flags',
        { ro: 'maybe', iro: null },
        /^DB_HOST_READ is not a read-only server/
      ]
    ])(
      'refuses %s, logs the raw values and closes',
      async (_name, session, message) => {
        const { pool, connection, statements } = fakePool(CLOCK, session);
        await expect(openReadOnlySnapshot(target, () => pool)).rejects.toThrow(
          message
        );
        await expect(
          openReadOnlySnapshot(target, () => fakePool(CLOCK, session).pool)
        ).rejects.toThrow(ReplicaGuardError);
        const refused = warn.mock.calls
          .map(([it]) => String(it))
          .filter((it) => it.startsWith('[READ ONLY SNAPSHOT REFUSED]'));
        expect(refused.length).toBeGreaterThan(0);
        expect(refused[0]).toContain('[time_zone ');
        expect(refused[0]).toContain('[connection ');
        expect(refused[0]).not.toContain('replica-host');
        expect(statements[statements.length - 1]).toBe('ROLLBACK');
        expect(connection.release).toHaveBeenCalled();
      }
    );

    it("refuses the export's first query, and every later one, when the connection changed", async () => {
      const { pool, statements } = fakePool(CLOCK, {}, 43);
      const snapshot = await openReadOnlySnapshot(target, () => pool);
      await expect(
        snapshot.executor.execute('select 1 as one')
      ).rejects.toThrow(
        /connection changed under the transaction: 42 \(number\) at the checks, 43 \(number\) now \[server_status/
      );
      await expect(
        snapshot.executor.execute('select 2 as two')
      ).rejects.toThrow(ReplicaGuardError);
      expect(statements).not.toContain('select 1 as one');
      expect(statements).not.toContain('select 2 as two');
      await snapshot.close();
    });

    it('takes the same connection id given as a number and as a string', async () => {
      const { pool } = fakePool(CLOCK, { cid: 42 }, '42');
      const snapshot = await openReadOnlySnapshot(target, () => pool);
      await expect(
        snapshot.executor.execute('select 1 as one')
      ).resolves.toBeDefined();
    });

    it("refuses a clock it can't read, with the session's values", async () => {
      const { pool, connection } = fakePool({}, {});
      await expect(openReadOnlySnapshot(target, () => pool)).rejects.toThrow(
        /^The server's clock could not be read: undefined \[server_status 8195 \(number\)\]/
      );
      expect(connection.release).toHaveBeenCalled();
    });

    it('takes innodb_read_only as unknown when it cannot be read', async () => {
      const { pool } = fakePool(CLOCK, { ro: 1, iro: 'ERROR' });
      const snapshot = await openReadOnlySnapshot(target, () => pool);
      expect(snapshot.evidence.innodbReadOnly).toBeNull();
      const { pool: writable } = fakePool(CLOCK, { ro: 0, iro: 'ERROR' });
      await expect(
        openReadOnlySnapshot(target, () => writable)
      ).rejects.toThrow(/^DB_HOST_READ is not a read-only server/);
    });

    it('puts the raw values in every refusal, after its own text', async () => {
      const { pool } = fakePool(CLOCK, { tro: 0, ro: 0, iro: 0 });
      await expect(openReadOnlySnapshot(target, () => pool)).rejects.toThrow(
        'DB_HOST_READ is not a read-only server (read_only and innodb_read_only both off): the export runs only on the read replica [server_status 8195 (number)] [time_zone "+00:00" (string)] [isolation "REPEATABLE-READ" (string)] [transaction_read_only 0 (number)] [read_only 0 (number)] [innodb_read_only 0 (number)] [connection 42 (number)]'
      );
    });
  });
});

describe('flag', () => {
  it.each([
    [1, true],
    [0, false],
    ['1', true],
    ['0', false],
    ['ON', true],
    ['off', false],
    [true, true],
    [false, false],
    [Buffer.from([1]), true],
    [Buffer.from([0]), false],
    [Buffer.from('ON'), true],
    [null, null],
    [undefined, null],
    [2, null],
    ['maybe', null]
  ])('reads %p as %p', (value, expected) => {
    expect(flag(value)).toBe(expected);
  });
});

describe('ReadOnlySnapshotExecutor', () => {
  it.each([
    'insert into t values (1)',
    'update t set a = 1',
    'delete from t',
    'set autocommit = 1',
    'commit'
  ])('refuses %s', async (sql) => {
    const executor = new ReadOnlySnapshotExecutor({} as never, {} as never);
    await expect(executor.execute(sql)).rejects.toThrow(/only SELECT/);
  });

  it('refuses to open a write transaction', async () => {
    const executor = new ReadOnlySnapshotExecutor({} as never, {} as never);
    await expect(
      executor.executeNativeQueriesInTransaction(async () => 1)
    ).rejects.toThrow(/write transaction/);
  });
});

describe('isAcceptableUnreadableLag', () => {
  it.each([
    ['ER_UNKNOWN_TABLE 1109', true],
    ['ER_UNKNOWN_SYSTEM_VARIABLE 1193', true],
    [NO_LAG_ROW, true],
    [NULL_LAG, true],
    [NULL_LAG_TIMESTAMP, true],
    // A reader falling behind can time out or be refused: never accepted.
    ['PROTOCOL_SEQUENCE_TIMEOUT', false],
    ['ER_TABLEACCESS_DENIED_ERROR 1142', false],
    ['ER_PARSE_ERROR 1064', false],
    ['REPLICA_LAG_IN_MILLISECONDS is -1: not a lag', false],
    [null, false]
  ])('reads %j as acceptable: %j', (error, acceptable) => {
    expect(isAcceptableUnreadableLag(error)).toBe(acceptable);
  });
});
