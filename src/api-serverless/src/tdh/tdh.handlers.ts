import { NFT_TDH_SORT } from '@/api/api-filters';
import { SORT_DIRECTIONS } from '@/api/api-constants';
import { nextPageUrl } from '@/api/api-helpers';
import type {
  GetConsolidatedTdhRequest,
  GetConsolidatedTdhResponse,
  GetNftTdhRequest,
  GetNftTdhResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import {
  DEFAULT_PAGE_SIZE,
  normalizePage,
  normalizePageSize,
  PageSortDirection
} from '@/api/page-request';
import { fetchConsolidatedTdh, fetchNftTdh } from '@/api/tdh/api.tdh.db';
import {
  assertSearchTermLimit,
  MAX_TDH_JSON_PAGE_SIZE
} from '@/api/tdh/api.tdh.limits';
import { optionalQueryString } from '@/api/query-values';
import { NotFoundException } from '@/exceptions';
import { parseTdhDataFromDB } from '@/sql_helpers';
import { Timer } from '@/time';

/**
 * The query as Express parsed it (validation works on a copy): text or absent,
 * except that a repeated parameter arrives as an array, which makes sort and
 * sort_direction throw as they did on the hand-wired route. normalizePage and
 * normalizePageSize do the coercion.
 */
type NftTdhRawQuery = {
  sort?: string;
  sort_direction?: string;
  page?: string;
  page_size?: string;
  search?: string;
};

export async function handleGetNftTdh(
  req: GetNftTdhRequest
): Promise<GetNftTdhResponse> {
  const query = req.query as unknown as NftTdhRawQuery;
  const contract = req.params.contract;
  const nftId = req.params.nft_id;
  const page = normalizePage(query.page);
  const pageSize = normalizePageSize(
    query.page_size,
    MAX_TDH_JSON_PAGE_SIZE,
    DEFAULT_PAGE_SIZE
  );
  // The ORDER BY gets the listed spelling, never the caller's text. MySQL reads
  // column names, aliases and ASC/DESC without regard to case, so the rows and
  // their order are the same as when the caller's casing went through.
  const sortKey = query.sort ? query.sort.toLowerCase() : undefined;
  const sort = NFT_TDH_SORT.find((name) => name === sortKey) ?? NFT_TDH_SORT[0];
  // A repeated sort_direction is a 400; it used to fail with a TypeError.
  const sortDirection = optionalQueryString(query, 'sort_direction');
  const directionKey = sortDirection ? sortDirection.toUpperCase() : undefined;
  const sortDir =
    SORT_DIRECTIONS.find((direction) => direction === directionKey) ??
    PageSortDirection.DESC;
  const search = query.search;
  assertSearchTermLimit(search);

  const result = await fetchNftTdh(
    contract,
    nftId,
    sort,
    sortDir,
    page,
    pageSize,
    search
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetConsolidatedTdh(
  req: GetConsolidatedTdhRequest
): Promise<GetConsolidatedTdhResponse> {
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
    return parseTdhDataFromDB(result);
  }
  throw new NotFoundException(`Consolidated TDH for ${identity} not found`);
}
