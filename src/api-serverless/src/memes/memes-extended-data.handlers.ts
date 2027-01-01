import { NFTS_PAGE_SIZE } from '@/api/api-constants';
import { MEMES_EXTENDED_SORT } from '@/api/api-filters';
import {
  getPage,
  getPageSize,
  nextPageUrl,
  resolveSortDirection
} from '@/api/api-helpers';
import type {
  GetMemesExtendedDataRequest,
  GetMemesExtendedDataResponse
} from '@/api/generated/routes/operations';
import { optionalQueryString } from '@/api/query-values';
import { fetchMemesExtended } from '@/db-api';

/**
 * ORDER BY gets a keyword, never the caller's string. resolveSortDirection
 * already accepts only asc or desc, in any case, so the order is unchanged.
 */
function sortKeyword(direction: unknown): 'ASC' | 'DESC' {
  return resolveSortDirection(direction).toUpperCase() === 'ASC'
    ? 'ASC'
    : 'DESC';
}

/** The listed column name itself, so ORDER BY never gets the caller's string. */
function sortColumn(sort: unknown): string {
  return (
    MEMES_EXTENDED_SORT.find((it) => it === sort) ?? MEMES_EXTENDED_SORT[0]
  );
}

export async function handleGetMemesExtendedData(
  req: GetMemesExtendedDataRequest
): Promise<GetMemesExtendedDataResponse> {
  const pageSize = getPageSize(req, NFTS_PAGE_SIZE);
  const page = getPage(req);
  // Express parses the query; a repeated id or season is an array here.
  const query = req.query as Record<string, unknown>;
  const nfts = optionalQueryString(query, 'id');
  const seasons = optionalQueryString(query, 'season');
  const result = await fetchMemesExtended(
    pageSize,
    page,
    nfts,
    seasons,
    sortColumn(req.query.sort),
    sortKeyword(req.query.sort_direction)
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}
