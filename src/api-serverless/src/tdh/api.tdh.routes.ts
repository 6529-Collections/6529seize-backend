import { Request, Response } from 'express';
import * as Joi from 'joi';
import { enums } from '@/enums';
import { BadRequestException, NotFoundException } from '@/exceptions';
import { parseTdhDataFromDB } from '@/sql_helpers';
import { Timer } from '@/time';
import { NFT_TDH_SORT } from '@/api/api-filters';
import {
  resolveSortDirection,
  returnCSVResult,
  returnPaginatedResult
} from '@/api/api-helpers';
import { ApiResponse } from '@/api/api-response';
import { asyncRouter } from '@/api/async.router';
import { ApiConsolidatedTdh } from '@/api/generated/models/ApiConsolidatedTdh';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import {
  DEFAULT_MAX_SIZE,
  DEFAULT_PAGE_SIZE,
  normalizePage,
  normalizePageSize
} from '@/api/page-request';
import { cacheRequest } from '@/api/request-cache';
import { resolveMetricsSort } from '@/api/tdh/api.tdh.metrics-sort';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  fetchConsolidatedMetrics,
  fetchConsolidatedTdh,
  fetchNftTdh,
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

/** Largest page served as JSON; larger requests are clamped. */
export const MAX_TDH_JSON_PAGE_SIZE = DEFAULT_MAX_SIZE;
/**
 * Row limit for the `download_all` CSV export of the whole leaderboard. It
 * is far above the number of consolidations and only bounds the query.
 */
export const MAX_TDH_CSV_ROWS = 100_000;
/** Most comma-separated terms accepted in `search`. */
export const MAX_TDH_SEARCH_TERMS = 50;

export function assertSearchTermLimit(search: unknown) {
  if (typeof search !== 'string') {
    return;
  }
  if (search.split(',').length > MAX_TDH_SEARCH_TERMS) {
    throw new BadRequestException(
      `search accepts at most ${MAX_TDH_SEARCH_TERMS} comma-separated terms`
    );
  }
}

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
  `/nft/:contract/:nft_id`,
  cacheRequest(),
  async function (
    req: Request<
      {
        contract: string;
        nft_id: number;
      },
      any,
      any,
      {
        sort?: string;
        sort_direction: any;
        page?: number;
        page_size?: number;
        search?: string;
      }
    >,
    res: any
  ) {
    const contract = req.params.contract;
    const nftId = req.params.nft_id;
    const page = normalizePage(req.query.page);
    const pageSize = normalizePageSize(
      req.query.page_size,
      MAX_TDH_JSON_PAGE_SIZE,
      DEFAULT_PAGE_SIZE
    );
    const sort =
      req.query.sort && NFT_TDH_SORT.includes(req.query.sort.toLowerCase())
        ? req.query.sort
        : NFT_TDH_SORT[0];
    const sortDir = resolveSortDirection(req.query.sort_direction);
    const search = req.query.search;
    assertSearchTermLimit(search);

    await fetchNftTdh(
      contract,
      nftId,
      sort,
      sortDir,
      page,
      pageSize,
      search
    ).then((result) => {
      return returnPaginatedResult(result, req, res);
    });
  }
);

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

router.get(
  '/consolidation/:identity',
  cacheRequest(),
  async function (
    req: Request<{ identity: string }, any, any, any>,
    res: Response<ApiResponse<ApiConsolidatedTdh>>
  ) {
    const identity = req.params.identity;
    const timer = Timer.getFromRequest(req);
    const consolidationKey = await identityFetcher
      .getIdentityAndConsolidationsByIdentityKey(
        { identityKey: identity },
        { timer }
      )
      .then((result) => result?.consolidation_key ?? identity);

    const result = await fetchConsolidatedTdh(consolidationKey);
    if (result) {
      const parsedResult = parseTdhDataFromDB(result);
      return res.json(parsedResult);
    }
    throw new NotFoundException(`Consolidated TDH for ${identity} not found`);
  }
);
