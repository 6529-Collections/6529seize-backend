import { profileActivityLogColumns } from '@/competitions/competition-vote-activity-history';
import { RatingActivity, withRatingActivity } from './profile-rating-activity';
import {
  buildProfileNicActivityQuery,
  ProfileNicActivitySearch,
  withoutVoteLogTypes
} from './profile-nic-activity.query';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '../sql-executor';
import { randomInt } from 'crypto';
import {
  DROP_LOG_TYPES,
  isTargetOfTypeDrop,
  ProfileActivityLog,
  ProfileActivityLogType
} from '../entities/IProfileActivityLog';
import {
  PROFILE_LATEST_LOG_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  COMPETITIONS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  WAVES_TABLE
} from '@/constants';
import { PageRequest } from '../api-serverless/src/page-request';
import { RateMatter } from '../entities/IRating';
import {
  UserGroupsService,
  userGroupsService
} from '../api-serverless/src/community-members/user-groups.service';
import { Time, Timer } from '../time';
import { RequestContext } from '../request.context';
import { ids } from '../ids';
import { waveReadAccessSql } from '@/waves/wave-read-access-sql';
import {
  resetViewerGroupsCteSupport,
  viewerGroupsCteSupported
} from '@/waves/viewer-groups-cte';
import { viewerGroupSets } from '@/waves/viewer-group-sets';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import {
  anonymousCompetitionEntrySql,
  competitionAnonymityViewerId
} from '@/competitions/competition-anonymity';

const mysql = require('mysql2');

/** Most log entries one page returns. */
export const PROFILE_LOGS_MAX_PAGE_SIZE = 500;

const ACTIVITY_BRANCH_LIMIT = 1000;

const PROFILE_LATEST_LOG_RETRY_CODES = new Set([
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT'
]);
const PROFILE_LATEST_LOG_RETRY_DELAYS_MS = [25, 75];
const PROFILE_LATEST_LOG_RETRY_JITTER_MS = 25;

// Rows of these types target a drop and store the drop's wave id in
// additional_data_2.
const WAVE_SCOPED_DROP_LOG_TYPES: readonly ProfileActivityLogType[] = [
  ...DROP_LOG_TYPES,
  ProfileActivityLogType.DROP_REACTED
];
const WAVE_ACCESS_DROP_LOG_TYPES_PARAM = 'wave_access_drop_log_types';
const WAVE_ACCESS_RATING_EDIT_TYPE_PARAM = 'wave_access_rating_edit_type';
const WAVE_ACCESS_WAVE_REP_MATTER_PARAM = 'wave_access_wave_rep_matter';
const WAVE_ACCESS_GROUP_IDS_PARAM = 'wave_access_group_ids';
const VIEWER_GROUPS_CTE = 'pa_viewer_groups';
/** Columns the shared viewer-group table is compared with. */
const VIEWER_GROUP_COLUMN_TABLES = [WAVES_TABLE, legacyGetView(WAVES_TABLE)];

/** Test seam: forget the cached collation check, or pin its result. */
export { resetViewerGroupsCteSupport };

function isWaveScopedLogType(type: ProfileActivityLogType): boolean {
  return (
    type === ProfileActivityLogType.RATING_EDIT ||
    WAVE_SCOPED_DROP_LOG_TYPES.includes(type)
  );
}

/**
 * Log rows tied to a wave (drop activity, and wave rep ratings whose target is
 * the wave) are returned only when the viewer can read that wave and its
 * parent. Other rows are unaffected. No condition is needed when the requested
 * types cannot include wave-scoped rows.
 */
