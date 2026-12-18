import fc from 'fast-check';
import { PageSortDirection } from '@/api/page-request';
import { COMPETITION_VOTE_HISTORY_TABLE } from '@/constants';
import { DbPoolName } from '@/db-query.options';
import {
  DROP_LOG_TYPES,
  ProfileActivityLogType
} from '@/entities/IProfileActivityLog';
import { SqlExecutor } from '@/sql-executor';
import {
  forgetWaveLogIndex,
  isMissingHintedIndex,
  resetWaveLogIndexUsable,
  waveLogIndexUsable,
  waveLogsByTypeSql
} from './wave-log-index';

const MINUTE = 60_000;
const visible = [
  { column_name: 'additional_data_2', is_visible: 'YES' },
  { column_name: 'type', is_visible: 'YES' },
  { column_name: 'created_at', is_visible: 'YES' }
];

function executorReturning(...results: (unknown[] | Error)[]) {
  const execute = jest.fn(async () => {
    const next = results.shift();
    if (next instanceof Error) throw next;
    return next ?? [];
  });
  return { db: { execute } as unknown as SqlExecutor, execute };
}

describe('waveLogIndexUsable', () => {
  beforeEach(() => resetWaveLogIndexUsable());
  afterAll(() => resetWaveLogIndexUsable());

  it('remembers a usable index and looks for it on the read pool', async () => {
    const { db, execute } = executorReturning(visible);
    await expect(waveLogIndexUsable(db, 0)).resolves.toBe(true);
    await expect(waveLogIndexUsable(db, 60 * MINUTE)).resolves.toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('information_schema.statistics'),
      {
        table: 'profile_activity_logs',
        index: 'idx_pal_wave_type_created_at'
      },
      { forcePool: DbPoolName.READ }
    );
  });

  it('looks for a missing index again after a minute', async () => {
    const { db, execute } = executorReturning([], visible);
    await expect(waveLogIndexUsable(db, 0)).resolves.toBe(false);
    await expect(waveLogIndexUsable(db, MINUTE - 1)).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(waveLogIndexUsable(db, MINUTE)).resolves.toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('counts a failed check as not usable and never fails the caller', async () => {
    const { db, execute } = executorReturning(new Error('down'), visible);
    await expect(waveLogIndexUsable(db, 0)).resolves.toBe(false);
    await expect(waveLogIndexUsable(db, MINUTE)).resolves.toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'an invisible index',
      [visible[0], visible[1], { ...visible[2], is_visible: 'NO' }]
    ],
    ['other columns', [visible[1], visible[0], visible[2]]],
    ['a shorter index', [visible[0], visible[1]]]
  ])('does not use %s', async (_name, rows) => {
    const { db } = executorReturning(rows);
    await expect(waveLogIndexUsable(db, 0)).resolves.toBe(false);
  });

  it('shares one check between concurrent callers', async () => {
    const { db, execute } = executorReturning(visible);
    await expect(
      Promise.all([waveLogIndexUsable(db, 0), waveLogIndexUsable(db, 0)])
    ).resolves.toEqual([true, true]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('drops the answer of a check that a forget overtook', async () => {
    let answer: (rows: unknown[]) => void = () => undefined;
    const execute = jest
      .fn()
      .mockReturnValueOnce(
        new Promise<unknown[]>((resolve) => {
          answer = resolve;
        })
      )
      .mockResolvedValue(visible);
    const db = { execute } as unknown as SqlExecutor;

    const overtaken = waveLogIndexUsable(db, 0);
    forgetWaveLogIndex(1);
    answer(visible);

    await expect(overtaken).resolves.toBe(false);
    await expect(waveLogIndexUsable(db, 2)).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(waveLogIndexUsable(db, MINUTE + 1)).resolves.toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('looks again a minute after the index was forgotten', async () => {
    const { db, execute } = executorReturning(visible, visible);
    await expect(waveLogIndexUsable(db, 0)).resolves.toBe(true);
    forgetWaveLogIndex(10 * MINUTE);
    await expect(waveLogIndexUsable(db, 10 * MINUTE + 1)).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(waveLogIndexUsable(db, 11 * MINUTE)).resolves.toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe('isMissingHintedIndex', () => {
  it('recognises only the missing-key error', () => {
    expect(isMissingHintedIndex({ code: 'ER_KEY_DOES_NOT_EXITS' })).toBe(true);
    expect(isMissingHintedIndex({ code: 'ER_QUERY_TIMEOUT' })).toBe(false);
    expect(isMissingHintedIndex(new Error('other'))).toBe(false);
    expect(isMissingHintedIndex(null)).toBe(false);
  });
});

describe('waveLogsByTypeSql', () => {
  const page = {
    wave_id: 'wave-1',
    offset: 40,
    limit: 20,
    sort_direction: PageSortDirection.DESC
  };
  const occurrences = (sql: string, part: string) => sql.split(part).length - 1;

  it('reads each distinct type through an index and pages the merged rows', () => {
    const { sql, params } = waveLogsByTypeSql(
      {
        ...page,
        log_types: [
          ProfileActivityLogType.DROP_CREATED,
          ProfileActivityLogType.DROP_VOTE_EDIT,
          ProfileActivityLogType.DROP_CLAPPED,
          ProfileActivityLogType.DROP_CREATED
        ]
      },
      5000
    );
    expect(sql).toContain('/*+ MAX_EXECUTION_TIME(5000) */');
    expect(occurrences(sql, 'force index (idx_pal_wave_type_created_at)')).toBe(
      2
    );
    expect(occurrences(sql, `from ${COMPETITION_VOTE_HISTORY_TABLE} h`)).toBe(
      1
    );
    expect(sql).toContain('where h.activity_wave_id = :wave_id');
    expect(sql).toContain(
      'order by h.activity_created_at DESC, h.sequence DESC'
    );
    expect(sql).toContain('order by created_at DESC, id DESC');
    expect(occurrences(sql, 'limit :branch_limit')).toBe(3);
    expect(sql).toMatch(
      /order by created_at DESC, activity_source DESC,\s+activity_sequence DESC, id DESC\s+limit :limit offset :offset/
    );
    expect(params).toEqual({
      wave_id: 'wave-1',
      limit: 20,
      offset: 40,
      branch_limit: 60,
      log_type_0: ProfileActivityLogType.DROP_CREATED,
      log_type_2: ProfileActivityLogType.DROP_CLAPPED
    });
  });

  it('returns only the log columns, oldest first on request', () => {
    const { sql } = waveLogsByTypeSql(
      {
        ...page,
        sort_direction: PageSortDirection.ASC,
        log_types: [ProfileActivityLogType.DROP_COMMENT]
      },
      5000
    );
    expect(sql).toMatch(
      /^select \/\*\+ MAX_EXECUTION_TIME\(5000\) \*\/ id, profile_id, target_id, contents, type, proxy_id, created_at, additional_data_1, additional_data_2, competition_id from \(/
    );
    expect(sql).not.toContain('DESC');
    expect(sql).not.toContain(COMPETITION_VOTE_HISTORY_TABLE);
    expect(sql).not.toContain('union all');
  });

  it('builds one bound branch per distinct type for any request', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...DROP_LOG_TYPES), {
          minLength: 1,
          maxLength: 8
        }),
        fc.nat(1_000_000),
        fc.integer({ min: 1, max: 100 }),
        (logTypes, offset, limit) => {
          const { sql, params } = waveLogsByTypeSql(
            { ...page, offset, limit, log_types: logTypes },
            5000
          );
          const distinct = new Set(logTypes);
          const logTableTypes = Array.from(distinct).filter(
            (type) => type !== ProfileActivityLogType.DROP_VOTE_EDIT
          );
          expect(occurrences(sql, 'union all')).toBe(distinct.size - 1);
          expect(occurrences(sql, 'limit :branch_limit')).toBe(distinct.size);
          expect(params.branch_limit).toBe(offset + limit);
          const bound = Object.keys(params).filter((key) =>
            key.startsWith('log_type_')
          );
          expect(
            bound
              .map((key) => params[key])
              .sort((a, b) => String(a).localeCompare(String(b)))
          ).toEqual([...logTableTypes].sort((a, b) => a.localeCompare(b)));
          for (const key of bound) expect(sql).toContain(`type = :${key}`);
        }
      )
    );
  });
});
