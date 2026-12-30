import { mock } from 'ts-jest-mocker';
import { PROXY_PIN_STATEMENT_BYTES } from '@/db/proxy-session-pinning';
import { formatNamedParameters } from '@/db/sql-named-parameters';
import { SqlExecutor } from '@/sql-executor';
import { ApiCommunityMembersSortOption } from '../generated/models/ApiCommunityMembersSortOption';
import { ApiGroupTdhInclusionStrategy } from '../generated/models/ApiGroupTdhInclusionStrategy';
import { PageSortDirection } from '../page-request';
import {
  CommunityMembersDb,
  isEveryIdentityView
} from './community-members.db';
import { UserGroupsService } from './user-groups.service';

describe('CommunityMembersDb search', () => {
  it('applies the same parameterized identity search to list and count', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const userGroupsService = {
      getSqlAndParamsByGroupId: jest.fn().mockResolvedValue({
        sql: 'with user_groups_view as (select 1)',
        params: { group_param: 'group-value' }
      })
    };
    const db = new CommunityMembersDb(
      () => ({ execute }) as unknown as SqlExecutor,
      userGroupsService as never
    );
    const query = {
      page: 1,
      page_size: 20,
      sort: ApiCommunityMembersSortOption.Display,
      sort_direction: PageSortDirection.ASC,
      group_id: 'group-1',
      param: ' Alice '
    };

    await db.getCommunityMembers(query, {});
    execute.mockResolvedValueOnce([{ cnt: 0 }]);
    await db.countCommunityMembers(query, {});

    expect(execute).toHaveBeenCalledTimes(2);
    expect(userGroupsService.getSqlAndParamsByGroupId).toHaveBeenCalledTimes(2);
    expect(userGroupsService.getSqlAndParamsByGroupId).toHaveBeenCalledWith(
      'group-1',
      {},
      { memberSearch: ' Alice ' }
    );
    expect(execute.mock.calls[0][0]).toContain('order by display ASC');
    expect(execute.mock.calls[0][0]).not.toContain('order by cm.display');
    for (const [sql, params] of execute.mock.calls) {
      expect(sql).toContain('instr(lower(cm.primary_address), :member_search)');
      expect(params).toMatchObject({
        group_param: 'group-value',
        member_search: 'alice'
      });
    }
  });

  it('returns zero when a count query unexpectedly returns no row', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const userGroupsService = {
      getSqlAndParamsByGroupId: jest.fn().mockResolvedValue({
        sql: 'with user_groups_view as (select 1)',
        params: {}
      })
    };
    const db = new CommunityMembersDb(
      () => ({ execute }) as unknown as SqlExecutor,
      userGroupsService as never
    );

    await expect(
      db.countCommunityMembers(
        {
          page: 1,
          page_size: 20,
          sort: ApiCommunityMembersSortOption.Display,
          sort_direction: PageSortDirection.ASC,
          group_id: 'group-1',
          param: null
        },
        {}
      )
    ).resolves.toBe(0);
  });

  it('searches identity-only preview rows projected from identities', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const userGroupsService = {
      getSqlAndParamsForPreview: jest.fn().mockResolvedValue({
        sql: `with included_profile_ids as (
          select profile_id from identities
        ), user_groups_view as (
          select i.* from identities i
          join included_profile_ids on i.profile_id = included_profile_ids.profile_id
        )`,
        params: { preview_included_addresses: ['0x1'] }
      })
    };
    const db = new CommunityMembersDb(
      () => ({ execute }) as unknown as SqlExecutor,
      userGroupsService as never
    );

    await db.getCommunityMembers(
      {
        page: 1,
        page_size: 20,
        sort: ApiCommunityMembersSortOption.Display,
        sort_direction: PageSortDirection.ASC,
        group_id: null,
        param: 'alice'
      },
      {},
      {} as never
    );

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('select i.* from identities i'),
      expect.objectContaining({ member_search: 'alice' })
    );
    expect(userGroupsService.getSqlAndParamsForPreview).toHaveBeenCalledWith(
      {},
      {},
      { memberSearch: 'alice' }
    );
    expect(execute.mock.calls[0][0]).toContain(
      'from user_groups_view cm where (instr(lower(ifnull(cm.handle, cm.primary_address))'
    );
  });
});