export function buildProfileLogWaveAccessFilter({
  types,
  eligibleGroupIds,
  groupSetSql
}: {
  types?: ProfileActivityLogType[];
  eligibleGroupIds: string[];
  /** Read the groups from this subquery instead of inlining the list. */
  groupSetSql?: string;
}): { conditions: string[]; params: Record<string, any> } {
  if (types?.length && !types.some(isWaveScopedLogType)) {
    return { conditions: [], params: {} };
  }
  const hasEligibleGroups = eligibleGroupIds.length > 0;
  const readableWave = (waveIdColumn: string) => `exists (
        select 1 from ${WAVES_TABLE} pa_log_wave
        where pa_log_wave.id = ${waveIdColumn}
          and ${waveReadAccessSql('pa_log_wave', hasEligibleGroups, WAVE_ACCESS_GROUP_IDS_PARAM, groupSetSql)}
      )`;
  return {
    conditions: [
      `(case
      when pa_logs.type in (:${WAVE_ACCESS_DROP_LOG_TYPES_PARAM})
        then ${readableWave('pa_logs.additional_data_2')}
      when pa_logs.type = :${WAVE_ACCESS_RATING_EDIT_TYPE_PARAM}
        and pa_logs.additional_data_1 = :${WAVE_ACCESS_WAVE_REP_MATTER_PARAM}
        then ${readableWave('pa_logs.target_id')}
      else true
    end)`
    ],
    params: {
      [WAVE_ACCESS_DROP_LOG_TYPES_PARAM]: [...WAVE_SCOPED_DROP_LOG_TYPES],
      [WAVE_ACCESS_RATING_EDIT_TYPE_PARAM]: ProfileActivityLogType.RATING_EDIT,
      [WAVE_ACCESS_WAVE_REP_MATTER_PARAM]: RateMatter.WAVE_REP,
      ...(hasEligibleGroups && !groupSetSql
        ? { [WAVE_ACCESS_GROUP_IDS_PARAM]: eligibleGroupIds }
        : {})
    }
  };
}

function buildProfileLogReadAccessFilter(
  types: ProfileActivityLogType[] | undefined,
  eligibleGroupIds: string[],
  ctx: RequestContext,
  groupSetSql?: string
) {
  const waveAccess = buildProfileLogWaveAccessFilter({
    types: types,
    eligibleGroupIds: eligibleGroupIds,
    groupSetSql
  });
  // Profile-scoped drop logs expose their actor and raw author IDs. Keep
  // anonymous entries out of this surface before every branch's page limit.
  if (
    !types?.length ||
    types.some((type) => WAVE_SCOPED_DROP_LOG_TYPES.includes(type))
  ) {
    waveAccess.conditions.push(`(pa_logs.type not in (:anonymityDropLogTypes)
        or not exists (
          select 1 from ${COMPETITION_ENTRIES_TABLE} anonymous_log_entry
          join ${COMPETITIONS_TABLE} anonymous_log_competition
            on anonymous_log_competition.id = anonymous_log_entry.competition_id
          where anonymous_log_entry.drop_id = pa_logs.target_id
            and ${anonymousCompetitionEntrySql('anonymous_log_entry', 'anonymous_log_competition')}
            and anonymous_log_entry.submitter_id <> coalesce(:anonymityViewerId, '')
        ))`);
    waveAccess.params.anonymityDropLogTypes = [...WAVE_SCOPED_DROP_LOG_TYPES];
    waveAccess.params.anonymityViewerId =
      competitionAnonymityViewerId(ctx) ?? null;
  }

  return waveAccess;
}

export class ProfileActivityLogsDb extends LazyDbAccessCompatibleService {
  constructor(
    dbSupplier: () => SqlExecutor,
    private readonly userGroupsService: UserGroupsService
  ) {
    super(dbSupplier);
  }

  public async insertMany(
    logs: NewProfileActivityLog[],
    connectionHolder?: ConnectionWrapper<any>
  ) {
    if (!connectionHolder) {
      await this.db.executeNativeQueriesInTransaction(
        async (connectionHolder) => {
          await this.insertManyInConnection(logs, connectionHolder);
        }
      );
    } else {
      await this.insertManyInConnection(logs, connectionHolder);
    }
  }

  private async insertManyInConnection(
    logs: NewProfileActivityLog[],
    connectionHolder: ConnectionWrapper<any>
  ) {
    const currentTime = Time.now().toDate();
    await this.bulkInsertProfileActivityLogs(
      logs.map((it) => ({
        ...it,
        created_at: currentTime,
        id: ids.uniqueShortId()
      })),
      {
        connection: connectionHolder
      }
    );
  }

