import {
  ADDRESS_CONSOLIDATION_KEY,
  IDENTITIES_TABLE,
  PROFILE_LATEST_LOG_TABLE,
  TRANSACTIONS_TABLE
} from '@/constants';
import { RequestContext } from '../../../request.context';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '../../../sql-executor';
import { ApiCommunityMemberOverview } from '../generated/models/ApiCommunityMemberOverview';
import { ApiCommunityMembersSortOption } from '../generated/models/ApiCommunityMembersSortOption';
import { ApiCreateGroupDescription } from '../generated/models/ApiCreateGroupDescription';
import { CommunityMembersQuery } from './community-members.types';
import { UserGroupsService, userGroupsService } from './user-groups.service';

export interface CommunityMemberFromDb extends Omit<
  ApiCommunityMemberOverview,
  'last_activity'
> {
  readonly consolidation_key: string;
}

const MEMBER_COLUMNS = `
        ifnull(cm.handle, cm.primary_address) as display,
        ifnull(cm.handle, cm.primary_address) as detail_view_key,
        cm.level_raw as level,
        cm.tdh as tdh,
        cm.basetdh_rate as tdh_rate,
        cm.primary_address as wallet,
        cm.xtdh as xtdh,
        cm.xtdh_rate as xtdh_rate,
        cm.granted_xtdh as xtdh_outgoing,
        (cm.xtdh - (cm.produced_xtdh - cm.granted_xtdh)) as xtdh_incoming,
        (cm.tdh + cm.xtdh) as combined_tdh,
        (cm.basetdh_rate + cm.xtdh_rate) as combined_tdh_rate,
        cm.cic as cic,
        cm.rep as rep,
        cm.pfp as pfp,
        cm.consolidation_key as consolidation_key`;

/**
 * What each sort option orders by. Only these fixed expressions reach the
 * SQL, never the requested value itself.
 */
