import { SqlExecutor } from '@/sql-executor';
import { ApiCommunityMembersSortOption } from '../generated/models/ApiCommunityMembersSortOption';
import { PageSortDirection } from '../page-request';
import { CommunityMembersDb } from './community-members.db';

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

  const orderByOfSort: Record<ApiCommunityMembersSortOption, string> = {
    [ApiCommunityMembersSortOption.Display]: 'display',
    [ApiCommunityMembersSortOption.Level]: 'cm.level_raw',
    [ApiCommunityMembersSortOption.Tdh]: 'cm.tdh',
    [ApiCommunityMembersSortOption.TdhRate]: 'cm.basetdh_rate',
    [ApiCommunityMembersSortOption.Rep]: 'cm.rep',
    [ApiCommunityMembersSortOption.Cic]: 'cm.cic',
    [ApiCommunityMembersSortOption.Xtdh]: 'cm.xtdh',
    [ApiCommunityMembersSortOption.XtdhRate]: 'cm.xtdh_rate',
    [ApiCommunityMembersSortOption.XtdhOutgoing]: 'cm.granted_xtdh',
    [ApiCommunityMembersSortOption.XtdhIncoming]:
      '(cm.xtdh - (cm.produced_xtdh - cm.granted_xtdh))',
    [ApiCommunityMembersSortOption.CombinedTdh]: '(cm.tdh + cm.xtdh)',
    [ApiCommunityMembersSortOption.CombinedTdhRate]:
      '(cm.basetdh_rate + cm.xtdh_rate)'
  };

  it.each(
    Object.values(ApiCommunityMembersSortOption).flatMap((sort) =>
      Object.values(PageSortDirection).map(
        (direction) => [sort, direction] as const
      )
    )
  )(
    'breaks ties on the identity key in the sort direction (%s %s)',
    async (sort, direction) => {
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

      await db.getCommunityMembers(
        {
          page: 3,
          page_size: 20,
          sort,
          sort_direction: direction,
          group_id: null,
          param: null
        },
        {}
      );

      expect(execute.mock.calls[0][0]).toContain(
        `order by ${orderByOfSort[sort]} ${direction}, cm.consolidation_key ${direction} limit 20 offset 40`
      );
    }
  );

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