describe('CommunityMembersDb every-identity list', () => {
  const everyIdentityQuery = {
    page: 3,
    page_size: 20,
    sort: ApiCommunityMembersSortOption.Level,
    sort_direction: PageSortDirection.DESC,
    group_id: null,
    param: null
  };

  function dbOver(service: UserGroupsService) {
    const execute = jest.fn().mockResolvedValue([]);
    const db = new CommunityMembersDb(
      () => ({ execute }) as unknown as SqlExecutor,
      service
    );
    return { db, execute };
  }

  it('recognises the view the group SQL builder writes without a group', async () => {
    const service = new UserGroupsService(mock(), mock());

    for (const memberSearch of [undefined, null, 'alice']) {
      const view = await service.getSqlAndParamsByGroupId(
        null,
        {},
        { memberSearch }
      );
      expect(view && isEveryIdentityView(view)).toBe(true);
    }
  });

  it('does not take a filtered view for every identity', async () => {
    const service = new UserGroupsService(mock(), mock());
    const everyone = await service.getSqlAndParamsByGroupId(null, {});
    const filtered = await service.getSqlAndParamsForPreview(
      {
        cic: { min: null, max: null, user_identity: null, direction: null },
        rep: {
          min: null,
          max: null,
          user_identity: null,
          direction: null,
          category: null
        },
        level: { min: 10, max: null },
        tdh: {
          min: null,
          max: null,
          inclusion_strategy: ApiGroupTdhInclusionStrategy.Tdh
        },
        owns_nfts: [],
        identity_addresses: null,
        excluded_identity_addresses: null,
        is_beneficiary_of_grant_id: null
      },
      {}
    );

    expect(filtered && isEveryIdentityView(filtered)).toBe(false);
    expect(
      isEveryIdentityView({ sql: everyone!.sql, params: { level_min: 1 } })
    ).toBe(false);
    expect(
      isEveryIdentityView({
        sql: everyone!.sql.replace('where true', 'where i.tdh > 0'),
        params: {}
      })
    ).toBe(false);
  });

  it('picks the page keys from the identities index, then reads those rows', async () => {
    const { db, execute } = dbOver(new UserGroupsService(mock(), mock()));

    await db.getCommunityMembers(everyIdentityQuery, {});

    const sql = (execute.mock.calls[0][0] as string).replace(/\s+/g, ' ');
    expect(sql).not.toContain('user_groups_view');
    expect(sql).toContain(
      'from ( select cm.consolidation_key as consolidation_key from identities cm order by cm.level_raw DESC, cm.consolidation_key DESC limit 20 offset 40 ) page_keys join identities cm on cm.consolidation_key = page_keys.consolidation_key order by cm.level_raw DESC, cm.consolidation_key DESC'
    );
    expect(execute.mock.calls[0][1]).toEqual({});
  });

  it('searches every identity inside the key query', async () => {
    const { db, execute } = dbOver(new UserGroupsService(mock(), mock()));

    await db.getCommunityMembers(
      {
        ...everyIdentityQuery,
        sort: ApiCommunityMembersSortOption.Display,
        sort_direction: PageSortDirection.ASC,
        param: ' Alice '
      },
      {}
    );

    const sql = (execute.mock.calls[0][0] as string).replace(/\s+/g, ' ');
    expect(sql).toContain(
      'from identities cm where (instr(lower(ifnull(cm.handle, cm.primary_address)), :member_search) > 0 or instr(lower(cm.primary_address), :member_search) > 0) order by ifnull(cm.handle, cm.primary_address) ASC, cm.consolidation_key ASC limit 20 offset 40'
    );
    expect(execute.mock.calls[0][1]).toEqual({ member_search: 'alice' });
  });

  it.each(['level_raw; drop table identities', null])(
    'orders by level when the sort is not one of the options (%s)',
    async (sort) => {
      const { db, execute } = dbOver(new UserGroupsService(mock(), mock()));

      await db.getCommunityMembers(
        { ...everyIdentityQuery, sort: sort as never },
        {}
      );

      const sql = (execute.mock.calls[0][0] as string).replace(/\s+/g, ' ');
      expect(sql).toContain(
        'order by cm.level_raw DESC, cm.consolidation_key DESC limit 20 offset 40'
      );
      expect(sql).not.toContain('drop table');
      expect(sql).not.toContain('cm.null');
    }
  );

  it('keeps reading a group through its generated view', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const db = new CommunityMembersDb(
      () => ({ execute }) as unknown as SqlExecutor,
      {
        getSqlAndParamsByGroupId: jest.fn().mockResolvedValue({
          sql: 'with user_groups_view as (select i.* from identities i where i.tdh > :tdh_min)',
          params: { tdh_min: 1 }
        })
      } as never
    );

    await db.getCommunityMembers(
      { ...everyIdentityQuery, group_id: 'group-1' },
      {}
    );

    const sql = (execute.mock.calls[0][0] as string).replace(/\s+/g, ' ');
    expect(sql).toContain(
      'from user_groups_view cm order by cm.level_raw DESC limit 20 offset 40'
    );
    expect(sql).not.toContain('page_keys');
    expect(execute.mock.calls[0][1]).toEqual({ tdh_min: 1 });
  });
});