const SORT_EXPRESSIONS: Record<ApiCommunityMembersSortOption, string> = {
  [ApiCommunityMembersSortOption.Display]:
    'ifnull(cm.handle, cm.primary_address)',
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

/**
 * The view the group SQL builder writes for a group without any criteria:
 * every identity, unfiltered.
 */
const EVERY_IDENTITY_VIEW_SQL = `with cm_view as (select i.* from ${IDENTITIES_TABLE} i where true ), ${UserGroupsService.GENERATED_VIEW} as (select * from cm_view)`;

/**
 * Whether the generated view is every identity. It is decided from the SQL
 * itself, so a builder that starts filtering this case only loses the faster
 * query below and never changes which members are listed.
 */
export function isEveryIdentityView(view: {
  sql: string;
  params: Record<string, unknown>;
}): boolean {
  return (
    Object.keys(view.params).length === 0 &&
    view.sql.replace(/\s+/g, ' ').trim() === EVERY_IDENTITY_VIEW_SQL
  );
}

export class CommunityMembersDb extends LazyDbAccessCompatibleService {
  constructor(
    dbSupplier: () => SqlExecutor,
    private readonly userGroupsService: UserGroupsService
  ) {
    super(dbSupplier);
  }

  private getMemberSearch(memberSearchInput: string | null | undefined): {
    clause: string;
    params: Record<string, string>;
  } {
    const memberSearch = memberSearchInput?.trim().toLowerCase();
    if (!memberSearch) {
      return { clause: '', params: {} };
    }
    return {
      clause:
        'where (instr(lower(ifnull(cm.handle, cm.primary_address)), :member_search) > 0 or instr(lower(cm.primary_address), :member_search) > 0)',
      params: { member_search: memberSearch }
    };
  }

  private getSortExpression(query: CommunityMembersQuery): string {
    // A sort outside the options (the query schema lets null through) gets
    // the default order instead of a place in the SQL.
    return (
      SORT_EXPRESSIONS[query.sort] ??
      SORT_EXPRESSIONS[ApiCommunityMembersSortOption.Level]
    );
  }

  /** A page of the members of a generated group view. */
  private getViewPageSql(
    viewSql: string,
    query: CommunityMembersQuery,
    memberSearchClause: string
  ): string {
    const offset = query.page_size * (query.page - 1);
    // `display` is the select list's alias of the same expression.
    const sort =
      query.sort === ApiCommunityMembersSortOption.Display
        ? 'display'
        : this.getSortExpression(query);
    return `
      ${viewSql} 
      select${MEMBER_COLUMNS}
      from ${UserGroupsService.GENERATED_VIEW} cm ${memberSearchClause} order by ${sort} ${query.sort_direction} limit ${query.page_size} offset ${offset}
    `;
  }

  /**
   * A page of every identity. Reading whole rows through the generated view
   * makes MySQL sort all identities once a page is deep enough, which took
   * seconds on a million of them. Here the page's keys are picked first, from
   * the identities table itself, so an indexed score's order is read straight
   * from its index, and only the page's rows are then read in full. The key
   * breaks ties in the same direction as the score: that is the order the
   * index already has, and it puts every member on exactly one page.
   */
  private getEveryIdentityPageSql(
    query: CommunityMembersQuery,
    memberSearchClause: string
  ): string {
    const offset = query.page_size * (query.page - 1);
    const orderBy = `${this.getSortExpression(query)} ${query.sort_direction}, cm.consolidation_key ${query.sort_direction}`;
    return `
      select${MEMBER_COLUMNS}
      from (
        select cm.consolidation_key as consolidation_key
        from ${IDENTITIES_TABLE} cm ${memberSearchClause}
        order by ${orderBy} limit ${query.page_size} offset ${offset}
      ) page_keys
      join ${IDENTITIES_TABLE} cm on cm.consolidation_key = page_keys.consolidation_key
      order by ${orderBy}
    `;
  }

  async getCommunityMembers(
    query: CommunityMembersQuery,
    ctx: RequestContext,
    previewGroup?: ApiCreateGroupDescription
  ): Promise<CommunityMemberFromDb[]> {
    const viewResult = previewGroup
      ? await this.userGroupsService.getSqlAndParamsForPreview(
          previewGroup,
          ctx,
          { memberSearch: query.param }
        )
      : await this.userGroupsService.getSqlAndParamsByGroupId(
          query.group_id,
          ctx,
          { memberSearch: query.param }
        );
    if (viewResult === null) {
      return [];
    }
    const memberSearch = this.getMemberSearch(query.param);
    const sql = isEveryIdentityView(viewResult)
      ? this.getEveryIdentityPageSql(query, memberSearch.clause)
      : this.getViewPageSql(viewResult.sql, query, memberSearch.clause);
    const params = {
      ...viewResult.params,
      ...memberSearch.params
    };
    ctx.timer?.start(`${this.constructor.name}->getCommunityMembers`);
    const result = await this.db.execute<CommunityMemberFromDb>(sql, params);
    ctx?.timer?.stop(`${this.constructor.name}->getCommunityMembers`);
    return result;
  }

  async countCommunityMembers(
    query: CommunityMembersQuery,
    ctx: RequestContext,
    previewGroup?: ApiCreateGroupDescription
  ): Promise<number> {
    const viewResult = previewGroup
      ? await this.userGroupsService.getSqlAndParamsForPreview(
          previewGroup,
          ctx,
          { memberSearch: query.param }
        )
      : await this.userGroupsService.getSqlAndParamsByGroupId(
          query.group_id,
          ctx,
          { memberSearch: query.param }
        );
    if (viewResult === null) {
      return 0;
    }
    const memberSearch = this.getMemberSearch(query.param);
    return this.db
      .execute(
        `
      ${viewResult.sql} 
      select count(*) as cnt from ${UserGroupsService.GENERATED_VIEW} cm ${memberSearch.clause}
    `,
        {
          ...viewResult.params,
          ...memberSearch.params
        }
      )
      .then((rows) => (rows[0]?.cnt as number | undefined) ?? 0);
  }

  async getCommunityMembersLastActivitiesByConsolidationKeys(
    consolidationKeys: string[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    const chunkSize = 20;
    const promises: Promise<
      { consolidation_key: string; last_activity: string }[]
    >[] = [];
    ctx.timer?.start(
      `${this.constructor.name}->getCommunityMembersLastActivitiesByConsolidationKeys`
    );
    for (let i = 0; i < consolidationKeys.length; i += chunkSize) {
      const chunk = consolidationKeys.slice(i, i + chunkSize);
      if (chunk.length) {
        const params = { consolidationKeys: chunk };
        const sql = `
            with trx_max_dates as (select a.consolidation_key as consolidation_key, max(t.transaction_date) as last_activity
                                   from ${ADDRESS_CONSOLIDATION_KEY} a
                                            join ${TRANSACTIONS_TABLE} t
                                                 on a.address is not null and t.from_address = a.address or t.to_address = a.address
                                   where a.consolidation_key in (:consolidationKeys)
                                   group by 1),
                 prof_max_dates as (select i.consolidation_key as consolidation_key, l.latest_activity as last_activity
                                    from ${IDENTITIES_TABLE} i
                                             join ${PROFILE_LATEST_LOG_TABLE} l
                                                  on l.profile_id = i.profile_id
                                    where i.consolidation_key in (:consolidationKeys)),
                 last_activities_by_consolidation_key as (select t.consolidation_key,
                                                                 t.last_activity
                                                          from trx_max_dates t
                                                          union all
                                                          select p.consolidation_key,
                                                                 p.last_activity
                                                          from prof_max_dates p)
            select l.consolidation_key, max(l.last_activity) as last_activity
            from last_activities_by_consolidation_key l
            group by 1
        `;
        promises.push(this.db.execute(sql, params));
      }
    }
    const dbResults = (await Promise.all(promises)).flat();
    ctx.timer?.stop(
      `${this.constructor.name}->getCommunityMembersLastActivitiesByConsolidationKeys`
    );
    return dbResults.reduce(
      (acc, row) => {
        acc[row.consolidation_key] = new Date(row.last_activity).getTime();
        return acc;
      },
      {} as Record<string, number>
    );
  }
}

export const communityMembersDb = new CommunityMembersDb(
  dbSupplier,
  userGroupsService
);
