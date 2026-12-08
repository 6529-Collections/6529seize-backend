import { nextPageUrl, resolveSortDirection } from '@/api/api-helpers';
import type {
  GetNftOwnersByConsolidationKeyRequest,
  GetNftOwnersByConsolidationKeyResponse,
  GetNftOwnersRequest,
  GetNftOwnersResponse
} from '@/api/generated/routes/operations';
import {
  fetchAllNftOwners,
  fetchNftOwnersForConsolidation
} from '@/api/nft-owners/api.nft-owners.db';
import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { optionalQueryString } from '@/api/query-values';

// The query as it arrived: optionalQueryString still turns a repeated value
// into a 400, as before.
function rawQuery(query: object): Record<string, unknown> {
  return query as Record<string, unknown>;
}

/**
 * ORDER BY gets a keyword, never the caller's string. resolveSortDirection
 * already accepts only asc or desc, in any case, so the order is unchanged.
 */
function sortKeyword(direction: unknown): 'ASC' | 'DESC' {
  return resolveSortDirection(direction).toUpperCase() === 'ASC'
    ? 'ASC'
    : 'DESC';
}

export async function handleGetNftOwners(
  req: GetNftOwnersRequest
): Promise<GetNftOwnersResponse> {
  const contract = optionalQueryString(rawQuery(req.query), 'contract');
  const tokenId = optionalQueryString(rawQuery(req.query), 'token_id');
  const sortDir = sortKeyword(req.query.sort_direction);
  const page = req.query.page ?? 1;
  const pageSize = req.query.page_size ?? DEFAULT_PAGE_SIZE;
  const result = await fetchAllNftOwners(
    contract,
    tokenId,
    page,
    pageSize,
    sortDir
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetNftOwnersByConsolidationKey(
  req: GetNftOwnersByConsolidationKeyRequest
): Promise<GetNftOwnersByConsolidationKeyResponse> {
  const consolidationKey = req.params.consolidation_key;
  const contract = optionalQueryString(rawQuery(req.query), 'contract');
  const tokenId = optionalQueryString(rawQuery(req.query), 'token_id');
  const page = req.query.page ?? 1;
  const pageSize = req.query.page_size ?? DEFAULT_PAGE_SIZE;
  const result = await fetchNftOwnersForConsolidation(
    consolidationKey,
    contract,
    tokenId,
    page,
    pageSize
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}
