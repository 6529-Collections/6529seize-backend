import * as db from '@/db-api';
import * as Joi from 'joi';
import { DISTRIBUTION_PAGE_SIZE, SORT_DIRECTIONS } from '@/api/api-constants';
import { REMEMES_SORT } from '@/api/api-filters';
import { getPage, getPageSize, nextPageUrl } from '@/api/api-helpers';
import type {
  GetRememesRequest,
  GetRememesResponse
} from '@/api/generated/routes/operations';
import { optionalQueryString } from '@/api/query-values';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  canonicalRememeMemeId,
  MAX_REMEME_MEME_ID_DIGITS
} from '@/rememe-meme-id';

export const MAX_REMEMES_MEME_IDS = 50;

interface RememesQuery {
  meme_id?: string;
  contract?: string;
  id?: string;
  token_type?: string;
}

const ALPHANUMERIC = /^[A-Za-z0-9]+$/;
// One non-negative integer with at most MAX_REMEME_MEME_ID_DIGITS significant
// digits. Leading zeros are allowed and removed by canonicalRememeMemeId; the
// two alternatives never match the same input.
const MEME_ID_PATTERN = `(?:0*[1-9]\\d{0,${MAX_REMEME_MEME_ID_DIGITS - 1}}|0+)`;
// Up to MAX_REMEMES_MEME_IDS comma-separated meme ids.
const MEME_IDS_PATTERN = new RegExp(
  `^${MEME_ID_PATTERN}(?:,${MEME_ID_PATTERN}){0,${MAX_REMEMES_MEME_IDS - 1}}$`
);

/** Rewrites each meme id to its canonical integer form ("007" -> "7"). */
function toCanonicalMemeIds(value: string, helpers: Joi.CustomHelpers) {
  const canonical: string[] = [];
  for (const piece of value.split(',')) {
    const id = canonicalRememeMemeId(piece);
    if (id === null) {
      return helpers.error('any.invalid');
    }
    canonical.push(id);
  }
  return canonical.join(',');
}

export const RememesQuerySchema: Joi.ObjectSchema<RememesQuery> =
  Joi.object<RememesQuery>({
    meme_id: Joi.string()
      .pattern(MEME_IDS_PATTERN, 'comma-separated meme ids')
      .custom(toCanonicalMemeIds, 'canonical meme ids')
      .allow(''),
    contract: Joi.string().pattern(ALPHANUMERIC).max(50).allow(''),
    id: Joi.string().pattern(ALPHANUMERIC).max(100).allow(''),
    token_type: Joi.string().pattern(ALPHANUMERIC).max(50).allow('')
  }).unknown(true);

/** Parses JSON columns in place and drops internal processing fields. */
export function toPublicRememeRow(row: any): any {
  row.metadata = JSON.parse(row.metadata);
  row.media = JSON.parse(row.media);
  row.contract_opensea_data = JSON.parse(row.contract_opensea_data);
  row.meme_references = JSON.parse(row.meme_references);
  row.replicas = row.replicas.split(',');
  // Media-processing diagnostics are internal; they are not part of the API.
  delete row.s3_image_processing_error;
  return row;
}

// The SQL keyword for a direction that passed the check: ORDER BY gets the
// keyword, not the caller's text, and sorts the same way.
function sqlSortDirection(direction: string): 'ASC' | 'DESC' {
  return direction.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
}

/** `GET /rememes`: the handler body as the hand-wired route had it. */
export async function handleGetRememes(
  req: GetRememesRequest
): Promise<GetRememesResponse> {
  const query = getValidatedByJoiOrThrow(req.query, RememesQuerySchema);
  const memeIds = query.meme_id;
  const pageSize = getPageSize(req, DISTRIBUTION_PAGE_SIZE);
  const page = getPage(req);
  const contract = query.contract;
  const id = query.id;
  const tokenType = query.token_type;
  // Read as the untyped query, as before: the spec lists one sort value,
  // the route accepts every value in REMEMES_SORT.
  const rawQuery = req.query as Record<string, any>;

  const sort =
    rawQuery.sort && REMEMES_SORT.includes(rawQuery.sort)
      ? rawQuery.sort
      : undefined;

  // A repeated sort_direction is a 400; it used to fail with a TypeError.
  const sortDirection = optionalQueryString(rawQuery, 'sort_direction');
  const sortDir =
    sortDirection &&
    (SORT_DIRECTIONS as string[]).includes(sortDirection.toUpperCase())
      ? sqlSortDirection(sortDirection)
      : 'desc';
  const result = await db.fetchRememes(
    memeIds,
    pageSize,
    page,
    contract,
    id,
    tokenType,
    sort,
    sortDir
  );
  result.data.forEach(toPublicRememeRow);
  result.next = nextPageUrl(req, result.next);
  return result as unknown as GetRememesResponse;
}
