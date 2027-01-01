import 'reflect-metadata';
import { getMetadataArgsStorage } from 'typeorm';
import {
  ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH,
  ActivityEventEntity
} from '@/entities/IActivityEvent';
import {
  IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH,
  IdentitySubscriptionEntity
} from '@/entities/IIdentitySubscription';

type RunSql = (sql: string, params?: unknown[]) => Promise<unknown>;

const { widenWaveIdColumns, WAVE_ID_COLUMNS } =
  require('../../migrations/20261212190000-widen-wave-id-columns.js') as {
    widenWaveIdColumns: (
      db: { runSql: RunSql },
      sleep: (delay: number) => Promise<void>,
      now?: () => number
    ) => Promise<void>;
    WAVE_ID_COLUMNS: { table: string; column: string; length: number }[];
  };

interface LiveColumn {
  data_type: string;
  max_length: number | string;
  charset: string | null;
  collation_name: string | null;
  is_nullable: string;
  column_default: string | null;
  column_comment: string;
  extra: string;
}

const varchar = (
  max_length: number | string,
  overrides: Partial<LiveColumn> = {}
): LiveColumn => ({
  data_type: 'varchar',
  max_length,
  charset: 'utf8mb4',
  collation_name: 'utf8mb4_0900_ai_ci',
  is_nullable: 'NO',
  column_default: null,
  column_comment: '',
  extra: '',
  ...overrides
});

/** A database whose two tables have these `target_id` columns. */
function aDb(
  columns: Record<string, LiveColumn | null>,
  failFirstAlter?: Error
) {
  let alters = 0;
  const runSql = jest.fn<ReturnType<RunSql>, Parameters<RunSql>>(
    async (sql, params) => {
      if (sql.includes('information_schema.columns')) {
        const live = columns[String(params?.[0])];
        return live ? [live] : [];
      }
      if (sql.startsWith('SELECT @@SESSION')) {
        return [{ lock_wait_timeout: '31536000' }];
      }
      if (sql.startsWith('ALTER TABLE') && ++alters === 1 && failFirstAlter) {
        throw failFirstAlter;
      }
      return [];
    }
  );
  const statements = () =>
    runSql.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => !sql.includes('information_schema'));
  return { runSql, statements };
}

const sleep = jest.fn(async () => undefined);

const entityLength = (
  entity: typeof ActivityEventEntity | typeof IdentitySubscriptionEntity
) =>
  getMetadataArgsStorage()
    .filterColumns(entity)
    .find((column) => column.propertyName === 'target_id')?.options.length;

