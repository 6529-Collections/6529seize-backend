import {
  MANIFOLD,
  MEMES_CONTRACT,
  MEMES_EXTENDED_DATA_TABLE,
  METRIC_ROLLUP_HOUR_TABLE,
  NFTS_TABLE,
  NULL_ADDRESS,
  RESEARCH_6529_ADDRESS,
  TRANSACTIONS_TABLE
} from '@/constants';
import {
  MetricRollupHourEntity,
  MetricRollupHourMetric
} from '../entities/IMetricRollupHour';
import { RequestContext } from '../request.context';
import { Time } from '../time';
import { dbSupplier, LazyDbAccessCompatibleService } from '../sql-executor';
import { Logger } from '../logging';

export type MetricRollupHourUpsertParams = {
  metric: MetricRollupHourMetric;
  scope?: string;
  key1?: string;
  key2?: string;
  event_count: number;
  value_sum?: number | string;
  overwrite?: boolean;
};

export type MetricGroupInterval = 'DAY' | 'WEEK';

export type MetricRollupHourGroup = Omit<
  MetricRollupHourEntity,
  'hour_start'
> & {
  period_start: number;
  period_end: number;
};

export type MetricRollupHourLatest = MetricRollupHourEntity;
export type CommunityMintMetricRow = {
  token_id: number;
  mint_date: number;
  minted: number;
  subscriptions: number;
  edition_size: number | null;
  unminted: number;
};
export type MetricBucketSumRow = {
  bucket: number;
  metric: MetricRollupHourMetric;
  event_count: number;
  value_sum: number;
};
export type MetricBucketDistinctCountRow = {
  bucket: number;
  metric: MetricRollupHourMetric;
  distinct_count: number;
};
export type MetricSampleRow = {
  hour_start: number;
  metric: MetricRollupHourMetric;
  value_sum: number;
};

export type CommunityMintMetricsQueryParams = {
  page: number;
  page_size: number;
  sort_direction: 'ASC' | 'DESC';
};

/**
 * How many of the newest cards a page may reach and still sum only its own
 * cards' transactions. The newest cards have short transfer histories; an
 * older card's history is long, and reading it card by card costs more than
 * one pass over the contract's mint rows. Production, 2026-12-15: the 5
 * newest cards took 18 ms this way against 1.4 s for the whole pass, the 50
 * newest 190 ms, but all 587 cards 9.5 s.
 */
export const MINT_METRICS_PAGE_FIRST_MAX_CARDS = 100;

/** Whether a page is summed card by card rather than over the contract. */
export function readsMintMetricsPageFirst(
  query: CommunityMintMetricsQueryParams
): boolean {
  return (
    query.sort_direction !== 'ASC' &&
    query.page * query.page_size <= MINT_METRICS_PAGE_FIRST_MAX_CARDS
  );
}

/**
 * The columns and the per-card sums for the cards read from `from` as
 * `cards`. `tokenFilter` narrows the sums to those cards, or is empty to sum
 * the whole contract.
 */
function mintMetricsSelect(
  from: string,
  cards: string,
  finalTable: string,
  tokenFilter: string
): string {
  return `
    select
      ${cards}.id as token_id,
      unix_timestamp(${cards}.mint_date) * 1000 as mint_date,
      ifnull(r.minters_count, 0) as minted,
      ifnull(s.subscriptions, 0) as subscriptions,
      m.edition_size,
      ifnull(u.unminted_count, 0) as unminted
    from ${from}
    left join ${MEMES_EXTENDED_DATA_TABLE} m on m.id = ${cards}.id
    left join (
      select token_id, sum(token_count) as minters_count
      from ${TRANSACTIONS_TABLE}
      where contract = :contract${tokenFilter}
        and value > 0
        and from_address in (:zero)
      group by 1
    ) r on r.token_id = ${cards}.id
    left join (
      select token_id, sum(token_count) as unminted_count
      from ${TRANSACTIONS_TABLE}
      where contract = :contract${tokenFilter}
        and value = 0
        and from_address in (:zero)
        and to_address = :research_address
      group by 1
    ) u on u.token_id = ${cards}.id
    left join (
      select token_id, sum(redeemed_count) as subscriptions
      from ${finalTable}
      where contract = :contract${tokenFilter}
      group by 1
    ) s on s.token_id = ${cards}.id
  `;
}

/** The page's cards first, then the sums of those cards only. */
function pageFirstMintMetricsSql(finalTable: string): string {
  return `
    with p as (
      select id, mint_date
      from ${NFTS_TABLE}
      where contract = :contract
      order by mint_date desc, id desc
      limit :limit
      offset :offset
    )
    ${mintMetricsSelect('p', 'p', finalTable, ' and token_id in (select id from p)')}
    order by p.mint_date desc, p.id desc
  `;
}