describe('CommunityMembersDb last activity', () => {
  function dbOver(execute: jest.Mock) {
    return new CommunityMembersDb(
      () => ({ execute }) as unknown as SqlExecutor,
      mock<UserGroupsService>()
    );
  }

  function someKeys(count: number): string[] {
    return Array.from(
      { length: count },
      (_, index) => `0x${index.toString(16).padStart(40, '0')}`
    );
  }

  function keysOf(execute: jest.Mock): string[][] {
    return execute.mock.calls.map(
      ([, params]) => params.consolidationKeys as string[]
    );
  }

  it('runs no statement for no members', async () => {
    const execute = jest.fn().mockResolvedValue([]);

    await expect(
      dbOver(execute).getCommunityMembersLastActivitiesByConsolidationKeys(
        [],
        {}
      )
    ).resolves.toEqual({});
    expect(execute).not.toHaveBeenCalled();
  });

  it('looks up a 2,000 member page in 8 statements under the proxy limit', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const keys = someKeys(2_000);

    await dbOver(execute).getCommunityMembersLastActivitiesByConsolidationKeys(
      keys,
      {}
    );

    expect(execute).toHaveBeenCalledTimes(8);
    expect(
      keysOf(execute)
        .flat()
        .sort((a, b) => a.localeCompare(b))
    ).toEqual(keys);
    for (const [sql, params] of execute.mock.calls) {
      // The list is inlined wherever it is named, so it is named once.
      expect(sql.match(/:consolidationKeys/g)).toHaveLength(1);
      expect(
        Buffer.byteLength(formatNamedParameters(sql, params), 'utf8')
      ).toBeLessThan(PROXY_PIN_STATEMENT_BYTES);
    }
  });

  it('uses more statements to stay under the proxy limit when every member has three wallets', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const wallets = someKeys(6_000);
    const keys = Array.from({ length: 2_000 }, (_, index) =>
      wallets.slice(index * 3, index * 3 + 3).join('-')
    );

    await dbOver(execute).getCommunityMembersLastActivitiesByConsolidationKeys(
      keys,
      {}
    );

    // The byte budget, not the usual 8, decides the count for keys this
    // long: 22 lists would hold them, so they get three rounds of 8.
    expect(execute).toHaveBeenCalledTimes(24);
    expect(keysOf(execute).flat()).toHaveLength(keys.length);
    for (const [sql, params] of execute.mock.calls) {
      expect(
        Buffer.byteLength(formatNamedParameters(sql, params), 'utf8')
      ).toBeLessThan(PROXY_PIN_STATEMENT_BYTES);
    }
  });

  it('puts the first members of a page in separate statements', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const keys = someKeys(50);

    await dbOver(execute).getCommunityMembersLastActivitiesByConsolidationKeys(
      keys,
      {}
    );

    // The first members of the default order have the most transactions.
    expect(keysOf(execute).map((group) => group[0])).toEqual(keys.slice(0, 8));
  });

  it.each([
    [1, 1],
    [5, 1],
    [20, 4],
    [40, 8],
    [100, 8]
  ])('looks up %d members in %d statements', async (members, statements) => {
    const execute = jest.fn().mockResolvedValue([]);

    await dbOver(execute).getCommunityMembersLastActivitiesByConsolidationKeys(
      someKeys(members),
      {}
    );

    expect(execute).toHaveBeenCalledTimes(statements);
  });

  it('returns the rows of every statement as epoch milliseconds by key', async () => {
    const keys = someKeys(12);
    const activityOf = (key: string) =>
      new Date(Date.UTC(2026, 0, 1 + keys.indexOf(key)));
    const execute = jest
      .fn()
      .mockImplementation(
        async (_sql: string, params: { consolidationKeys: string[] }) =>
          params.consolidationKeys
            // The last member has no activity, so no row.
            .filter((key) => key !== keys[11])
            .map((key) => ({
              consolidation_key: key,
              last_activity: activityOf(key)
            }))
      );

    const lastActivities = await dbOver(
      execute
    ).getCommunityMembersLastActivitiesByConsolidationKeys(keys, {});

    expect(execute).toHaveBeenCalledTimes(3);
    expect(lastActivities).toEqual(
      Object.fromEntries(
        keys.slice(0, 11).map((key) => [key, activityOf(key).getTime()])
      )
    );
  });

  it('stops its timer when a statement fails', async () => {
    const execute = jest.fn().mockRejectedValue(new Error('read failed'));
    const timer = { start: jest.fn(), stop: jest.fn() };

    await expect(
      dbOver(execute).getCommunityMembersLastActivitiesByConsolidationKeys(
        someKeys(3),
        { timer: timer as never }
      )
    ).rejects.toThrow('read failed');
    expect(timer.stop).toHaveBeenCalledTimes(1);
    expect(timer.stop).toHaveBeenCalledWith(timer.start.mock.calls[0][0]);
  });
});
