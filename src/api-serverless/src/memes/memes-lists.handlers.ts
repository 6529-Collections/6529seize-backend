import { nextPageUrl, resolveSortDirection } from '@/api/api-helpers';
import type {
  GetMemeArtistsNamesRequest,
  GetMemeArtistsNamesResponse,
  GetMemelabArtistsNamesRequest,
  GetMemelabArtistsNamesResponse,
  GetMemesLatestRequest,
  GetMemesLatestResponse,
  GetMemesLiteRequest,
  GetMemesLiteResponse,
  GetNewMemesSeasonsRequest,
  GetNewMemesSeasonsResponse
} from '@/api/generated/routes/operations';
import {
  fetchArtistsNamesMemeLab,
  fetchArtistsNamesMemes,
  fetchMemesLatest,
  fetchMemesLite,
  fetchNewMemesSeasons
} from '@/db-api';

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

export async function handleGetMemeArtistsNames(
  _req: GetMemeArtistsNamesRequest
): Promise<GetMemeArtistsNamesResponse> {
  return await fetchArtistsNamesMemes();
}

export async function handleGetMemelabArtistsNames(
  _req: GetMemelabArtistsNamesRequest
): Promise<GetMemelabArtistsNamesResponse> {
  return await fetchArtistsNamesMemeLab();
}

export async function handleGetNewMemesSeasons(
  _req: GetNewMemesSeasonsRequest
): Promise<GetNewMemesSeasonsResponse> {
  return await fetchNewMemesSeasons();
}

export async function handleGetMemesLite(
  req: GetMemesLiteRequest
): Promise<GetMemesLiteResponse> {
  const result = await fetchMemesLite(
    sortKeywordDefaultAsc(req.query.sort_direction)
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetMemesLatest(
  _req: GetMemesLatestRequest
): Promise<GetMemesLatestResponse> {
  const result = await fetchMemesLatest();
  result.metadata = JSON.parse(result.metadata);
  result.metadata.animation_details =
    typeof result.metadata.animation_details === 'string'
      ? JSON.parse(result.metadata.animation_details)
      : result.metadata.animation_details;
  return result;
}