/** The sums of every card in one pass, then the page. */
function wholeContractMintMetricsSql(
  finalTable: string,
  sortDirection: 'asc' | 'desc'
): string {
  return `
    ${mintMetricsSelect(`${NFTS_TABLE} n`, 'n', finalTable, '')}
    where n.contract = :contract
    order by n.mint_date ${sortDirection}, n.id ${sortDirection}
    limit :limit
    offset :offset
  `;
}

export class MetricsDb extends LazyDbAccessCompatibleService {
  private readonly logger = Logger.get(MetricsDb.name);

  public async upsertMetricRollupHour(
    {
      metric,
      scope = 'global',
      key1 = '',
      key2 = '',
      event_count,
      value_sum = event_count,
      overwrite = false
    }: MetricRollupHourUpsertParams,
    ctx: RequestContext
  ) {
    this.logger.info(`Recorded metric ${metric}`);
    const updateClause = overwrite
      ? `
          event_count = values(event_count),
          value_sum = values(value_sum)
        `
      : `
          event_count = event_count + values(event_count),
          value_sum = value_sum + values(value_sum)
        `;
    ctx.timer?.start(`${this.constructor.name}->upsertMetricRollupHour`);
    await this.db.execute(
      `
        insert into ${METRIC_ROLLUP_HOUR_TABLE}
          (hour_start, metric, scope, key1, key2, event_count, value_sum)
        values
          (
            timestamp(date_format(utc_timestamp(), '%Y-%m-%d %H:00:00')),
            :metric,
            :scope,
            :key1,
            :key2,
            :event_count,
            :value_sum
          )
        on duplicate key update
          ${updateClause}
      `,
      {
        metric,
        scope,
        key1,
        key2,
        event_count,
        value_sum
      },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop(`${this.constructor.name}->upsertMetricRollupHour`);
  }

  public async getMetricGroups(
    interval: MetricGroupInterval,
    endTime: Time,
    ctx: RequestContext
  ): Promise<MetricRollupHourGroup[]> {
    const days = interval === 'DAY' ? 1 : 7;
    const endTimeMillis = endTime.toMillis();
    try {
      ctx.timer?.start(`${this.constructor.name}->getMetricGroups`);
      return await this.db.execute(
        `
          select
            min(unix_timestamp(hour_start) * 1000) as period_start,
            unix_timestamp(date_add(max(hour_start), interval 1 hour)) * 1000 as period_end,
            metric,
            scope,
            key1,
            key2,
            sum(event_count) as event_count,
            sum(value_sum) as value_sum
          from ${METRIC_ROLLUP_HOUR_TABLE}
          where hour_start >= date_sub(date(from_unixtime(:end_time / 1000)), interval ${days} day)
            and hour_start < date(from_unixtime(:end_time / 1000))
          and metric <> :archived_metric
          group by metric, scope, key1, key2
        `,
        {
          archived_metric: MetricRollupHourMetric.XTDH_GRANTED,
          end_time: endTimeMillis
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getMetricGroups`);
    }
  }

  public async getLatestMetricSample(
    metric: MetricRollupHourMetric,
    periodStart: Time,
    periodEnd: Time,
    ctx: RequestContext,
    scope = 'global'
  ): Promise<MetricRollupHourLatest | null> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getLatestMetricSample`);
      return await this.db.oneOrNull<MetricRollupHourLatest>(
        `
          select
            hour_start,
            metric,
            scope,
            key1,
            key2,
            event_count,
            value_sum
          from ${METRIC_ROLLUP_HOUR_TABLE}
          where metric = :metric
            and scope = :scope
            and hour_start >= from_unixtime(:start_time / 1000)
            and hour_start < from_unixtime(:end_time / 1000)
          order by hour_start desc
          limit 1
        `,
        {
          metric,
          scope,
          start_time: periodStart.toMillis(),
          end_time: periodEnd.toMillis()
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getLatestMetricSample`);
    }
  }

  public async getMetricBucketSums(
    metrics: MetricRollupHourMetric[],
    since: Time,
    end: Time,
    bucketMs: number,
    ctx: RequestContext
  ): Promise<MetricBucketSumRow[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getMetricBucketSums`);
      return await this.db.execute<MetricBucketSumRow>(
        `
          select
            floor((unix_timestamp(hour_start) * 1000 - :since) / :bucket_ms) as bucket,
            metric,
            sum(event_count) as event_count,
            sum(value_sum) as value_sum
          from ${METRIC_ROLLUP_HOUR_TABLE}
          where hour_start >= from_unixtime(:since / 1000)
            and hour_start < from_unixtime(:end / 1000)
            and metric in (:metrics)
          group by bucket, metric
        `,
        {
          since: since.toMillis(),
          end: end.toMillis(),
          bucket_ms: bucketMs,
          metrics
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getMetricBucketSums`);
    }
  }

  public async getMetricBucketDistinctCounts(
    metrics: MetricRollupHourMetric[],
    since: Time,
    end: Time,
    bucketMs: number,
    ctx: RequestContext
  ): Promise<MetricBucketDistinctCountRow[]> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getMetricBucketDistinctCounts`
      );
      return await this.db.execute<MetricBucketDistinctCountRow>(
        `
          select
            floor((unix_timestamp(hour_start) * 1000 - :since) / :bucket_ms) as bucket,
            metric,
            count(distinct concat(scope, '||', key1, '||', key2)) as distinct_count
          from ${METRIC_ROLLUP_HOUR_TABLE}
          where hour_start >= from_unixtime(:since / 1000)
            and hour_start < from_unixtime(:end / 1000)
            and metric in (:metrics)
          group by bucket, metric
        `,
        {
          since: since.toMillis(),
          end: end.toMillis(),
          bucket_ms: bucketMs,
          metrics
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getMetricBucketDistinctCounts`
      );
    }
  }

  public async getMetricSamplesInRange(
    metrics: MetricRollupHourMetric[],
    since: Time,
    end: Time,
    ctx: RequestContext,
    scope = 'global'
  ): Promise<MetricSampleRow[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getMetricSamplesInRange`);
      return await this.db.execute<MetricSampleRow>(
        `
          select
            unix_timestamp(hour_start) * 1000 as hour_start,
            metric,
            value_sum
          from ${METRIC_ROLLUP_HOUR_TABLE}
          where hour_start >= from_unixtime(:since / 1000)
            and hour_start < from_unixtime(:end / 1000)
            and metric in (:metrics)
            and scope = :scope
        `,
        {
          since: since.toMillis(),
          end: end.toMillis(),
          metrics,
          scope
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getMetricSamplesInRange`);
    }
  }

  public async getLatestMetricSamplesBefore(
    metrics: MetricRollupHourMetric[],
    before: Time,
    ctx: RequestContext,
    scope = 'global'
  ): Promise<MetricSampleRow[]> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getLatestMetricSamplesBefore`
      );
      return await this.db.execute<MetricSampleRow>(
        `
          select
            unix_timestamp(latest.hour_start) * 1000 as hour_start,
            latest.metric,
            latest.value_sum
          from ${METRIC_ROLLUP_HOUR_TABLE} latest
          inner join (
            select metric, max(hour_start) as hour_start
            from ${METRIC_ROLLUP_HOUR_TABLE}
            where metric in (:metrics)
              and scope = :scope
              and hour_start < from_unixtime(:before / 1000)
            group by metric
          ) latest_by_metric
            on latest.metric = latest_by_metric.metric
            and latest.hour_start = latest_by_metric.hour_start
          where latest.metric in (:metrics)
            and latest.scope = :scope
        `,
        {
          before: before.toMillis(),
          metrics,
          scope
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getLatestMetricSamplesBefore`);
    }
  }

  /**
   * `finalTable` is the subscriptions final table the switch names: the
   * legacy one before it, the identity one after.
   */
  public async getCommunityMintMetrics(
    query: CommunityMintMetricsQueryParams,
    ctx: RequestContext,
    finalTable: string
  ): Promise<CommunityMintMetricRow[]> {
    const sortDirection = query.sort_direction === 'ASC' ? 'asc' : 'desc';
    const offset = (query.page - 1) * query.page_size;
    try {
      ctx.timer?.start(`${this.constructor.name}->getCommunityMintMetrics`);
      return await this.db.execute<CommunityMintMetricRow>(
        readsMintMetricsPageFirst(query)
          ? pageFirstMintMetricsSql(finalTable)
          : wholeContractMintMetricsSql(finalTable, sortDirection),
        {
          contract: MEMES_CONTRACT,
          research_address: RESEARCH_6529_ADDRESS,
          limit: query.page_size,
          zero: [MANIFOLD, NULL_ADDRESS],
          offset
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getCommunityMintMetrics`);
    }
  }

  public async countCommunityMintMetrics(ctx: RequestContext): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->countCommunityMintMetrics`);
      const result = await this.db.oneOrNull<{
        total: number;
      }>(
        `
          select count(*) as total
          from ${NFTS_TABLE}
          where contract = :contract
        `,
        { contract: MEMES_CONTRACT },
        { wrappedConnection: ctx.connection }
      );
      return result?.total ?? 0;
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->countCommunityMintMetrics`);
    }
  }
}

export const metricsDb = new MetricsDb(dbSupplier);
