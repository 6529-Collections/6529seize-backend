import { Request } from 'express';
import * as Joi from 'joi';
import { enums } from '@/enums';
import { BadRequestException } from '@/exceptions';
import { returnCSVResult, returnPaginatedResult } from '@/api/api-helpers';
import { asyncRouter } from '@/api/async.router';
import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { cacheRequest } from '@/api/request-cache';
import {
  assertSearchTermLimit,
  MAX_TDH_CSV_ROWS,
  MAX_TDH_JSON_PAGE_SIZE
} from '@/api/tdh/api.tdh.limits';
import { resolveMetricsSort } from '@/api/tdh/api.tdh.metrics-sort';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  fetchConsolidatedMetrics,
  MetricsConsolidatedTdhView,
  MetricsCollector,
  MetricsContent
} from '@/api/tdh/api.tdh.db';

const router = asyncRouter();

export default router;

type ConsolidatedMetricsQuery = {
  sort?: string;
  sort_direction: 'ASC' | 'DESC';
  page: number;
  page_size: number;
  search?: string;
  content?: string;
  collector?: string;
  season?: number;
  tdh_view?: string;
  download_page: boolean;
  download_all: boolean;
};

const ConsolidatedMetricsQuerySchema: Joi.ObjectSchema<ConsolidatedMetricsQuery> =
  Joi.object<ConsolidatedMetricsQuery>({
    sort: Joi.string(),
    sort_direction: Joi.string()
      .uppercase()
      .valid('ASC', 'DESC')
      .default('DESC'),
    page: Joi.number().integer().positive().default(1),
    page_size: Joi.number().integer().positive().default(DEFAULT_PAGE_SIZE),
    search: Joi.string(),
    content: Joi.string(),
    collector: Joi.string(),
    season: Joi.number().integer().positive(),
    tdh_view: Joi.string(),
    download_page: Joi.boolean().default(false),
    download_all: Joi.boolean().default(false)
  }).unknown(true);

export function resolveMetricsTdhView(
  tdhView: unknown
): MetricsConsolidatedTdhView {
  if (!tdhView) {
    return MetricsConsolidatedTdhView.BOOSTED;
  }

  if (typeof tdhView !== 'string') {
    throw new BadRequestException('tdh_view must be a string');
  }

  const normalizedTdhView = tdhView.toLowerCase();
  if (
    !Object.values(MetricsConsolidatedTdhView).includes(
      normalizedTdhView as MetricsConsolidatedTdhView
    )
  ) {
    throw new BadRequestException(`Unsupported tdh_view: ${tdhView}`);
  }

  return normalizedTdhView as MetricsConsolidatedTdhView;
}

function resolveMetricsFilter<T extends object>(
  enumObj: T,
  name: string,
  value: string | undefined
): T[keyof T] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const resolved = enums.resolve(enumObj, value);
  if (resolved === undefined) {
    throw new BadRequestException(`Unsupported ${name}: ${value}`);
  }
  return resolved;
}

/** Any letter case works; an unknown value is a bad request. */
export function resolveMetricsContent(
  content: string | undefined
): MetricsContent | undefined {
  return resolveMetricsFilter(MetricsContent, 'content', content);
}

/** Any letter case works; an unknown value is a bad request. */
export function resolveMetricsCollector(
  collector: string | undefined
): MetricsCollector | undefined {
  return resolveMetricsFilter(MetricsCollector, 'collector', collector);
}

router.get(
  `/consolidated_metrics`,
  cacheRequest(),
  async function (
    req: Request<
      any,
      any,
      any,
      {
        sort?: string;
        sort_direction: any;
        page?: number;
        page_size?: number;
        search?: string;
        content?: string;
        collector?: string;
        season?: number;
        tdh_view?: string;
        download_page?: boolean;
        download_all?: boolean;
      }
    >,
    res: any
  ) {
    const query = getValidatedByJoiOrThrow(
      req.query,
      ConsolidatedMetricsQuerySchema
    );
    let page = query.page;
    let pageSize = Math.min(query.page_size, MAX_TDH_JSON_PAGE_SIZE);
    const sort = resolveMetricsSort(query.sort);
    const sortDir = query.sort_direction;
    const search = query.search;
    assertSearchTermLimit(search);
    const content = resolveMetricsContent(query.content);
    const season = query.season;
    const collector = resolveMetricsCollector(query.collector);
    const tdhView = resolveMetricsTdhView(query.tdh_view);

    const downloadPage = query.download_page;
    const downloadAll = query.download_all;
    if (downloadAll) {
      pageSize = MAX_TDH_CSV_ROWS;
      page = 1;
    }

    await fetchConsolidatedMetrics(sort, sortDir, page, pageSize, {
      search,
      content,
      collector,
      season,
      tdhView
    }).then((result) => {
      if (downloadAll || downloadPage) {
        return returnCSVResult('consolidated_metrics', result.data, res);
      } else {
        return returnPaginatedResult(result, req, res);
      }
    });
  }
);
