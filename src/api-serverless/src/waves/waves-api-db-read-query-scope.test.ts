import {
  isLegacyCompetitionGetFacadeScope,
  legacyCompetitionGetSql,
  legacyGetView,
  withLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import {
  DROPS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVES_TABLE
} from '@/constants';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import { IdentitiesDb } from '@/identities/identities.db';
import { SqlExecutor } from '@/sql-executor';
import { WavesApiDb } from './waves.api.db';

describe('hot GET query sources', () => {
  it('avoids wave config projections while preserving badge drop projection and caller scope', async () => {
    const queries: string[] = [];
    const execute = jest.fn(async (sql: string) => {
      await Promise.resolve();
      queries.push(legacyCompetitionGetSql(sql));
      return [];
    });
    const repo = new IdentitiesDb(
      () => ({ execute }) as unknown as SqlExecutor
    );

    await withLegacyCompetitionGetFacade(async () => {
      await repo.getActiveMainStageDropIds(['artist'], {});
      await repo.getMainStageWinnerDropIds(['artist'], {});
      expect(isLegacyCompetitionGetFacadeScope()).toBe(true);
      expect(legacyCompetitionGetSql('select * from waves')).toContain(
        'legacy_get_waves'
      );
    });
    expect(queries).toHaveLength(2);
    for (const sql of queries) {
      // The badge drop projection keeps the view's types but is read from
      // base tables: native entries by status, other drops by stored type
      // (legacyTypedDropsSql; its DB test compares it with the view).
      expect(sql).toContain(
        'join competition_entries e on e.competition_id = c.id'
      );
      expect(sql).toContain('join waves hub');
      expect(sql).not.toContain('legacy_get_');
    }

    queries.length = 0;
    await repo.getMainStageWinnerDropIds(['artist'], {});
    expect(queries[0]).toContain('from drops');
    expect(queries[0]).not.toContain('legacy_get_');
    expect(queries[0]).not.toContain(
      'join competition_entries e on e.competition_id = c.id'
    );
  });

  it('keeps unread drop aggregates on base sources with explicit wave views and retains snapshot writer and transaction options', async () => {
    const queries: string[] = [];
    const options: (DbQueryOptions | undefined)[] = [];
    const execute = jest.fn(
      async (sql: string, _params: unknown, opts?: DbQueryOptions) => {
        await Promise.resolve();
        // The shared viewer-group table's one-off collation check is not a
        // hot query source; with no rows it keeps the inlined group list.
        if (sql.includes('information_schema.columns')) return [];
        queries.push(legacyCompetitionGetSql(sql));
        options.push(opts);
        // The unread summary's read positions: one row, so it counts too.
        return sql.includes('AS chat_replies_collapsed')
          ? [
              {
                wave_id: 'scope-wave',
                latest_read_timestamp: 1,
                chat_replies_collapsed: false
              }
            ]
          : [];
      }
    );
    const repo = new WavesApiDb(() => ({ execute }) as unknown as SqlExecutor);
    const connection = { connection: {} };
    await withLegacyCompetitionGetFacade(async () => {
      await repo.findDmUnreadConversationStates(
        { identityId: 'scope-reader', eligibleGroups: ['visible'] },
        { connection },
        DbPoolName.WRITE
      );
      await repo.findIdentityUnreadDropsSummaryByWaveId(
        { identityId: 'scope-reader', waveIds: ['scope-wave'] },
        { connection }
      );
      await repo.findFollowedSubwaveOverviewContextsByParentWaveId(
        {
          identityId: 'scope-reader',
          parentWaveIds: ['scope-parent'],
          eligibleGroups: ['visible']
        },
        { connection }
      );
      expect(isLegacyCompetitionGetFacadeScope()).toBe(true);
    });
    expect(queries).toHaveLength(5);
    // The unread summary's count (queries[2]) reads drops only; its wave
    // settings come from the read positions (queries[1]).
    queries.forEach((sql, index) => {
      expect(new Set(sql.match(/\blegacy_get_\w+/g))).toEqual(
        new Set(index === 2 ? [] : [legacyGetView(WAVES_TABLE)])
      );
      expect(sql).not.toContain(legacyGetView(DROPS_TABLE));
      expect(sql).not.toContain('USE INDEX');
    });
    const normalizedQueries = queries.map((sql) =>
      sql.replace(/\s+/g, ' ').toLowerCase()
    );
    expect(normalizedQueries[0]).toContain(`from ${DROPS_TABLE} legacy_drop`);
    expect(normalizedQueries[0]).toContain(`from ${DROPS_TABLE} latest_drop`);
    expect(normalizedQueries[0]).toContain(`left join ${DROPS_TABLE} d`);
    expect(normalizedQueries[1]).toContain(
      `from ${WAVE_READER_METRICS_TABLE} r`
    );
    expect(normalizedQueries[2]).toContain(`from ${DROPS_TABLE} d`);
    expect(normalizedQueries[4]).toContain(`join ${DROPS_TABLE} d`);
    expect(options[0]).toEqual({
      wrappedConnection: connection,
      forcePool: DbPoolName.WRITE
    });
    expect(
      options.every((option) => option?.wrappedConnection === connection)
    ).toBe(true);
  });
});