describe('wave id column widening migration', () => {
  beforeEach(() => sleep.mockClear());

  it('widens each column to the width its entity declares', () => {
    expect(WAVE_ID_COLUMNS).toEqual([
      {
        table: 'identity_subscriptions',
        column: 'target_id',
        length: IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH
      },
      {
        table: 'activity_events',
        column: 'target_id',
        length: ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH
      }
    ]);
    expect(IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH).toBe(100);
    expect(ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH).toBe(100);
    expect(entityLength(IdentitySubscriptionEntity)).toBe(100);
    expect(entityLength(ActivityEventEntity)).toBe(100);
  });

  it('copies each table at 50 to 100, keeping its character set, collation and NOT NULL, smaller table first', async () => {
    const { runSql, statements } = aDb({
      identity_subscriptions: varchar(50),
      activity_events: varchar('50', {
        charset: 'utf8mb3',
        collation_name: 'utf8mb3_bin'
      })
    });

    await widenWaveIdColumns({ runSql }, sleep);

    expect(statements()).toEqual([
      'SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout',
      'SET SESSION lock_wait_timeout = 3',
      'ALTER TABLE identity_subscriptions MODIFY COLUMN target_id VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL, ALGORITHM=COPY, LOCK=SHARED',
      'ALTER TABLE activity_events MODIFY COLUMN target_id VARCHAR(100) CHARACTER SET utf8mb3 COLLATE utf8mb3_bin NOT NULL, ALGORITHM=COPY, LOCK=SHARED',
      'SET SESSION lock_wait_timeout = ?'
    ]);
    expect(runSql).toHaveBeenLastCalledWith(
      'SET SESSION lock_wait_timeout = ?',
      [31536000]
    );
    expect(sleep).not.toHaveBeenCalled();
  });

  it('changes nothing once both are wide, as when db-migrate runs it after the sync', async () => {
    const { runSql, statements } = aDb({
      identity_subscriptions: varchar(100),
      activity_events: varchar('100')
    });
    await widenWaveIdColumns({ runSql }, sleep);
    expect(statements()).toEqual([]);
  });

  it('checks even a 100-character column before altering the other table', async () => {
    const { runSql, statements } = aDb({
      identity_subscriptions: varchar(50),
      activity_events: varchar(100, { data_type: 'char' })
    });
    await expect(widenWaveIdColumns({ runSql }, sleep)).rejects.toThrow(
      'Unexpected column definition for activity_events.target_id'
    );
    expect(statements()).toEqual([]);
  });

  it('leaves a missing table to the sync, which creates it at full width', async () => {
    const { runSql, statements } = aDb({
      identity_subscriptions: null,
      activity_events: varchar(50)
    });
    await widenWaveIdColumns({ runSql }, sleep);
    expect(statements().filter((sql) => sql.startsWith('ALTER TABLE'))).toEqual(
      [expect.stringMatching(/^ALTER TABLE activity_events /)]
    );
  });

  it('retries a metadata lock timeout, then restores the session timeout', async () => {
    const lockTimeout = Object.assign(new Error('Lock wait timeout exceeded'), {
      code: 'ER_LOCK_WAIT_TIMEOUT'
    });
    const { runSql, statements } = aDb(
      { identity_subscriptions: varchar(50), activity_events: varchar(100) },
      lockTimeout
    );
    await widenWaveIdColumns({ runSql }, sleep);
    const alters = statements().filter((sql) => sql.startsWith('ALTER'));
    expect(alters).toHaveLength(2);
    expect(alters[0]).toBe(alters[1]);
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(runSql).toHaveBeenLastCalledWith(
      'SET SESSION lock_wait_timeout = ?',
      [31536000]
    );
  });

  it('stops on a lock timeout at the end of a copy, without copying again', async () => {
    const lockTimeout = Object.assign(new Error('Lock wait timeout exceeded'), {
      code: 'ER_LOCK_WAIT_TIMEOUT'
    });
    const { runSql, statements } = aDb(
      { identity_subscriptions: varchar(50), activity_events: varchar(50) },
      lockTimeout
    );
    // The first ALTER copies for a minute before its lock wait runs out.
    let clock = 0;
    const now = () => {
      const time = clock;
      clock += 60_000;
      return time;
    };
    await expect(widenWaveIdColumns({ runSql }, sleep, now)).rejects.toThrow(
      'Lock wait timeout exceeded'
    );
    expect(statements().filter((sql) => sql.startsWith('ALTER'))).toHaveLength(
      1
    );
    expect(sleep).not.toHaveBeenCalled();
    expect(runSql).toHaveBeenLastCalledWith(
      'SET SESSION lock_wait_timeout = ?',
      [31536000]
    );
  });

  it('stops before any change on a column wider than its entity declares', async () => {
    const { runSql, statements } = aDb({
      identity_subscriptions: varchar(50),
      activity_events: varchar(255)
    });
    await expect(widenWaveIdColumns({ runSql }, sleep)).rejects.toThrow(
      'activity_events.target_id is wider than 100'
    );
    expect(statements()).toEqual([]);
  });

  it('stops on any other error, restoring the session timeout', async () => {
    const { runSql } = aDb(
      { identity_subscriptions: varchar(50), activity_events: varchar(50) },
      Object.assign(new Error('The table is full'), {
        code: 'ER_RECORD_FILE_FULL'
      })
    );
    await expect(widenWaveIdColumns({ runSql }, sleep)).rejects.toThrow(
      'The table is full'
    );
    expect(sleep).not.toHaveBeenCalled();
    expect(runSql).toHaveBeenLastCalledWith(
      'SET SESSION lock_wait_timeout = ?',
      [31536000]
    );
  });

  it.each([
    ['nullable', { is_nullable: 'YES' }],
    ['with a default', { column_default: '' }],
    ['of another type', { data_type: 'char' }],
    ['with an odd collation name', { collation_name: 'utf8mb4; DROP' }],
    ['generated or invisible', { extra: 'INVISIBLE' }]
  ])(
    'refuses a column that is %s before any change',
    async (_name, overrides) => {
      const { runSql, statements } = aDb({
        identity_subscriptions: varchar(50, overrides),
        activity_events: varchar(50)
      });
      await expect(widenWaveIdColumns({ runSql }, sleep)).rejects.toThrow(
        'Unexpected column definition for identity_subscriptions.target_id'
      );
      expect(statements()).toEqual([]);
    }
  );
});