  public async insert(
    log: Omit<ProfileActivityLog, 'id' | 'created_at'>,
    connectionHolder: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start('ProfileActivityLogsDb->insert');
    try {
      const currentTime = await this.insertLogEntry(
        log,
        connectionHolder,
        timer
      );
      await this.touchLatestActivity(
        log.profile_id,
        currentTime,
        connectionHolder,
        timer
      );
    } finally {
      timer?.stop('ProfileActivityLogsDb->insert');
    }
  }

  public async insertLogEntry(
    log: Omit<ProfileActivityLog, 'id' | 'created_at'>,
    connectionHolder: ConnectionWrapper<any>,
    timer?: Timer
  ): Promise<Date> {
    timer?.start('ProfileActivityLogsDb->insertLogEntry');
    const currentTime = Time.now().toDate();
    try {
      await this.db.execute(
        `
    insert into ${PROFILES_ACTIVITY_LOGS_TABLE} (id, profile_id, target_id, contents, type, proxy_id, created_at, additional_data_1, additional_data_2)
    values (:id, :profile_id, :target_id, :contents, :type, :proxy_id, :currentTime, :additional_data_1, :additional_data_2)
    `,
        {
          ...log,
          currentTime,
          id: ids.uniqueShortId()
        },
        { wrappedConnection: connectionHolder }
      );
    } finally {
      timer?.stop('ProfileActivityLogsDb->insertLogEntry');
    }
    return currentTime;
  }

  public async touchLatestActivity(
    profileId: string,
    latestActivity: Date,
    connectionHolder?: ConnectionWrapper<any>,
    timer?: Timer
  ): Promise<void> {
    timer?.start('ProfileActivityLogsDb->touchLatestActivity');
    try {
      const touchLatestActivity = async () => {
        await this.db.execute(
          `insert into ${PROFILE_LATEST_LOG_TABLE} (profile_id, latest_activity) values (:profileId, :latestActivity) on duplicate key update latest_activity = greatest(latest_activity, :latestActivity)`,
          { profileId, latestActivity },
          connectionHolder ? { wrappedConnection: connectionHolder } : undefined
        );
      };

      if (connectionHolder) {
        await touchLatestActivity();
        return;
      }

      await this.executeWithProfileLatestRetry(touchLatestActivity);
    } finally {
      timer?.stop('ProfileActivityLogsDb->touchLatestActivity');
    }
  }

  private async executeWithProfileLatestRetry(
    executable: () => Promise<void>
  ): Promise<void> {
    for (
      let attempt = 0;
      attempt <= PROFILE_LATEST_LOG_RETRY_DELAYS_MS.length;
      attempt++
    ) {
      try {
        await executable();
        return;
      } catch (error) {
        if (
          !this.isRetryableProfileLatestLogError(error) ||
          attempt === PROFILE_LATEST_LOG_RETRY_DELAYS_MS.length
        ) {
          throw error;
        }
        await this.sleep(this.getProfileLatestRetryDelayMs(attempt));
      }
    }
  }

  private getProfileLatestRetryDelayMs(attempt: number): number {
    return (
      PROFILE_LATEST_LOG_RETRY_DELAYS_MS[attempt] +
      randomInt(PROFILE_LATEST_LOG_RETRY_JITTER_MS)
    );
  }

  private isRetryableProfileLatestLogError(error: unknown): boolean {
    if (!error || typeof error !== 'object' || !('code' in error)) {
      return false;
    }
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && PROFILE_LATEST_LOG_RETRY_CODES.has(code);
  }

