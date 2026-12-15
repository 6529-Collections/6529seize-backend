import { NFTS_PAGE_SIZE } from '@/api/api-constants';
import {
  getPage,
  getPageSize,
  nextPageUrl,
  resolveSortDirection
} from '@/api/api-helpers';
import type {
  GetGradientsRequest,
  GetGradientsResponse,
  GetNftHistoryRequest,
  GetNftHistoryResponse,
  GetNftMediaByContractRequest,
  GetNftMediaByContractResponse,
  SearchNftsRequest,
  SearchNftsResponse
} from '@/api/generated/routes/operations';
import { optionalQueryString } from '@/api/query-values';
import {
  fetchGradients,
  fetchNFTMedia,
  fetchNftHistory,
  searchNfts
} from '@/db-api';

const GRADIENT_SORTS = ['id', 'tdh'];

/**
 * ORDER BY gets a keyword, never the caller's string. asc or desc, in any
 * case, is kept; anything else gets ASC, as before.
 */
function sortKeywordDefaultAsc(direction: unknown): 'ASC' | 'DESC' {
  const resolved = resolveSortDirection(direction);
  return resolved === direction && resolved.toUpperCase() === 'DESC'
    ? 'DESC'
    : 'ASC';
}

/** The listed column name itself, so ORDER BY never gets the caller's string. */
function gradientSortColumn(sort: unknown): string {
  return GRADIENT_SORTS.find((it) => it === sort) ?? GRADIENT_SORTS[0];
}

export async function handleGetGradients(
  req: GetGradientsRequest
): Promise<GetGradientsResponse> {
  // Express parses the query; a repeated id is an array here.
  const id = optionalQueryString(req.query as Record<string, unknown>, 'id');
  const pageSize = getPageSize(req, NFTS_PAGE_SIZE);
  const page = getPage(req);
  const result = await fetchGradients(
    id,
    pageSize,
    page,
    gradientSortColumn(req.query.sort),
    sortKeywordDefaultAsc(req.query.sort_direction)
  );
  result.data.forEach((d: any) => {
    d.metadata = JSON.parse(d.metadata);
  });
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetNftMediaByContract(
  req: GetNftMediaByContractRequest
): Promise<GetNftMediaByContractResponse> {
  return await fetchNFTMedia(req.params.contract);
}

export async function handleSearchNfts(
  req: SearchNftsRequest
): Promise<SearchNftsResponse> {
  const pageSize = getPageSize(req);
  // Express parses the query; a repeated search is an array here.
  const search = optionalQueryString(
    req.query as Record<string, unknown>,
    'search'
  );
  return await searchNfts(search, pageSize);
}

export async function handleGetNftHistory(
  req: GetNftHistoryRequest
): Promise<GetNftHistoryResponse> {
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const result = await fetchNftHistory(
    pageSize,
    page,
    req.params.contract,
    req.params.nft_id
  );
  result.data.forEach((a: any) => {
    a.description = JSON.parse(a.description);
  });
  result.next = nextPageUrl(req, result.next);
  return result;
}
