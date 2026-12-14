import { mock } from 'ts-jest-mocker';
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