  private async sleep(milliseconds: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  public async searchNicLogs(
    search: ProfileNicActivitySearch,
    eligibleGroupIds: string[],
    ctx: RequestContext,
    activity?: RatingActivity
  ) {
    const access = buildProfileLogReadAccessFilter(
      search.types,
      eligibleGroupIds,
      ctx
    );
    const query = buildProfileNicActivityQuery(search, access);
    if (!query) {
      return { logs: [], nextPosition: null };
    }
    const merged = withRatingActivity(query, activity, 'DESC', {
      after: search.after
    });
    const rows = await this.db.execute<
      ProfileActivityLog & { nic_cursor_created_at: string | null }
    >(merged.sql, merged.params);
    const last = rows[search.size - 1];
    return {
      logs: rows
        .slice(0, search.size)
        .map(({ nic_cursor_created_at: _cursorTime, ...row }) => ({
          ...row,
          created_at: new Date(row.created_at)
        })),
      nextPosition:
        rows.length > search.size && last
          ? { id: last.id, createdAt: last.nic_cursor_created_at }
          : null
    };
  }

  public async searchLogs(
    request: ProfileLogSearchParams,
    ctx: RequestContext
  ): Promise<ProfileActivityLog[]> {
    const type = withoutVoteLogTypes(request.type);
    if (request.type?.length && !type.length) {
      return [];
    }
    const params: ProfileLogSearchParams = { ...request, type };
    ctx.timer?.start(`${this.constructor.name}->searchLogs`);
    const allTypes = !type.length;

    const DEFAULT_PAGE_SIZE = 200;

    const page = params.pageRequest.page;
    const page_size =
      params.pageRequest.page_size < 1
        ? DEFAULT_PAGE_SIZE
        : params.pageRequest.page_size > PROFILE_LOGS_MAX_PAGE_SIZE
          ? PROFILE_LOGS_MAX_PAGE_SIZE
          : params.pageRequest.page_size;

    const offsetVal = (page - 1) * page_size;
    // Never fill a page beyond the site's bounded prefix with chain rows alone.
    // Include the has-next sentinel only when the next row remains reachable.
    const network = params.ratingActivity?.direction === 'network';
    if (
      network &&
      (!Number.isSafeInteger(offsetVal) ||
        offsetVal < 0 ||
        offsetVal >= ACTIVITY_BRANCH_LIMIT)
    ) {
      ctx.timer?.stop(`${this.constructor.name}->searchLogs`);
      return [];
    }
    const limitVal = network
      ? Math.min(page_size + 1, ACTIVITY_BRANCH_LIMIT - offsetVal)
      : page_size + 1;

    // --- Helpers -------------------------------------------------------------

    const orderDir = params.order?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    // We’ll fetch IDs+created_at in each branch, then join once at the end.
    // Size each branch limit only as large as needed for the page we’ll return.
    // A small cushion (~1.5× spread over branches) handles interleaving across branches.
    const numBranches = params.profile_id
      ? params.includeProfileIdToIncoming
        ? 3
        : 2
      : 1;

    // The merged page can draw all its site rows from one branch.
    const branchCushion = params.ratingActivity ? numBranches : 1.5;
    const perBranchLimit = Math.min(
      Math.max(
        // at least a few rows per branch
        16,
        Math.ceil(
          ((limitVal + offsetVal) * branchCushion) / Math.max(1, numBranches)
        )
      ),
      ACTIVITY_BRANCH_LIMIT
    );

    // Correct index names per branch (IMPORTANT: use index *names*, not columns)
    const indexNameForMatchColumn: Record<string, string> = {
      profile_id: 'idx_pal_profile_type_created_at', // (profile_id, type, created_at)
      proxy_id: 'idx_pal_proxy_type_created_at', // (proxy_id,   type, created_at) <-- add this
      target_id: 'idx_pal_target_type_created_at' // (target_id,  type, created_at) <-- add this
    };

    // Fallbacks if you haven’t created the two new indexes yet:
    const fallbackIndexForMatchColumn: Record<string, string> = {
      proxy_id: 'IDX_9b160d0fc9a4d05fcf63bc5b7c', // (proxy_id, additional_data_1, type, created_at)
      target_id: 'IDX_9977cecaf54d9afa5cf1407f22' // (target_id, additional_data_1, type, created_at)
    };

    const groupPieces = await (async () => {
      if (!params.group_id)
        return { join: '', where: '', params: {} as Record<string, any> };
      const viewResult = await this.userGroupsService.getSqlAndParamsByGroupId(
        params.group_id,
        ctx
      );
      if (viewResult === null)
        return { join: '', where: '', params: {} as Record<string, any> }; // nothing to filter
      return {
        join: ` JOIN ${UserGroupsService.GENERATED_VIEW} group_view ON group_view.profile_id = pa_logs.profile_id `,
        where: viewResult.sql || '',
        params: { ...(viewResult.params || {}) }
      };
    })();

    // The viewer's groups go in once, as a shared table, instead of in every
    // branch and type sub-branch (up to 3 x N x 4 copies).
    const sharedViewerGroups =
      params.viewer_eligible_group_ids.length > 0 &&
      (await viewerGroupsCteSupported(this.db, VIEWER_GROUP_COLUMN_TABLES))
        ? await viewerGroupSets.source(
            this.db,
            VIEWER_GROUPS_CTE,
            params.viewer_eligible_group_ids
          )
        : undefined;
    const waveAccess = buildProfileLogReadAccessFilter(
      params.type,
      params.viewer_eligible_group_ids,
      ctx,
      sharedViewerGroups?.setSql
    );
    Object.assign(waveAccess.params, sharedViewerGroups?.params);
    const viewerGroupsCteSql = sharedViewerGroups
      ? `${sharedViewerGroups.cteSql},`
      : '';
    if (allTypes) {
      try {
        return await this.searchAllTypes(params, {
          groupPieces,
          waveAccess,
          viewerGroupsCteSql,
          orderDir,
          perBranchLimit,
          offsetVal,
          limitVal
        });
      } finally {
        ctx.timer?.stop(`${this.constructor.name}->searchLogs`);
      }
    }

    // Build one branch that returns only (id, created_at)
    const buildIdsBranch = (
      matchColumn: 'profile_id' | 'proxy_id' | 'target_id'
    ) => {
      const p: Record<string, any> = {
        ...groupPieces.params,
        ...waveAccess.params
      };
      const paramPrefix = `b_${matchColumn}`;

      // Choose the best available index; prefer the new composite, otherwise fallback
      const idxName =
        indexNameForMatchColumn[matchColumn] ||
        fallbackIndexForMatchColumn[matchColumn];

      const baseConditions: string[] = [];
      baseConditions.push(
        `pa_logs.${matchColumn} = :${paramPrefix}_profile_id`
      );
      p[`${paramPrefix}_profile_id`] = params.profile_id;

      if (params.rating_matter) {
        baseConditions.push(
          `pa_logs.additional_data_1 = :${paramPrefix}_rating_matter`
        );
        p[`${paramPrefix}_rating_matter`] = params.rating_matter;
      }
      if (params.category) {
        baseConditions.push(
          `pa_logs.additional_data_2 = :${paramPrefix}_rating_category`
        );
        p[`${paramPrefix}_rating_category`] = params.category;
      }
      if (params.target_id) {
        baseConditions.push(`pa_logs.target_id = :${paramPrefix}_target_id`);
        p[`${paramPrefix}_target_id`] = params.target_id;
      }
      baseConditions.push(...waveAccess.conditions);

      const buildSingleTypeSelect = (typeParamName?: string) => {
        let typeCondition = '';
        if (typeParamName) {
          typeCondition = ` AND pa_logs.type = :${typeParamName}`;
        }
        return `
          SELECT pa_logs.id, pa_logs.created_at
          FROM ${PROFILES_ACTIVITY_LOGS_TABLE} pa_logs FORCE INDEX (${idxName})
          ${groupPieces.join}
          WHERE ${baseConditions.join(' AND ')}${typeCondition}
          ORDER BY pa_logs.created_at ${orderDir}, pa_logs.id ${orderDir}
          LIMIT ${perBranchLimit}
        `;
      };

      // For multi-type filters, fan out by type and limit each type branch first.
      // This avoids large IN-range scans on hot profiles while preserving exact top-K semantics.
      if (params.type?.length && params.type.length > 1) {
        const typeBranches: string[] = [];
        params.type.forEach((type, idx) => {
          const typeParamName = `${paramPrefix}_type_${idx}`;
          p[typeParamName] = type;
          typeBranches.push(`(${buildSingleTypeSelect(typeParamName)})`);
        });
        let sql = '';
        if (groupPieces.where) sql += `${groupPieces.where} `;
        sql += `
          SELECT ids_by_type.id, ids_by_type.created_at
          FROM (
            ${typeBranches.join('\nUNION ALL\n')}
          ) ids_by_type
          ORDER BY ids_by_type.created_at ${orderDir}, ids_by_type.id ${orderDir}
          LIMIT ${perBranchLimit}
        `;
        return { sql, params: p };
      }

      // Single type (or no type) keeps the simpler path.
      let sql = '';
      if (groupPieces.where) sql += `${groupPieces.where} `;
      if (params.type?.length === 1) {
        const typeParamName = `${paramPrefix}_type_0`;
        p[typeParamName] = params.type[0];
        sql += buildSingleTypeSelect(typeParamName);
      } else {
        sql += buildSingleTypeSelect();
      }
      return { sql, params: p };
    };

    // --- Build the query -----------------------------------------------------

    let finalSql: string;
    let finalParams: Record<string, any>;

    if (params.profile_id) {
      const branches: string[] = [];
      const branchParams: Record<string, any>[] = [];

      const cols: ('profile_id' | 'proxy_id' | 'target_id')[] =
        params.includeProfileIdToIncoming
          ? ['profile_id', 'proxy_id', 'target_id']
          : ['profile_id', 'proxy_id'];

      for (const c of cols) {
        const b = buildIdsBranch(c);
        branches.push(`(${b.sql})`);
        branchParams.push(b.params);
      }

      // UNION only ids+created_at, then fetch rows once
      finalSql = `
      WITH ${viewerGroupsCteSql} ids AS (
        ${branches.join('\nUNION ALL\n')}
      )
      SELECT pa_logs.*
      FROM ${PROFILES_ACTIVITY_LOGS_TABLE} pa_logs
      JOIN ids USING (id)
      ORDER BY pa_logs.created_at ${orderDir}, pa_logs.id ${orderDir}
      LIMIT :limit OFFSET :offset
    `;

      finalParams = { limit: limitVal, offset: offsetVal };
      for (const bp of branchParams) {
        for (const [k, v] of Object.entries(bp)) finalParams[k] = v;
      }
    } else {
      // No profile_id: single scan path (keep it simple)
      const p: Record<string, any> = {
        ...groupPieces.params,
        ...waveAccess.params
      };

      let single = '';
      if (groupPieces.where) single += `${groupPieces.where} `;

      single += `
      SELECT pa_logs.id, pa_logs.created_at
      FROM ${PROFILES_ACTIVITY_LOGS_TABLE} pa_logs
      ${groupPieces.join}
      WHERE 1=1
    `;

      if (params.rating_matter) {
        single += ` AND pa_logs.additional_data_1 = :rating_matter`;
        p.rating_matter = params.rating_matter;
      }
      if (params.category) {
        single += ` AND pa_logs.additional_data_2 = :rating_category`;
        p.rating_category = params.category;
      }
      if (params.target_id) {
        single += ` AND pa_logs.target_id = :target_id`;
        p.target_id = params.target_id;
      }
      if (params.type?.length) {
        single += ` AND pa_logs.type IN (:type)`;
        p.type = params.type;
      }
      single += waveAccess.conditions
        .map((condition) => ` AND ${condition}`)
        .join('');

      // If this path is hot, add a compound index that matches those filters.
      single += ` ORDER BY pa_logs.created_at ${orderDir}, pa_logs.id ${orderDir} LIMIT ${perBranchLimit}`;

      finalSql = `
      WITH ${viewerGroupsCteSql} ids AS (
        ${single}
      )
      SELECT pa_logs.*
      FROM ${PROFILES_ACTIVITY_LOGS_TABLE} pa_logs
      JOIN ids USING (id)
      ORDER BY pa_logs.created_at ${orderDir}, pa_logs.id ${orderDir}
      LIMIT :limit OFFSET :offset
    `;

      finalParams = { ...p, limit: limitVal, offset: offsetVal };
    }

    const merged = withRatingActivity(
      { sql: finalSql, params: finalParams },
      params.ratingActivity,
      orderDir
    );
    const rows = await this.db.execute<
      Omit<ProfileActivityLog, 'created_at'> & { created_at: string }
    >(merged.sql, merged.params);

    const result = rows.map((r) => ({
      ...r,
      created_at: new Date(r.created_at)
    }));

    ctx.timer?.stop(`${this.constructor.name}->searchLogs`);
    return result;
  }

  /** Without a type filter, limit each actor branch before merging. Apply
   * visibility before limits. Stored DROP_VOTE_EDIT rows stay out. */
  private async searchAllTypes(
    params: ProfileLogSearchParams,
    {
      groupPieces,
      waveAccess,
      viewerGroupsCteSql,
      orderDir,
      perBranchLimit,
      offsetVal,
      limitVal
    }: {
      groupPieces: {
        where: string;
        join: string;
        params: Record<string, unknown>;
      };
      waveAccess: { conditions: string[]; params: Record<string, unknown> };
      viewerGroupsCteSql: string;
      orderDir: 'ASC' | 'DESC';
      perBranchLimit: number;
      offsetVal: number;
      limitVal: number;
    }
  ): Promise<ProfileActivityLog[]> {
    const filters = [...waveAccess.conditions];
    if (params.rating_matter)
      filters.push('pa_logs.additional_data_1 = :ratingMatter');
    if (params.category) filters.push('pa_logs.additional_data_2 = :category');
    if (params.target_id) filters.push('pa_logs.target_id = :targetId');
    const actorColumns = ['profile_id', 'proxy_id'];
    if (params.includeProfileIdToIncoming) actorColumns.push('target_id');
    const actorFilters = params.profile_id
      ? actorColumns.map((column) => `pa_logs.${column} = :profileId`)
      : ['1 = 1'];
    const columns = profileActivityLogColumns
      .map((column) => `pa_logs.${column}`)
      .join(', ');
    const branches = actorFilters.map(
      (actor) => `(
        ${groupPieces.where}
        select ${columns} from ${PROFILES_ACTIVITY_LOGS_TABLE} pa_logs ${groupPieces.join}
        where ${["pa_logs.type <> 'DROP_VOTE_EDIT'", actor, ...filters].join(' and ')}
        order by pa_logs.created_at ${orderDir}, pa_logs.id ${orderDir}
        limit :branchLimit
      )`
    );
    const merged = withRatingActivity(
      {
        sql: `with ${viewerGroupsCteSql} candidates as (${branches.join(' union all ')})
       select * from candidates
       order by created_at ${orderDir}, id ${orderDir}
       limit :limit offset :offset`,
        params: {
          ...groupPieces.params,
          ...waveAccess.params,
          branchLimit: perBranchLimit,
          limit: limitVal,
          offset: offsetVal,
          ratingMatter: params.rating_matter,
          category: params.category,
          targetId: params.target_id,
          profileId: params.profile_id
        }
      },
      params.ratingActivity,
      orderDir
    );
    const rows = await this.db.execute<
      Omit<ProfileActivityLog, 'created_at'> & { created_at: string }
    >(merged.sql, merged.params);
    return rows.map((row) => ({
      ...row,
      created_at: new Date(row.created_at)
    }));
  }

  async changeSourceProfileIdInLogs(
    param: {
      newSourceId: string;
      oldSourceId: string;
    },
    connectionHolder: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `
      update ${PROFILES_ACTIVITY_LOGS_TABLE} set profile_id = :newSourceId where profile_id = :oldSourceId
      `,
      param,
      { wrappedConnection: connectionHolder }
    );
    await this.db.execute(
      `update ${COMPETITION_VOTE_HISTORY_TABLE} set activity_profile_id = :newSourceId
       where activity_profile_id = :oldSourceId`,
      param,
      { wrappedConnection: connectionHolder }
    );
    await this.db.execute(
      `update ${COMPETITION_VOTE_HISTORY_TABLE} set activity_author_id = :newSourceId
       where activity_author_id = :oldSourceId`,
      param,
      { wrappedConnection: connectionHolder }
    );
    try {
      await this.db.execute(
        `
      update ${PROFILE_LATEST_LOG_TABLE} set profile_id = :newSourceId where profile_id = :oldSourceId
      `,
        param,
        { wrappedConnection: connectionHolder }
      );
    } catch (e) {
      const dbError = e as { code?: string };
      if (dbError.code === 'ER_DUP_ENTRY') {
        await this.db.execute(
          `delete from ${PROFILE_LATEST_LOG_TABLE} where profile_id = :oldSourceId`,
          param,
          { wrappedConnection: connectionHolder }
        );
        await this.db.execute(
          `update ${PROFILE_LATEST_LOG_TABLE} set latest_activity = NOW() where profile_id = :newSourceId`,
          param,
          { wrappedConnection: connectionHolder }
        );
      } else {
        throw e;
      }
    }
    await this.db.execute(
      `
      update ${PROFILES_ACTIVITY_LOGS_TABLE} set additional_data_1 = :newSourceId where type in ('${ProfileActivityLogType.DROP_CLAPPED}', '${ProfileActivityLogType.DROP_VOTE_EDIT}') and additional_data_1 = :oldSourceId
      `,
      param,
      { wrappedConnection: connectionHolder }
    );
  }

