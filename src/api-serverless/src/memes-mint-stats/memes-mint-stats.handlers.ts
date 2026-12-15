import { nextPageUrl, transformPaginatedResponse } from '@/api/api-helpers';
import { ApiPageSortDirection } from '@/api/generated/models/ApiPageSortDirection';
import type {
  GetMemesMintStatsByIdRequest,
  GetMemesMintStatsByIdResponse,
  GetMemesMintStatsRequest,
  GetMemesMintStatsResponse,
  GetMemesMintStatsTotalRequest,
  GetMemesMintStatsTotalResponse,
  GetMemesMintStatsYearlyRequest,
  GetMemesMintStatsYearlyResponse
} from '@/api/generated/routes/operations';
import {
  fetchMemesMintStatById,
  fetchMemesMintStats,
  fetchMemesMintStatsTotals,
  fetchMemesMintStatsYearly
} from '@/api/memes-mint-stats/api.memes-mint-stats.db';
import { rowToApiMemesMintStat } from '@/api/memes-mint-stats/api.memes-mint-stats.mappers';
import { DEFAULT_MAX_SIZE, DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { NotFoundException } from '@/exceptions';
import * as Joi from 'joi';

const ListQuerySchema = Joi.object<{
  page: number;
  page_size: number;
  sort_direction: ApiPageSortDirection;
}>({
  page: Joi.number().integer().min(1).default(1),
  page_size: Joi.number()
    .integer()
    .min(1)
    .max(DEFAULT_MAX_SIZE)
    .default(DEFAULT_PAGE_SIZE),
  sort_direction: Joi.string()
    .valid(...Object.values(ApiPageSortDirection))
    .default(ApiPageSortDirection.Asc)
});

const IdParamsSchema = Joi.object<{ id: number }>({
  id: Joi.number().integer().min(1).required()
});

export async function handleGetMemesMintStats(
  req: GetMemesMintStatsRequest
): Promise<GetMemesMintStatsResponse> {
  const query = getValidatedByJoiOrThrow(req.query, ListQuerySchema);
  const result = await fetchMemesMintStats(
    query.page,
    query.page_size,
    query.sort_direction
  );
  const page = transformPaginatedResponse(rowToApiMemesMintStat, result);
  page.next = nextPageUrl(req, page.next);
  return page;
}

export async function handleGetMemesMintStatsTotal(
  _req: GetMemesMintStatsTotalRequest
): Promise<GetMemesMintStatsTotalResponse> {
  return fetchMemesMintStatsTotals();
}

export async function handleGetMemesMintStatsYearly(
  _req: GetMemesMintStatsYearlyRequest
): Promise<GetMemesMintStatsYearlyResponse> {
  return fetchMemesMintStatsYearly();
}

export async function handleGetMemesMintStatsById(
  req: GetMemesMintStatsByIdRequest
): Promise<GetMemesMintStatsByIdResponse> {
  const { id } = getValidatedByJoiOrThrow(req.params, IdParamsSchema);
  const result = await fetchMemesMintStatById(id);
  if (!result) {
    throw new NotFoundException(`Memes mint stats for id ${id} not found`);
  }
  return rowToApiMemesMintStat(result);
}
