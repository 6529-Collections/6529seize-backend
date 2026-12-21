import type { Response } from 'express';
import * as Joi from 'joi';
import {
  resolveSortDirection,
  returnCSVResult,
  returnPaginatedResult
} from '@/api/api-helpers';
import type {
  GetAggregatedActivityByConsolidationKeyRequest,
  GetAggregatedActivityByConsolidationKeyResponse,
  GetAggregatedActivityByWalletRequest,
  GetAggregatedActivityByWalletResponse,
  GetAggregatedActivityRequest,
  GetAggregatedActivityResponse,
  GetMemesAggregatedActivityByConsolidationKeyRequest,
  GetMemesAggregatedActivityByConsolidationKeyResponse,
  GetMemesAggregatedActivityByWalletRequest,
  GetMemesAggregatedActivityByWalletResponse
} from '@/api/generated/routes/operations';
import {
  fetchAggregatedActivity,
  fetchAggregatedActivityForConsolidationKey,
  fetchAggregatedActivityForWallet,
  fetchMemesAggregatedActivityForConsolidationKey,
  fetchMemesAggregatedActivityForWallet
} from '@/api/aggregated-activity/api.aggregated-activity.db';
import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { MetricsCollector, MetricsContent } from '@/api/tdh/api.tdh.db';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { enums } from '@/enums';
import { NotFoundException } from '@/exceptions';

export const AGGREGATED_ACTIVITY_SORT = [
  'primary_purchases_count',
  'primary_purchases_value',
  'secondary_purchases_count',
  'secondary_purchases_value',
  'sales_count',
  'sales_value',
  'transfers_in',
  'transfers_out',
  'airdrops',
  'burns'
];

interface AggregatedActivityQuery {
  sort?: string;
  page: number;
  page_size: number;
  search?: string;
  season?: number;
  content?: string;
  collector?: string;
  sort_direction?: string;
}

export const AggregatedActivityQuerySchema: Joi.ObjectSchema<AggregatedActivityQuery> =
  Joi.object<AggregatedActivityQuery>({
    sort: Joi.string().allow(''),
    page: Joi.number().integer().positive().default(1),
    page_size: Joi.number().integer().positive().default(DEFAULT_PAGE_SIZE),
    search: Joi.string().max(2000).allow(''),
    season: Joi.number().integer().positive(),
    content: Joi.string().max(100).allow(''),
    collector: Joi.string().max(100).allow(''),
    sort_direction: Joi.string().max(10).allow('')
  }).unknown(true);

/**
 * GET /aggregated-activity: one page as JSON, or CSV when `download_page` or
 * `download_all` has any value. Raw mode, because the handler picks the
 * body's format; the body is the hand-wired route's, unchanged, and reads
 * the two flags from the query as Express parsed it.
 */
export async function handleGetAggregatedActivity(
  req: GetAggregatedActivityRequest,
  res: Response<GetAggregatedActivityResponse>
): Promise<void> {
  const query = getValidatedByJoiOrThrow(
    req.query,
    AggregatedActivityQuerySchema
  );
  let page = query.page;
  let pageSize = query.page_size;
  const sort =
    query.sort && AGGREGATED_ACTIVITY_SORT.includes(query.sort.toLowerCase())
      ? query.sort
      : AGGREGATED_ACTIVITY_SORT[0];
  const sortDir = resolveSortDirection(query.sort_direction);
  const search = query.search;
  const content = enums.resolve(MetricsContent, query.content);
  const season = query.season;
  const collector = enums.resolve(MetricsCollector, query.collector);

  const downloadPage = req.query.download_page;
  const downloadAll = req.query.download_all;
  if (downloadAll) {
    pageSize = Number.MAX_SAFE_INTEGER;
    page = 1;
  }

  await fetchAggregatedActivity(sort, sortDir, page, pageSize, {
    search,
    content,
    collector,
    season
  }).then((result) => {
    if (downloadAll || downloadPage) {
      return returnCSVResult('consolidated_metrics', result.data, res);
    } else {
      return returnPaginatedResult(result, req, res);
    }
  });
}

export async function handleGetAggregatedActivityByConsolidationKey(
  req: GetAggregatedActivityByConsolidationKeyRequest
): Promise<GetAggregatedActivityByConsolidationKeyResponse> {
  const consolidationKey = req.params.consolidation_key;

  const result =
    await fetchAggregatedActivityForConsolidationKey(consolidationKey);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Consolidated Aggregated activity for ${consolidationKey} not found`
  );
}

export async function handleGetMemesAggregatedActivityByConsolidationKey(
  req: GetMemesAggregatedActivityByConsolidationKeyRequest
): Promise<GetMemesAggregatedActivityByConsolidationKeyResponse> {
  const consolidationKey = req.params.consolidation_key;
  const result =
    await fetchMemesAggregatedActivityForConsolidationKey(consolidationKey);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Consolidated Memes Aggregated activity for ${consolidationKey} not found`
  );
}

export async function handleGetAggregatedActivityByWallet(
  req: GetAggregatedActivityByWalletRequest
): Promise<GetAggregatedActivityByWalletResponse> {
  const wallet = req.params.wallet;

  const result = await fetchAggregatedActivityForWallet(wallet);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Wallet Aggregated activity for ${wallet} not found`
  );
}

export async function handleGetMemesAggregatedActivityByWallet(
  req: GetMemesAggregatedActivityByWalletRequest
): Promise<GetMemesAggregatedActivityByWalletResponse> {
  const wallet = req.params.wallet;

  const result = await fetchMemesAggregatedActivityForWallet(wallet);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Wallet Memes Aggregated activity for ${wallet} not found`
  );
}
