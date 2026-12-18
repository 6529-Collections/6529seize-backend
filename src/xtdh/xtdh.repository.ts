import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../sql-executor';
import { RequestContext } from '../request.context';
import {
  ADDRESS_CONSOLIDATION_KEY,
  EXTERNAL_INDEXED_CONTRACTS_TABLE,
  EXTERNAL_INDEXED_OWNERSHIP_721_HISTORY_TABLE,
  IDENTITIES_TABLE,
  XTDH_GRANT_TOKENS_TABLE,
  XTDH_GRANTS_TABLE,
  XTDH_STATS_META_TABLE,
  XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX,
  XTDH_TOKEN_STATS_TABLE_PREFIX
} from '@/constants';
import { Logger } from '../logging';
import { Time } from '../time';
import {
  XTdhGrantEntity,
  XTdhGrantStatus,
  XTdhGrantTokenMode
} from '../entities/IXTdhGrant';
import { collections } from '../collections';
import { XTdhStatsMetaEntity } from '../entities/IXTdhStatsMeta';
import { NotFoundException } from '../exceptions';
import { XTdhGrantTokenEntity } from '../entities/IXTdhGrantToken';
import { PageSortDirection } from '../api-serverless/src/page-request';

export class XTdhRepository extends LazyDbAccessCompatibleService {
  private readonly logger = Logger.get(this.constructor.name);

