import { NFT_TDH_SORT } from '@/api/api-filters';
import { nextPageUrl, resolveSortDirection } from '@/api/api-helpers';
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
  normalizePageSize
} from '@/api/page-request';
import { fetchConsolidatedTdh, fetchNftTdh } from '@/api/tdh/api.tdh.db';
import {
  assertSearchTermLimit,
  MAX_TDH_JSON_PAGE_SIZE
} from '@/api/tdh/api.tdh.limits';
import { NotFoundException } from '@/exceptions';
import { parseTdhDataFromDB } from '@/sql_helpers';
import { Timer } from '@/time';

/**
 * The query as Express parsed it (validation works on a copy), so the values
 * are text or absent; normalizePage and normalizePageSize do the coercion.
 */
interface NftTdhRawQuery {
  sort?: string;
  sort_direction?: string;
  page?: string;
  page_size?: string;
  search?: string;
}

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
  const sort =
    query.sort && NFT_TDH_SORT.includes(query.sort.toLowerCase())
      ? query.sort
      : NFT_TDH_SORT[0];
  const sortDir = resolveSortDirection(query.sort_direction);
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
