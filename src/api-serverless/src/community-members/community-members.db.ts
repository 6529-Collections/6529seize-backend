import {
  ADDRESS_CONSOLIDATION_KEY,
  IDENTITIES_TABLE,
  PROFILE_LATEST_LOG_TABLE,
  TRANSACTIONS_TABLE
} from '@/constants';
import { dealSqlInListValues } from '@/db/sql-in-list-chunks';
import {
  TRANSACTIONS_FROM_ADDRESS_DATE_INDEX,
  TRANSACTIONS_TO_ADDRESS_DATE_INDEX
} from '@/entities/ITransaction';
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

/**
 * A page's last-activity lookups are spread over this many statements, which
 * run side by side. The API's read pool holds 10 connections and the member
 * count can still hold one, so this many get a connection at once with one
 * to spare. It is not a ceiling: keys that do not fit the statement byte
 * budget take a whole multiple of it (24 for 2,000 members with three wallets
 * each). The pool starts the extra ones as connections free up, and a
 * multiple keeps the page as fast as this many statements side by side.
 */
const LAST_ACTIVITY_PARALLEL_STATEMENTS = 8;

/** Short pages use fewer statements: one for every this many members. */
const LAST_ACTIVITY_MIN_KEYS_PER_STATEMENT = 5;

/**
 * The key list is written once (the members CTE), so a statement carries
 * about 260 single-address keys within the RDS Proxy statement budget.
 *
 * A wallet's latest transfer out and in are each the last entry of one index
 * range, so the cost does not grow with the wallet's history. Ordering by the
 * address as well as the date is what lets MySQL read that entry and stop:
 * ordered by the date alone, a subquery correlated on the address reads and
 * sorts the wallet's whole range. The two indexes are installed by
 * dbMigrationsLoop; until they exist MySQL ignores the hints and sorts each
 * wallet's transfers, which costs about what the join it replaces did.
 */
const LAST_ACTIVITY_SQL = `
  with members as (select i.consolidation_key as consolidation_key, i.profile_id as profile_id
                   from ${IDENTITIES_TABLE} i
                   where i.consolidation_key in (:consolidationKeys)),
       address_dates as (select a.consolidation_key as consolidation_key,
                                (select /*+ INDEX(t ${TRANSACTIONS_FROM_ADDRESS_DATE_INDEX.name}) */ t.transaction_date
                                 from ${TRANSACTIONS_TABLE} t
                                 where t.from_address = a.address
                                 order by t.from_address desc, t.transaction_date desc
                                 limit 1) as sent,
                                (select /*+ INDEX(t ${TRANSACTIONS_TO_ADDRESS_DATE_INDEX.name}) */ t.transaction_date
                                 from ${TRANSACTIONS_TABLE} t
                                 where t.to_address = a.address
                                 order by t.to_address desc, t.transaction_date desc
                                 limit 1) as received
                         from members m
                                  join ${ADDRESS_CONSOLIDATION_KEY} a on a.consolidation_key = m.consolidation_key),
       last_activities_by_consolidation_key as (select d.consolidation_key, d.sent as last_activity
                                                from address_dates d
                                                where d.sent is not null
                                                union all
                                                select d.consolidation_key, d.received
                                                from address_dates d
                                                where d.received is not null
                                                union all
                                                select m.consolidation_key, l.latest_activity
                                                from members m
                                                         join ${PROFILE_LATEST_LOG_TABLE} l on l.profile_id = m.profile_id)
  select l.consolidation_key, max(l.last_activity) as last_activity
  from last_activities_by_consolidation_key l
  group by 1
`;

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

  /**
   * The latest transaction or profile activity of each listed member, in epoch
   * milliseconds; members with neither are left out. Only identities' keys
   * are looked up.
   */
  async getCommunityMembersLastActivitiesByConsolidationKeys(
    consolidationKeys: string[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    const timerKey = `${this.constructor.name}->getCommunityMembersLastActivitiesByConsolidationKeys`;
    ctx.timer?.start(timerKey);
    try {
      const keyGroups = dealSqlInListValues(consolidationKeys, {
        groups: LAST_ACTIVITY_PARALLEL_STATEMENTS,
        minValuesPerGroup: LAST_ACTIVITY_MIN_KEYS_PER_STATEMENT
      });
      const dbResults = await Promise.all(
        keyGroups.map((keys) =>
          this.db.execute<{ consolidation_key: string; last_activity: string }>(
            LAST_ACTIVITY_SQL,
            { consolidationKeys: keys }
          )
        )
      );
      return dbResults.flat().reduce(
        (acc, row) => {
          acc[row.consolidation_key] = new Date(row.last_activity).getTime();
          return acc;
        },
        {} as Record<string, number>
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }
}

export const communityMembersDb = new CommunityMembersDb(
  dbSupplier,
  userGroupsService
);