  public async getStatsMetaOrNull(
    ctx: RequestContext
  ): Promise<XTdhStatsMetaEntity | null> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getStatsMetaOrNull`);
      return this.db.oneOrNull<XTdhStatsMetaEntity>(
        `select * from ${XTDH_STATS_META_TABLE} where id = 1`
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getStatsMetaOrNull`);
    }
  }

  private async getActiveStatsTables(ctx: RequestContext): Promise<{
    tokenStatsTable: string;
    grantStatsTable: string;
  }> {
    const slot = await this.getActiveStatsSlot(ctx);
    return {
      tokenStatsTable: `${XTDH_TOKEN_STATS_TABLE_PREFIX}${slot}`,
      grantStatsTable: `${XTDH_TOKEN_GRANT_STATS_TABLE_PREFIX}${slot}`
    };
  }

  private async getActiveStatsSlot(ctx: RequestContext): Promise<'a' | 'b'> {
    const meta = await this.getStatsMetaOrThrow(ctx);
    return meta.active_slot;
  }

  private async getStatsMetaOrThrow(
    ctx: RequestContext
  ): Promise<XTdhStatsMetaEntity> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getStatsMetaOrThrow`);
      const meta = await this.getStatsMetaOrNull(ctx);
      if (!meta) {
        throw new NotFoundException(
          `${XTDH_STATS_META_TABLE} is missing an entry`
        );
      }
      return meta;
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getStatsMetaOrThrow`);
    }
  }

  async getXTdhCollections(
    {
      identityId,
      collectionName,
      offset,
      limit,
      sort,
      order
    }: {
      identityId: string | null;
      collectionName: string | null;
      offset: number;
      limit: number;
      sort: 'xtdh' | 'xtdh_rate';
      order: 'ASC' | 'DESC';
    },
    ctx: RequestContext
  ): Promise<
    Array<{
      contract: string;
      collection_name: string | null;
      xtdh: number;
      xtdh_rate: number;
      total_token_count: number;
      active_token_count: number;
      total_contributors_count: number;
      active_contributors_count: number;
    }>
  > {
    try {
      ctx.timer?.start(`${this.constructor.name}->getXTdhCollections`);
      const { tokenStatsTable, grantStatsTable } =
        await this.getActiveStatsTables(ctx);

      const collectionNameLike = collectionName?.length
        ? `%${collectionName}%`
        : null;
      // --- FAST PATH: global leaderboard (no identity filter) ---
      if (!identityId) {
        const sql = `
        WITH
        coll_agg AS (
          SELECT
            s.\`partition\`,
            c.collection_name,
            SUM(s.xtdh_total)      AS xtdh,
            SUM(s.xtdh_rate_daily) AS xtdh_rate
          FROM ${tokenStatsTable} s
          JOIN ${EXTERNAL_INDEXED_CONTRACTS_TABLE} c on s.\`partition\` = c.\`partition\`
          GROUP BY s.\`partition\`
        ),

        token_totals AS (
          SELECT
            s.\`partition\`,
            COUNT(*) AS total_token_count
          FROM ${tokenStatsTable} s
          WHERE s.xtdh_total > 0
          GROUP BY s.\`partition\`
        ),

        token_active AS (
          SELECT
            s.\`partition\`,
            COUNT(*) AS active_token_count
          FROM ${tokenStatsTable} s
          WHERE s.xtdh_rate_daily > 0
          GROUP BY s.\`partition\`
        ),

        contrib_base AS (
          SELECT DISTINCT
            gts.\`partition\`,
            g.grantor_id,
            (gts.xtdh_rate_daily > 0) AS contributed_last_midnight
          FROM ${grantStatsTable} gts
          JOIN ${XTDH_GRANTS_TABLE} g
            ON g.id = gts.grant_id
          WHERE g.status = '${XTdhGrantStatus.GRANTED}'
            AND gts.xtdh_total > 0
        ),

        total_contrib AS (
          SELECT
            cb.\`partition\`,
            COUNT(DISTINCT cb.grantor_id) AS total_contributors_count
          FROM contrib_base cb
          GROUP BY cb.\`partition\`
        ),

        active_contrib AS (
          SELECT
            cb.\`partition\`,
            COUNT(DISTINCT cb.grantor_id) AS active_contributors_count
          FROM contrib_base cb
          WHERE cb.contributed_last_midnight = 1
          GROUP BY cb.\`partition\`
        )

        SELECT
          ca.\`partition\`,
          ca.collection_name,
          ca.xtdh,
          ca.xtdh_rate,
          COALESCE(tt.total_token_count, 0)          AS total_token_count,
          COALESCE(ta.active_token_count, 0)         AS active_token_count,
          COALESCE(tc.total_contributors_count, 0)   AS total_contributors_count,
          COALESCE(ac.active_contributors_count, 0)  AS active_contributors_count
        FROM coll_agg ca
        LEFT JOIN token_totals   tt ON tt.\`partition\` = ca.\`partition\`
        LEFT JOIN token_active   ta ON ta.\`partition\` = ca.\`partition\`
        LEFT JOIN total_contrib  tc ON tc.\`partition\` = ca.\`partition\`
        LEFT JOIN active_contrib ac ON ac.\`partition\` = ca.\`partition\` 
        ${collectionNameLike ? `WHERE ca.collection_name LIKE :collectionNameLike` : ``}
        ORDER BY ${sort} ${order}
        LIMIT :limit OFFSET :offset
      `;

        const rows = await this.db.execute<{
          partition: string;
          collection_name: string | null;
          xtdh: number;
          xtdh_rate: number;
          total_token_count: number;
          active_token_count: number;
          total_contributors_count: number;
          active_contributors_count: number;
        }>(
          sql,
          { limit, offset, collectionNameLike },
          { wrappedConnection: ctx.connection }
        );

        return rows.map((it) => ({
          contract: it.partition.substring(2),
          collection_name: it.collection_name,
          xtdh: +it.xtdh,
          xtdh_rate: +it.xtdh_rate,
          total_token_count: +it.total_token_count,
          active_token_count: +it.active_token_count,
          total_contributors_count: +it.total_contributors_count,
          active_contributors_count: +it.active_contributors_count
        }));
      }

      const sqlWithIdentity = `
      WITH ts AS (
        SELECT
          s.\`partition\`,
          s.token_id,
          s.owner,
          s.xtdh_total,
          s.xtdh_rate_daily,
          s.grant_count
        FROM ${tokenStatsTable} s
        LEFT JOIN ${ADDRESS_CONSOLIDATION_KEY} ack
          ON ack.address = s.owner
        LEFT JOIN ${IDENTITIES_TABLE} i
          ON i.consolidation_key = ack.consolidation_key
        WHERE (:identityId IS NULL OR i.profile_id = :identityId)
      ),

      coll_agg AS (
        SELECT
          ts.\`partition\`,
          c.collection_name,
          SUM(ts.xtdh_total)      AS xtdh,
          SUM(ts.xtdh_rate_daily) AS xtdh_rate
        FROM ts
        JOIN ${EXTERNAL_INDEXED_CONTRACTS_TABLE} c on ts.\`partition\` = c.\`partition\`
        GROUP BY ts.\`partition\`, c.collection_name
      ),

      token_totals AS (
        SELECT
          ts.\`partition\`,
          COUNT(*) AS total_token_count
        FROM ts
        WHERE ts.xtdh_total > 0
        GROUP BY ts.\`partition\`
      ),

      token_active AS (
        SELECT
          ts.\`partition\`,
          COUNT(*) AS active_token_count
        FROM ts
        WHERE ts.xtdh_rate_daily > 0
        GROUP BY ts.\`partition\`
      ),

      contrib_base AS (
        SELECT DISTINCT
          ts.\`partition\`,
          g.grantor_id,
          (gts.xtdh_rate_daily > 0) AS contributed_last_midnight
        FROM ts
        JOIN ${grantStatsTable} gts
          ON gts.\`partition\` = ts.\`partition\`
         AND gts.token_id    = ts.token_id
        JOIN ${XTDH_GRANTS_TABLE} g
          ON g.id = gts.grant_id
        WHERE g.status = '${XTdhGrantStatus.GRANTED}'
      ),

      total_contrib AS (
        SELECT
          cb.\`partition\`,
          COUNT(DISTINCT cb.grantor_id) AS total_contributors_count
        FROM contrib_base cb
        GROUP BY cb.\`partition\`
      ),

      active_contrib AS (
        SELECT
          cb.\`partition\`,
          COUNT(DISTINCT cb.grantor_id) AS active_contributors_count
        FROM contrib_base cb
        WHERE cb.contributed_last_midnight = 1
        GROUP BY cb.\`partition\`
      )

      SELECT
        ca.\`partition\`,
        ca.collection_name,
        ca.xtdh,
        ca.xtdh_rate,
        COALESCE(tt.total_token_count, 0)          AS total_token_count,
        COALESCE(ta.active_token_count, 0)         AS active_token_count,
        COALESCE(tc.total_contributors_count, 0)   AS total_contributors_count,
        COALESCE(ac.active_contributors_count, 0)  AS active_contributors_count
      FROM coll_agg ca
      LEFT JOIN token_totals   tt ON tt.\`partition\` = ca.\`partition\`
      LEFT JOIN token_active   ta ON ta.\`partition\` = ca.\`partition\`
      LEFT JOIN total_contrib  tc ON tc.\`partition\` = ca.\`partition\`
      LEFT JOIN active_contrib ac ON ac.\`partition\` = ca.\`partition\`
      ${collectionNameLike ? `WHERE ca.collection_name LIKE :collectionNameLike` : ``}
      ORDER BY ${sort} ${order}
      LIMIT :limit OFFSET :offset
    `;

      const rows = await this.db.execute<{
        partition: string;
        collection_name: string | null;
        xtdh: number;
        xtdh_rate: number;
        total_token_count: number;
        active_token_count: number;
        total_contributors_count: number;
        active_contributors_count: number;
      }>(
        sqlWithIdentity,
        { identityId, limit, offset, collectionNameLike },
        { wrappedConnection: ctx.connection }
      );

      return rows.map((it) => ({
        contract: it.partition.substring(2),
        collection_name: it.collection_name,
        xtdh: +it.xtdh,
        xtdh_rate: +it.xtdh_rate,
        total_token_count: +it.total_token_count,
        active_token_count: +it.active_token_count,
        total_contributors_count: +it.total_contributors_count,
        active_contributors_count: +it.active_contributors_count
      }));
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getXTdhCollections`);
    }
  }

  async getXTdhTokens(
    {
      identityId,
      contract,
      tokenId,
      offset,
      limit,
      sort,
      order
    }: {
      identityId: string | null;
      contract: string | null;
      tokenId: number | null;
      offset: number | null;
      limit: number | null;
      sort: 'xtdh' | 'xtdh_rate';
      order: 'ASC' | 'DESC';
    },
    ctx: RequestContext
  ): Promise<
    Array<{
      contract: string;
      token_id: number;
      owner_id: string;
      xtdh: number;
      xtdh_rate: number;
      total_contributor_count: number;
      active_contributor_count: number;
    }>
  > {
    const partition = contract ? `1:${contract}` : null;

    try {
      ctx.timer?.start(`${this.constructor.name}->getXTdhTokens`);

      const { tokenStatsTable } = await this.getActiveStatsTables(ctx);

      const sql = `
      SELECT
        s.\`partition\`,
        s.token_id,
        s.owner AS owner_id,
        s.xtdh_total      AS xtdh,
        s.xtdh_rate_daily AS xtdh_rate,
        s.total_contributor_count,
        s.active_contributor_count
      FROM ${tokenStatsTable} s
      LEFT JOIN ${ADDRESS_CONSOLIDATION_KEY} ack
        ON ack.address = s.owner
      LEFT JOIN ${IDENTITIES_TABLE} i
        ON i.consolidation_key = ack.consolidation_key
      WHERE (:identityId IS NULL OR i.profile_id = :identityId)
        AND (:partition  IS NULL OR s.\`partition\` = :partition)
        AND (:tokenId    IS NULL OR s.token_id    = :tokenId)
      ORDER BY ${sort} ${order}
      LIMIT :limit OFFSET :offset
    `;

      const rows = await this.db.execute<{
        partition: string;
        token_id: number;
        owner_id: string;
        xtdh: number;
        xtdh_rate: number;
        total_contributor_count: number;
        active_contributor_count: number;
      }>(
        sql,
        { identityId, partition, tokenId, limit, offset },
        { wrappedConnection: ctx.connection }
      );

      return rows.map((it) => ({
        contract: it.partition.substring(2),
        owner_id: it.owner_id,
        token_id: +it.token_id,
        xtdh: +it.xtdh,
        xtdh_rate: +it.xtdh_rate,
        total_contributor_count: +it.total_contributor_count,
        active_contributor_count: +it.active_contributor_count
      }));
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getXTdhTokens`);
    }
  }

  async getTokenContributors(
    {
      token,
      contract,
      groupBy,
      offset,
      limit,
      sort,
      order
    }: {
      token: number;
      contract: string;
      groupBy: 'grant' | 'grantor';
      offset: number | null;
      limit: number | null;
      sort: 'xtdh' | 'xtdh_rate';
      order: 'ASC' | 'DESC';
    },
    ctx: RequestContext
  ): Promise<
    Array<{
      grant_id?: string;
      grantor_id?: string;
      total_grant_count: number;
      active_grant_count: number;
      xtdh: number;
      xtdh_rate: number;
    }>
  > {
    const partition = `1:${contract}`;

    try {
      ctx.timer?.start(`${this.constructor.name}->getTokenContributors`);
      const { grantStatsTable } = await this.getActiveStatsTables(ctx);

      const selectPart =
        groupBy === 'grant'
          ? `
      SELECT
        tg.grant_id,
        gr.grantor_id AS grantor_id,
        tg.xtdh_total      AS xtdh,
        tg.xtdh_rate_daily AS xtdh_rate,
        1                  AS total_grant_count,
        CASE WHEN tg.xtdh_rate_daily > 0 THEN 1 ELSE 0 END AS active_grant_count
      FROM token_grants tg
      JOIN ${XTDH_GRANTS_TABLE} gr
        ON gr.id = tg.grant_id
    `
          : `
      SELECT
        gr.grantor_id AS grantor_id,
        COUNT(*) AS total_grant_count,
        SUM(CASE WHEN tg.xtdh_rate_daily > 0 THEN 1 ELSE 0 END) AS active_grant_count,
        SUM(tg.xtdh_total)      AS xtdh,
        SUM(tg.xtdh_rate_daily) AS xtdh_rate
      FROM token_grants tg
      JOIN ${XTDH_GRANTS_TABLE} gr
        ON gr.id = tg.grant_id
      GROUP BY gr.grantor_id
    `;

      const sql = `
        WITH token_grants AS (
          SELECT
            gts.grant_id,
            gts.xtdh_total,
            gts.xtdh_rate_daily
          FROM ${grantStatsTable} gts
          WHERE gts.\`partition\` = :partition
            AND gts.token_id      = :token_id
        ) ${selectPart}
        ORDER BY ${sort} ${order}
        LIMIT :limit OFFSET :offset
      `;

      const rows = await this.db.execute<{
        grant_id?: string;
        grantor_id?: string;
        total_grant_count: number;
        active_grant_count: number;
        xtdh: number;
        xtdh_rate: number;
      }>(
        sql,
        { partition, token_id: token, limit, offset },
        { wrappedConnection: ctx.connection }
      );

      return rows.map((it) => ({
        grant_id: it.grant_id,
        grantor_id: it.grantor_id,
        total_grant_count: Number(it.total_grant_count ?? 0),
        active_grant_count: Number(it.active_grant_count ?? 0),
        xtdh: +it.xtdh,
        xtdh_rate: +it.xtdh_rate
      }));
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getTokenContributors`);
    }
  }

  async getXTdhTopGrantees(
    {
      contract,
      offset,
      limit,
      sort,
      order
    }: {
      contract: string | null;
      offset: number;
      limit: number;
      sort: 'xtdh' | 'xtdh_rate';
      order: 'ASC' | 'DESC';
    },
    ctx: RequestContext
  ): Promise<
    Array<{
      grantee_id: string;
      xtdh: number;
      xtdh_rate: number;
      collections_count: number;
      tokens_count: number;
    }>
  > {
    try {
      ctx.timer?.start(`${this.constructor.name}->getXTdhTopGrantees`);

      const { tokenStatsTable } = await this.getActiveStatsTables(ctx);
      const partition = contract ? `1:${contract}` : null;

      const sql = `
      SELECT
        i.profile_id as grantee_id,
        SUM(ts.xtdh_total)      AS xtdh,
        SUM(ts.xtdh_rate_daily) AS xtdh_rate,
        COUNT(*)                AS tokens_count,
        COUNT(DISTINCT ts.\`partition\`) AS collections_count
      FROM ${tokenStatsTable} ts
      JOIN ${ADDRESS_CONSOLIDATION_KEY} ack
        ON ack.address = ts.owner
      JOIN ${IDENTITIES_TABLE} i
        ON i.consolidation_key = ack.consolidation_key
      WHERE (:partition IS NULL OR ts.\`partition\` = :partition)
      GROUP BY i.profile_id
      ORDER BY ${sort} ${order}
      LIMIT :limit OFFSET :offset
    `;

      const rows = await this.db.execute<{
        grantee_id: string;
        xtdh: number;
        xtdh_rate: number;
        tokens_count: number;
        collections_count: number;
      }>(
        sql,
        { partition, offset, limit },
        { wrappedConnection: ctx.connection }
      );

      return rows.map((it) => ({
        grantee_id: it.grantee_id,
        xtdh: +it.xtdh,
        xtdh_rate: +it.xtdh_rate,
        collections_count: +it.collections_count,
        tokens_count: +it.tokens_count
      }));
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getXTdhTopGrantees`);
    }
  }

  public async getXTdhGrantedByGrantIds(
    grantIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getXTdhGrantedByGrantIds`);
      if (grantIds.length === 0) return {};
      const { grantStatsTable } = await this.getActiveStatsTables(ctx);
      const dbResults = await this.db.execute<{
        grant_id: string;
        total_xtdh_granted: number;
      }>(
        `
        SELECT
          grant_id,
          SUM(xtdh_total) AS total_xtdh_granted
        FROM ${grantStatsTable}
          WHERE grant_id IN (:grantIds)
        GROUP BY grant_id
      `,
        { grantIds },
        { wrappedConnection: ctx.connection }
      );
      return dbResults.reduce(
        (acc, it) => {
          acc[it.grant_id] = +it.total_xtdh_granted;
          return acc;
        },
        {} as Record<string, number>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getXTdhGrantedByGrantIds`);
    }
  }

  async getGrantedTdhCollectionsGlobalCount(
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getGrantedTdhCollectionsGlobalCount`
      );
      const { tokenStatsTable } = await this.getActiveStatsTables(ctx);
      const sql = `SELECT COUNT(DISTINCT s.partition) AS collections_count
        FROM ${tokenStatsTable} s
        WHERE s.xtdh_total > 0`;
      const res = await this.db.oneOrNull<{ collections_count: number }>(
        sql,
        undefined,
        { wrappedConnection: ctx.connection }
      );
      return res?.collections_count ?? 0;
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getGrantedTdhCollectionsGlobalCount`
      );
    }
  }

  async getGrantedTdhTokensGlobalCount(ctx: RequestContext): Promise<number> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getGrantedTdhTokensGlobalCount`
      );
      const { tokenStatsTable } = await this.getActiveStatsTables(ctx);
      const sql = `SELECT COUNT(*) as cnt FROM ${tokenStatsTable} where xtdh_total > 0`;
      const res = await this.db.oneOrNull<{ cnt: number }>(sql, undefined, {
        wrappedConnection: ctx.connection
      });
      return res?.cnt ?? 0;
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getGrantedTdhTokensGlobalCount`
      );
    }
  }

  async getGrantedTdhTotalSumPerDayGlobal(
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getGrantedTdhTotalSumPerDayGlobal`
      );
      const { grantStatsTable } = await this.getActiveStatsTables(ctx);
      const sql = `
      SELECT COALESCE(SUM(gts.xtdh_rate_daily), 0) AS total_granted_tdh_per_day
      FROM ${grantStatsTable} gts
    `;

      const res = await this.db.oneOrNull<{
        total_granted_tdh_per_day: number;
      }>(sql, undefined, { wrappedConnection: ctx.connection });

      return res?.total_granted_tdh_per_day ?? 0;
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getGrantedTdhTotalSumPerDayGlobal`
      );
    }
  }

  async getGrantedTdhCollectionsCount(
    profileId: string,
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getGrantedTdhCollectionsCount`
      );
      const { grantStatsTable } = await this.getActiveStatsTables(ctx);
      const lastUtcMidnightMillis = Time.latestUtcMidnight().toMillis();
      const sql = `
      SELECT COUNT(DISTINCT gts.partition) AS collections_count
      FROM ${grantStatsTable} gts
      JOIN ${XTDH_GRANTS_TABLE} g
        ON g.id = gts.grant_id
      WHERE g.grantor_id = :profile_id
        AND gts.xtdh_rate_daily > 0
    `;
      const res = await this.db.oneOrNull<{ collections_count: number }>(
        sql,
        { profile_id: profileId, lastUtcMidnightMillis },
        { wrappedConnection: ctx.connection }
      );
      return res?.collections_count ?? 0;
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getGrantedTdhCollectionsCount`
      );
    }
  }

  async getGrantedTdhTokensCount(
    profileId: string,
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getGrantedTdhTokensCount`);
      const { grantStatsTable } = await this.getActiveStatsTables(ctx);
      const lastUtcMidnightMillis = Time.latestUtcMidnight().toMillis();
      const sql = `
      SELECT COUNT(DISTINCT CONCAT(gts.partition, ':', gts.token_id)) AS tokens_count
      FROM ${grantStatsTable} gts
      JOIN ${XTDH_GRANTS_TABLE} g ON g.id = gts.grant_id
      WHERE g.grantor_id = :profile_id
        AND gts.xtdh_rate_daily > 0
      `;

      const res = await this.db.oneOrNull<{ tokens_count: number }>(
        sql,
        { profile_id: profileId, lastUtcMidnightMillis },
        { wrappedConnection: ctx.connection }
      );

      return res?.tokens_count ?? 0;
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGrantedTdhTokensCount`);
    }
  }

  async getGrantedTdhTotalSumPerDay(
    profileId: string,
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getGrantedTdhTotalSum`);
      const { grantStatsTable } = await this.getActiveStatsTables(ctx);
      const sql = `
      SELECT COALESCE(SUM(gts.xtdh_rate_daily), 0) AS total_granted_rate
      FROM ${grantStatsTable} gts
      JOIN ${XTDH_GRANTS_TABLE} g
        ON g.id = gts.grant_id
      WHERE g.grantor_id = :profile_id
    `;
      const res = await this.db.oneOrNull<{
        total_granted_rate: number;
      }>(sql, { profile_id: profileId }, { wrappedConnection: ctx.connection });

      return res?.total_granted_rate ?? 0;
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGrantedTdhTotalSum`);
    }
  }

  async getIncomingXTdhRate(
    profileId: string,
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getIncomingXTdhRate`);
      const { tokenStatsTable, grantStatsTable } =
        await this.getActiveStatsTables(ctx);
      return await this.db
        .oneOrNull<{ received_rate: number }>(
          `
          SELECT
              SUM(gts.xtdh_rate_daily) AS received_rate
          FROM ${grantStatsTable} gts
                   JOIN ${XTDH_GRANTS_TABLE} g
                        ON g.id = gts.grant_id
                   JOIN ${tokenStatsTable} ts
                        ON ts.partition = gts.partition
                            AND ts.token_id = gts.token_id
                   JOIN ${ADDRESS_CONSOLIDATION_KEY} ack
                        ON ack.address = ts.owner
                   JOIN ${IDENTITIES_TABLE} i
                        ON i.consolidation_key = ack.consolidation_key
          WHERE i.profile_id = :profileId
      `,
          { profileId },
          { wrappedConnection: ctx.connection }
        )
        .then((it) => it?.received_rate ?? 0);
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getIncomingXTdhRate`);
    }
  }

  async getGlobalIdentityStats(ctx: RequestContext): Promise<{
    xtdh: number;
    xtdh_rate: number;
  }> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getGlobalIdentityStats`);
      return this.db
        .oneOrNull<{
          xtdh: number;
          xtdh_rate: number;
        }>(
          `select sum(xtdh) as xtdh, sum(xtdh_rate) as xtdh_rate from ${IDENTITIES_TABLE}`
        )
        .then((it) => it ?? { xtdh: 0, xtdh_rate: 0 });
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGlobalIdentityStats`);
    }
  }

  async getGrantedXTdhRateGlobal(ctx: RequestContext) {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getXTdhGrantedLastMidnightGlobal`
      );
      const { grantStatsTable } = await this.getActiveStatsTables(ctx);
      const res = await this.db.oneOrNull<{
        total_xtdh_granted_last_midnight: number;
      }>(
        `
          SELECT
            COALESCE(SUM(gts.xtdh_rate_daily), 0) AS total_xtdh_granted_last_midnight
          FROM ${grantStatsTable} gts
        `,
        undefined,
        {
          wrappedConnection: ctx.connection
        }
      );

      return res?.total_xtdh_granted_last_midnight ?? 0;
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getXTdhGrantedLastMidnightGlobal`
      );
    }
  }

  public async getGrantById(
    id: string,
    ctx: RequestContext
  ): Promise<XTdhGrantEntity | null> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getGrantById`);
      return await this.db.oneOrNull<XTdhGrantEntity>(
        `
      select * from ${XTDH_GRANTS_TABLE} where id = :id
    `,
        { id },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGrantById`);
    }
  }

  public async lockGrantById(
    id: string,
    ctx: RequestContext
  ): Promise<XTdhGrantEntity | null> {
    try {
      ctx.timer?.start(`${this.constructor.name}->lockGrantById`);
      const connection = ctx.connection;
      if (!connection) {
        throw new Error(`Can not acquire db locks without a transaction`);
      }
      return await this.db.oneOrNull<XTdhGrantEntity>(
        `
      select * from ${XTDH_GRANTS_TABLE} where id = :id for update
    `,
        { id },
        { wrappedConnection: connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->lockOldestPendingGrant`);
    }
  }

  /** Grants by this grantor still waiting for review (grantor_id index). */
  public async countPendingGrantsByGrantor(
    grantorId: string,
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->countPendingGrantsByGrantor`);
      const row = await this.db.oneOrNull<{ cnt: number | string }>(
        `select count(*) as cnt from ${XTDH_GRANTS_TABLE}
         where grantor_id = :grantorId and status = :pending`,
        { grantorId, pending: XTdhGrantStatus.PENDING },
        { wrappedConnection: ctx.connection }
      );
      return Number(row?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->countPendingGrantsByGrantor`);
    }
  }

  public async insertGrant(
    tdhGrantEntity: XTdhGrantEntity,
    tokens: XTdhGrantTokenEntity[],
    ctx: RequestContext
  ) {
    ctx.timer?.start(`${this.constructor.name}->insertGrant`);
    await this.db.execute(
      `
      insert into ${XTDH_GRANTS_TABLE}
      (
       id,
       grantor_id,
       target_partition,
       target_chain,
       target_contract,
       token_mode,
       created_at,
       updated_at,
       valid_from,
       valid_to,
       rate,
       status,
       error_details,
       is_irrevocable,
       tokenset_id,
       replaced_grant_id
      ) values (
       :id,
       :grantor_id,
       :target_partition,
       :target_chain,
       :target_contract,
       :token_mode,
       :created_at,
       :updated_at,
       :valid_from,
       :valid_to,
       :rate,
       :status,
       :error_details,
       :is_irrevocable,
       :tokenset_id,
       :replaced_grant_id
      )
    `,
      tdhGrantEntity,
      {
        wrappedConnection: ctx.connection
      }
    );
    await this.db.bulkInsert(
      XTDH_GRANT_TOKENS_TABLE,
      tokens,
      ['tokenset_id', 'token_id', 'target_partition'],
      ctx
    );
    ctx.timer?.stop(`${this.constructor.name}->insertGrant`);
  }

  public async getPageItems(
    {
      grantor_id,
      target_contracts,
      target_chain,
      valid_from_lt,
      valid_from_gt,
      valid_to_lt,
      valid_to_gt,
      status,
      sort_direction,
      sort,
      limit,
      offset
    }: {
      readonly grantor_id: string | null;
      readonly target_contracts: string[];
      readonly target_chain: number | null;
      readonly valid_from_lt: number | null;
      readonly valid_from_gt: number | null;
      readonly valid_to_lt: number | null;
      readonly valid_to_gt: number | null;
      readonly status: XTdhGrantStatus[];
      readonly sort_direction: 'ASC' | 'DESC' | null;
      readonly sort: 'created_at' | 'valid_from' | 'valid_to' | 'rate' | null;
      readonly limit: number;
      readonly offset: number;
    },
    ctx: RequestContext
  ): Promise<XTdhGrantEntity[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getPageItems`);
      const select = `SELECT t.* FROM ${XTDH_GRANTS_TABLE} t`;
      const { whereAnds, params } = this.getSearchWhereAnds(
        grantor_id,
        target_contracts,
        target_chain,
        status,
        valid_from_lt,
        valid_from_gt,
        valid_to_lt,
        valid_to_gt
      );
      const ordering = `order by t.${sort ?? 'created_at'} ${sort_direction ?? ''} limit :limit offset :offset`;
      params.limit = limit;
      params.offset = offset;
      const sql = `${select} ${whereAnds.length ? ` where ` : ``} ${whereAnds.join(' and ')} ${ordering}`;
      return await this.db.execute<XTdhGrantEntity>(sql, params, {
        wrappedConnection: ctx.connection
      });
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getPageItems`);
    }
  }

  public async countItems(
    {
      grantor_id,
      target_contracts,
      target_chain,
      status,
      valid_from_lt,
      valid_from_gt,
      valid_to_lt,
      valid_to_gt
    }: {
      readonly grantor_id: string | null;
      readonly target_contracts: string[];
      readonly target_chain: number | null;
      readonly valid_from_lt: number | null;
      readonly valid_from_gt: number | null;
      readonly valid_to_lt: number | null;
      readonly valid_to_gt: number | null;
      readonly status: XTdhGrantStatus[];
    },
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->countItems`);
      const select = `SELECT count(*) as cnt FROM ${XTDH_GRANTS_TABLE} t`;
      const { whereAnds, params } = this.getSearchWhereAnds(
        grantor_id,
        target_contracts,
        target_chain,
        status,
        valid_from_lt,
        valid_from_gt,
        valid_to_lt,
        valid_to_gt
      );
      const sql = `${select} ${whereAnds.length ? ` where ` : ``} ${whereAnds.join(' and ')}`;
      return await this.db
        .oneOrNull<{ cnt: number }>(sql, params, {
          wrappedConnection: ctx.connection
        })
        .then((it) => it?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->countItems`);
    }
  }

  private getSearchWhereAnds(
    grantor_id: string | null,
    target_contracts: string[],
    target_chain: number | null,
    status: XTdhGrantStatus[],
    valid_from_lt: number | null,
    valid_from_gt: number | null,
    valid_to_lt: number | null,
    valid_to_gt: number | null
  ) {
    const whereAnds: string[] = [];
    const params: Record<string, any> = {};
    if (grantor_id) {
      whereAnds.push(`t.grantor_id = :grantor_id`);
      params['grantor_id'] = grantor_id;
    }
    if (target_contracts.length) {
      whereAnds.push(`t.target_contract in (:target_contracts)`);
      params['target_contracts'] = target_contracts;
    }
    if (target_chain) {
      whereAnds.push(`t.target_chain = :target_chain`);
      params['target_chain'] = target_chain;
    }
    if (status.length) {
      whereAnds.push(`t.status in (:status)`);
      params['status'] = status;
    }
    if (valid_from_lt !== null) {
      whereAnds.push(`t.valid_from < :valid_from_lt`);
      params['valid_from_lt'] = valid_from_lt;
    }
    if (valid_from_gt !== null) {
      whereAnds.push(`t.valid_from > :valid_from_gt`);
      params['valid_from_gt'] = valid_from_gt;
    }
    if (valid_to_lt !== null) {
      whereAnds.push(`(t.valid_to is not null and t.valid_to < :valid_to_lt)`);
      params['valid_to_lt'] = valid_to_lt;
    }
    if (valid_to_gt !== null) {
      whereAnds.push(`(t.valid_to is null or t.valid_to > :valid_to_gt)`);
      params['valid_to_gt'] = valid_to_gt;
    }
    return { whereAnds, params };
  }

  async updateStatus(
    param: {
      grantId: string;
      status: XTdhGrantStatus;
      error: string | null;
      validFrom?: number;
    },
    ctx: RequestContext
  ) {
    ctx.timer?.start(`${this.constructor.name}->updateStatus`);
    this.logger.info(`Updating grant status`, param);
    try {
      await this.db.execute(
        `update ${XTDH_GRANTS_TABLE}
         set status = :status,
             error_details = :error,
             updated_at = :now
             ${param.validFrom ? `, valid_from = :validFrom ` : ``}
         where id = :grantId`,
        { ...param, now: Time.currentMillis() },
        {
          wrappedConnection: ctx.connection
        }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->updateStatus`);
    }
  }

  async getGrantorsLooseSpentTdhRate(
    grantorId: string,
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getGrantorsLooseSpentTdhRate`
      );
      return this.db
        .oneOrNull<{ spent_rate: number }>(
          `
            SELECT sum(rate) as spent_rate from ${XTDH_GRANTS_TABLE} g where g.grantor_id = :grantorId and g.status in (:statuses) and (valid_to is null or valid_to > :now)
        `,
          {
            grantorId,
            statuses: [XTdhGrantStatus.GRANTED, XTdhGrantStatus.PENDING],
            now: Time.currentMillis()
          },
          {
            wrappedConnection: ctx.connection
          }
        )
        ?.then((res) => +(res?.spent_rate ?? 0));
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGrantorsLooseSpentTdhRate`);
    }
  }

  async getGrantsTokenCounts(
    grantIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getGrantsTokenCounts`);
      if (!grantIds.length) {
        return {};
      }
      const dbResults = await this.db.execute<{
        grant_id: string;
        token_count: number;
      }>(
        `
              SELECT
                  g.id AS grant_id,
                  CASE
                      WHEN g.token_mode = 'ALL' THEN (
                          SELECT COUNT(DISTINCT h.token_id)
                          FROM ${EXTERNAL_INDEXED_OWNERSHIP_721_HISTORY_TABLE} h
                          WHERE h.\`partition\` = g.target_partition
                      )
                      WHEN g.token_mode = 'INCLUDE' THEN (
                          SELECT COUNT(DISTINCT t.token_id)
                          FROM ${XTDH_GRANT_TOKENS_TABLE} t
                          WHERE t.tokenset_id      = g.tokenset_id
                            AND t.target_partition = g.target_partition
                            AND EXISTS (
                              SELECT 1
                              FROM ${EXTERNAL_INDEXED_OWNERSHIP_721_HISTORY_TABLE} h
                              WHERE h.\`partition\` = t.target_partition
                                AND h.token_id    = t.token_id
                          )
                      )
                      ELSE 0
                      END AS token_count
              FROM ${XTDH_GRANTS_TABLE} g
              WHERE g.id IN (:grantIds)
        `,
        { grantIds },
        { wrappedConnection: ctx.connection }
      );
      return dbResults.reduce(
        (acc, it) => {
          acc[it.grant_id] = it.token_count;
          return acc;
        },
        {} as Record<string, number>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGrantsTokenCounts`);
    }
  }

  async getGrantTokensPage(
    param: {
      grant_id: string;
      sort_direction: PageSortDirection;
      sort: 'token';
      limit: number;
      offset: number;
    },
    ctx: RequestContext
  ): Promise<{ token: string; xtdh: number }[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getGrantTokensPage`);

      const { grant_id, sort_direction, limit, offset } = param;
      const grant = await this.db.oneOrNull<{
        token_mode: XTdhGrantTokenMode;
        target_partition: string;
        tokenset_id: string | null;
      }>(
        `
        SELECT token_mode, target_partition, tokenset_id
        FROM ${XTDH_GRANTS_TABLE}
        WHERE id = :grant_id
      `,
        { grant_id },
        { wrappedConnection: ctx.connection }
      );

      if (!grant) {
        return [];
      }

      const direction = sort_direction === 'DESC' ? 'DESC' : 'ASC';

      let sql: string;
      const params: Record<string, unknown> = {
        limit,
        offset,
        grant_id
      };

      const { grantStatsTable } = await this.getActiveStatsTables(ctx);

      if (grant.token_mode === XTdhGrantTokenMode.ALL) {
        sql = `
        with token_numbers as (
            SELECT DISTINCT h.token_id AS token
                                   FROM ${EXTERNAL_INDEXED_OWNERSHIP_721_HISTORY_TABLE} h
                                   WHERE h.\`partition\` = :partition
                                   ORDER BY h.token_id ${direction}
            LIMIT :limit OFFSET :offset 
        ) select t.token as token, ifnull(x.xtdh_total, 0) as xtdh from token_numbers t left join ${grantStatsTable} x on t.token = x.token_id and x.grant_id = :grant_id ORDER BY t.token ${direction}
      `;
        params.partition = grant.target_partition;
      } else if (
        grant.token_mode === XTdhGrantTokenMode.INCLUDE &&
        grant.tokenset_id
      ) {
        sql = `
        with token_numbers as (
            SELECT DISTINCT t.token_id AS token
                               FROM ${XTDH_GRANT_TOKENS_TABLE} t
                               WHERE t.tokenset_id = :tokenset_id
                                 AND t.target_partition = :partition
                                 AND EXISTS (SELECT 1
                                             FROM ${EXTERNAL_INDEXED_OWNERSHIP_721_HISTORY_TABLE} h
                                             WHERE h.\`partition\` = t.target_partition
                                               AND h.token_id = t.token_id)
                               ORDER BY t.token_id ${direction}
            LIMIT :limit OFFSET :offset 
        ) select t.token as token, ifnull(x.xtdh_total, 0) as xtdh from token_numbers t left join ${grantStatsTable} x on t.token = x.token_id and x.grant_id = :grant_id ORDER BY t.token ${direction}
      `;
        params.tokenset_id = grant.tokenset_id;
        params.partition = grant.target_partition;
      } else {
        return [];
      }

      const rows = await this.db.execute<{ token: number; xtdh: number }>(
        sql,
        params,
        {
          wrappedConnection: ctx.connection
        }
      );

      return rows.map((r) => ({ token: String(r.token), xtdh: r.xtdh }));
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGrantTokensPage`);
    }
  }

  public async getGrantsByIds(
    grantIds: string[],
    ctx: RequestContext
  ): Promise<XTdhGrantEntity[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getGrantsByIds`);
      if (!grantIds.length) {
        return [];
      }
      return this.db.execute<XTdhGrantEntity>(
        `select * from ${XTDH_GRANTS_TABLE} where id in (:grantIds)`,
        { grantIds },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getGrantsByIds`);
    }
  }

  async getCollectionNames(
    grantIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, string>> {
    if (!grantIds.length) {
      return {};
    }
    const dbResults = await this.db.execute<{
      collection_name: string;
      grant_id: string;
    }>(
      `select g.id as grant_id, c.collection_name from ${XTDH_GRANTS_TABLE} g join ${EXTERNAL_INDEXED_CONTRACTS_TABLE} c on c.partition = g.target_partition where g.id in (:grantIds)`,
      { grantIds },
      { wrappedConnection: ctx.connection }
    );
    return dbResults.reduce(
      (acc, it) => {
        acc[it.grant_id] = it.collection_name;
        return acc;
      },
      {} as Record<string, string>
    );
  }

  async getContractsOfExternalAddressesWhereNameLike(
    name: string,
    ctx: RequestContext
  ): Promise<string[]> {
    if (!name.length) {
      return [];
    }
    const dbResults = await this.db.execute<{
      partition: string;
    }>(
      `select distinct c.partition from ${XTDH_GRANTS_TABLE} g join ${EXTERNAL_INDEXED_CONTRACTS_TABLE} c on c.partition = g.target_partition where c.collection_name like :cName`,
      { cName: `%${name}%` },
      { wrappedConnection: ctx.connection }
    );
    return collections.distinct(
      dbResults.map((it) => it.partition.substring(2))
    );
  }

  async migrateGrantorId(
    source: string,
    target: string,
    connectionHolder: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `
        update ${XTDH_GRANTS_TABLE} set grantor_id = :target where grantor_id = :source
      `,
      { source, target },
      { wrappedConnection: connectionHolder }
    );
  }
}

export const xTdhRepository = new XTdhRepository(dbSupplier);
