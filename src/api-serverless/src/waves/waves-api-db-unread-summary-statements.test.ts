import { DbQueryOptions } from '@/db-query.options';
import { PROXY_PIN_STATEMENT_BYTES } from '@/db/proxy-session-pinning';
import { formatNamedParameters } from '@/db/sql-named-parameters';
import { SqlExecutor } from '@/sql-executor';
import { readWaveUnreadSummaryCache } from './wave-unread-cache';
import { UNREAD_COUNT_WAVES_PER_STATEMENT, WavesApiDb } from './waves.api.db';

jest.mock('./wave-unread-cache', () => ({
  readWaveUnreadSummaryCache: jest.fn(),
  withInFlightWaveUnreadSummaryCacheMiss: jest.fn(
    async ({ getValue }: { getValue: () => Promise<unknown> }) =>
      await getValue()
  ),
  writeWaveUnreadSummaryCache: jest.fn()
}));

type Params = Record<string, unknown>;

interface Statement {
  readonly sql: string;
  readonly params: Params;
  readonly options?: DbQueryOptions;
  /** As the driver sends it, values inlined. */
  readonly formatted: string;
}

interface Position {
  readonly latestReadTimestamp: number;
  readonly collapsed?: boolean;
}

const reader = '10000000-0000-4000-8000-000000000001';
const uuid = (i: number) =>
  `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const isReadPositionRead = (sql: string) =>
  sql.includes('AS chat_replies_collapsed');

/**
 * A recording executor: read positions come from `positions`, and each
 * counted wave reports its position's timestamp as its count so results can
 * be traced back to the branch that produced them.
 */
function recordingRepo(positions: Record<string, Position>) {
  const statements: Statement[] = [];
  let active = 0;
  let maxActive = 0;
  const execute = jest.fn(
    async (sql: string, params: Params, options?: DbQueryOptions) => {
      statements.push({
        sql,
        params,
        options,
        formatted: formatNamedParameters(sql, params)
      });
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      if (isReadPositionRead(sql)) {
        return (params.waveIds as string[])
          .filter((waveId) => positions[waveId])
          .map((waveId) => ({
            wave_id: waveId,
            latest_read_timestamp: String(
              positions[waveId].latestReadTimestamp
            ),
            chat_replies_collapsed: positions[waveId].collapsed ? 1 : 0
          }));
      }
      return Object.keys(params)
        .filter((key) => key.startsWith('waveId'))
        .map((key) => {
          const waveId = params[key] as string;
          return {
            wave_id: waveId,
            unread_drops_count: String(positions[waveId].latestReadTimestamp),
            first_unread_drop_serial_no: null
          };
        });
    }
  );
  const repo = new WavesApiDb(() => ({ execute }) as unknown as SqlExecutor);
  return { repo, statements, maxActive: () => maxActive };
}

function countStatements(statements: Statement[]): Statement[] {
  return statements.filter(({ sql }) => !isReadPositionRead(sql));
}

function branchesOf(sql: string): string[] {
  return sql.split('\nUNION ALL\n');
}

describe('WavesApiDb unread summary statements', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(readWaveUnreadSummaryCache)
      .mockImplementation(async (_identityId: string, waveIds: string[]) => ({
        cachedByWaveId: {},
        uncachedWaveIds: waveIds,
        cacheKeysByWaveId: {},
        versionedKeysByWaveId: {}
      }));
  });

  it('reads the read positions first, then counts from each one as a constant', async () => {
    const { repo, statements } = recordingRepo({
      [uuid(1)]: { latestReadTimestamp: 1700000000001 },
      [uuid(2)]: { latestReadTimestamp: 1700000000002, collapsed: true }
    });

    await expect(
      repo.findIdentityUnreadDropsSummaryByWaveId(
        { identityId: reader, waveIds: [uuid(1), uuid(2), uuid(3)] },
        {}
      )
    ).resolves.toEqual({
      [uuid(1)]: {
        unread_drops_count: 1700000000001,
        first_unread_drop_serial_no: null
      },
      [uuid(2)]: {
        unread_drops_count: 1700000000002,
        first_unread_drop_serial_no: null
      },
      [uuid(3)]: { unread_drops_count: 0, first_unread_drop_serial_no: null }
    });

    expect(statements).toHaveLength(2);
    const [positionsRead, count] = statements;
    expect(positionsRead.params).toEqual({
      identityId: reader,
      waveIds: [uuid(1), uuid(2), uuid(3)]
    });
    expect(positionsRead.sql).toContain('r.muted = false');
    expect(positionsRead.sql).toContain('legacy_get_waves w');

    expect(count.params).toEqual({
      identityId: reader,
      waveId0: uuid(1),
      readAt0: 1700000000001,
      waveId1: uuid(2),
      readAt1: 1700000000002
    });
    // The read position is a bound constant, never a joined column.
    expect(count.sql).not.toContain('wave_reader_metrics');
    expect(count.sql).not.toContain('latest_read_timestamp');
    expect(count.sql).not.toMatch(/index\s*\(/i);
    const branches = branchesOf(count.formatted);
    expect(branches).toHaveLength(2);
    expect(branches[0]).toContain(
      `d.wave_id = '${uuid(1)}' AND d.created_at > 1700000000001`
    );
    expect(branches[1]).toContain(
      `d.wave_id = '${uuid(2)}' AND d.created_at > 1700000000002`
    );
    // Only the collapsed wave leaves replies out.
    expect(branches[0]).not.toContain('reply_to_drop_id');
    expect(branches[1]).toContain('AND d.reply_to_drop_id IS NULL');
    for (const branch of branches) {
      expect(branch).toContain(`d.author_id != '${reader}'`);
      expect(branch).toContain('im.id IS NULL');
      expect(branch).toContain('profile_block.id IS NULL');
    }
  });

  it('does not count when the reader has no unmuted reader row in the listed waves', async () => {
    const { repo, statements } = recordingRepo({});

    await expect(
      repo.findIdentityUnreadDropsSummaryByWaveId(
        { identityId: reader, waveIds: [uuid(1), uuid(2)] },
        {}
      )
    ).resolves.toEqual({
      [uuid(1)]: { unread_drops_count: 0, first_unread_drop_serial_no: null },
      [uuid(2)]: { unread_drops_count: 0, first_unread_drop_serial_no: null }
    });
    expect(statements).toHaveLength(1);
  });

  it('sends nothing for an empty list', async () => {
    const { repo, statements } = recordingRepo({});

    await expect(
      repo.findIdentityUnreadDropsSummaryByWaveId(
        { identityId: reader, waveIds: [] },
        {}
      )
    ).resolves.toEqual({});
    expect(statements).toHaveLength(0);
  });

  it(`counts ${UNREAD_COUNT_WAVES_PER_STATEMENT} waves per statement: 79 waves take one read and four counts`, async () => {
    const waveIds = Array.from({ length: 79 }, (_, i) => uuid(i));
    const { repo, statements } = recordingRepo(
      Object.fromEntries(
        waveIds.map((waveId, i) => [waveId, { latestReadTimestamp: i + 1 }])
      )
    );

    const summaries = await repo.findIdentityUnreadDropsSummaryByWaveId(
      { identityId: reader, waveIds },
      {}
    );

    expect(statements).toHaveLength(5);
    expect(
      countStatements(statements).map(({ sql }) => branchesOf(sql).length)
    ).toEqual([20, 20, 20, 19]);
    expect(
      waveIds.map((waveId) => summaries[waveId].unread_drops_count)
    ).toEqual(waveIds.map((_, i) => i + 1));
  });

  it.each([false, true])(
    'keeps every statement of a 1,000-wave list below the proxy pinning size, one at a time (in a transaction: %s)',
    async (inTransaction) => {
      const waveIds = Array.from({ length: 1_000 }, (_, i) => uuid(i));
      const positioned = waveIds.filter((_, i) => i % 2 === 0);
      // Collapsed waves have the longest branches: the size worst case.
      const { repo, statements, maxActive } = recordingRepo(
        Object.fromEntries(
          positioned.map((waveId, i) => [
            waveId,
            { latestReadTimestamp: 1700000000000 + i, collapsed: true }
          ])
        )
      );
      const connection = { connection: {} };

      const summaries = await repo.findIdentityUnreadDropsSummaryByWaveId(
        { identityId: reader, waveIds },
        inTransaction ? { connection } : {}
      );

      const positionReads = statements.filter(({ sql }) =>
        isReadPositionRead(sql)
      );
      const counts = countStatements(statements);
      expect(positionReads.length).toBeGreaterThan(1);
      expect(
        positionReads.flatMap(({ params }) => params.waveIds as string[])
      ).toEqual(waveIds);
      expect(counts).toHaveLength(
        Math.ceil(positioned.length / UNREAD_COUNT_WAVES_PER_STATEMENT)
      );
      expect(
        counts.flatMap(({ params }) =>
          Object.keys(params)
            .filter((key) => key.startsWith('waveId'))
            .map((key) => params[key])
        )
      ).toEqual(positioned);
      for (const { formatted } of statements) {
        expect(Buffer.byteLength(formatted)).toBeLessThanOrEqual(
          PROXY_PIN_STATEMENT_BYTES
        );
      }
      expect(maxActive()).toBe(1);
      for (const { sql, options } of statements) {
        // The API executor picks the pool from the statement's first word:
        // SELECT goes to the read pool, as the single statement did.
        expect(sql.trim()).toMatch(/^SELECT\b/);
        expect(options).toEqual({
          wrappedConnection: inTransaction ? connection : undefined
        });
      }
      expect(Object.keys(summaries)).toHaveLength(waveIds.length);
      expect(summaries[uuid(1)]).toEqual({
        unread_drops_count: 0,
        first_unread_drop_serial_no: null
      });
      expect(summaries[uuid(998)].unread_drops_count).toBe(1700000000499);
    }
  );
});
