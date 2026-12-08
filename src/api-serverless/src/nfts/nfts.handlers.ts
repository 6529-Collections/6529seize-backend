import {
  getPage,
  getPageSize,
  nextPageUrl,
  resolveSortDirection,
  transformPaginatedResponse
} from '@/api/api-helpers';
import { NFTS_PAGE_SIZE } from '@/api/api-constants';
import { ApiNft } from '@/api/generated/models/ApiNft';
import type {
  GetNftsRequest,
  GetNftsResponse
} from '@/api/generated/routes/operations';
import { optionalQueryString } from '@/api/query-values';
import { fetchNFTs } from '@/db-api';
import { NFT } from '@/entities/INFT';

/**
 * ORDER BY gets a keyword, never the caller's string. resolveSortDirection
 * already accepts only asc or desc, in any case, so the order is unchanged.
 */
function sortKeyword(direction: unknown): 'ASC' | 'DESC' {
  return resolveSortDirection(direction).toUpperCase() === 'ASC'
    ? 'ASC'
    : 'DESC';
}

function toApiNft(orig: NFT & { has_distribution: boolean }): ApiNft {
  const metadata = JSON.parse(orig.metadata!);
  return {
    ...orig,
    name: orig.name!,
    token_type: orig.token_type as any,
    uri: orig.uri ?? null,
    thumbnail: orig.thumbnail!,
    image: orig.image ?? null,
    animation: orig.animation ?? null,
    metadata: {
      ...metadata,
      animation_details:
        typeof metadata.animation_details === 'string'
          ? JSON.parse(metadata.animation_details)
          : metadata.animation_details
    },
    scaled: orig.scaled!,
    compressed_animation: orig.compressed_animation ?? null,
    icon: orig.icon!,
    mint_date: orig.mint_date ?? null
  };
}

export async function handleGetNfts(
  req: GetNftsRequest
): Promise<GetNftsResponse> {
  const pageSize = getPageSize(req, NFTS_PAGE_SIZE);
  const page = getPage(req);
  const sortDir = sortKeyword(req.query.sort_direction);
  // Express parses the query; a repeated id or contract is an array here.
  const query = req.query as Record<string, unknown>;
  const contracts = optionalQueryString(query, 'contract');
  const nfts = optionalQueryString(query, 'id');
  const result = transformPaginatedResponse(
    toApiNft,
    await fetchNFTs(pageSize, page, contracts, nfts, sortDir)
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}