  async changeTargetProfileIdInLogs(
    param: {
      newSourceId: string;
      oldSourceId: string;
    },
    connectionHolder: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `
      update ${PROFILES_ACTIVITY_LOGS_TABLE} set target_id = :newSourceId where target_id = :oldSourceId and type in (:types)
      `,
      {
        ...param,
        types: Object.values(ProfileActivityLogType).filter(
          (t) => !isTargetOfTypeDrop(t)
        )
      },
      { wrappedConnection: connectionHolder }
    );
  }

  async bulkInsertProfileActivityLogs(
    logs: ProfileActivityLog[],
    ctx: RequestContext
  ) {
    if (!logs.length) {
      return;
    }
    ctx.timer?.start(`${this.constructor.name}->bulkInsertProfileCreationLogs`);
    const sql = `
        insert into ${PROFILES_ACTIVITY_LOGS_TABLE} (
           id, 
           profile_id, 
           target_id, 
           contents, 
           type,
           proxy_id, 
           created_at,
           additional_data_1,
           additional_data_2
        ) values ${logs
          .map(
            (log) =>
              `(${[
                log.id,
                log.profile_id,
                log.target_id,
                log.contents,
                log.type,
                log.proxy_id,
                log.created_at,
                log.additional_data_1,
                log.additional_data_2
              ]
                .map((it) => mysql.escape(it))
                .join(', ')})`
          )
          .join(', ')}
    `;
    await this.db.execute(sql, undefined, {
      wrappedConnection: ctx.connection
    });
    const profileIds = logs.reduce((acc, log) => {
      acc.add(log.profile_id);
      return acc;
    }, new Set<string>());
    const currentTime = Time.now().toDate();
    const latestLogsSql = `
        insert into ${PROFILE_LATEST_LOG_TABLE} (profile_id, latest_activity) values ${Array.from(
          profileIds
        )
          .map(
            (profileId) =>
              `(${[profileId, currentTime]
                .map((it) => mysql.escape(it))
                .join(', ')})`
          )
          .join(
            ', '
          )} ON DUPLICATE KEY UPDATE latest_activity = VALUES(latest_activity)
    `;
    await this.db.execute(latestLogsSql, undefined, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop(`${this.constructor.name}->bulkInsertProfileCreationLogs`);
  }
}

export type NewProfileActivityLog = Omit<
  ProfileActivityLog,
  'id' | 'created_at'
>;

export interface ProfileLogSearchParams {
  ratingActivity?: RatingActivity;
  readonly group_id: string | null;
  // Read-context groups of the viewer; empty for anonymous viewers.
  readonly viewer_eligible_group_ids: string[];
  profile_id?: string;
  target_id?: string;
  rating_matter?: RateMatter;
  type?: ProfileActivityLogType[];
  pageRequest: PageRequest;
  includeProfileIdToIncoming: boolean;
  category?: string;
  order: 'asc' | 'desc';
}

export const profileActivityLogsDb = new ProfileActivityLogsDb(
  dbSupplier,
  userGroupsService
);
