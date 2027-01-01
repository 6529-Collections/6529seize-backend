import * as Joi from 'joi';
import { Timer } from '@/time';
import { getAuthenticationContext } from '@/api/auth/auth';
import { dropBookmarksApiService } from '@/api/drops/drop-bookmarks.api.service';
import { ApiPageSortDirection } from '@/api/generated/models/ApiPageSortDirection';
import type {
  GetBookmarkedDropsRequest as GetBookmarkedDropsOperationRequest,
  GetBookmarkedDropsResponse
} from '@/api/generated/routes/operations';
import { DEFAULT_MAX_SIZE, DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { getValidatedByJoiOrThrow } from '@/api/validation';

interface GetBookmarkedDropsRequest {
  wave_id: string | null;
  page_size: number;
  page: number;
  sort_direction: ApiPageSortDirection;
}

/**
 * The route sends `Cache-Control: private, no-store` after auth
 * (`x-6529-router.headers.afterAuth`), as the hand-wired route did first
 * thing in its handler.
 */
export async function handleGetBookmarkedDrops(
  req: GetBookmarkedDropsOperationRequest
): Promise<GetBookmarkedDropsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = { timer, authenticationContext };
  const searchRequest: GetBookmarkedDropsRequest = getValidatedByJoiOrThrow(
    req.query,
    GetBookmarkedDropsRequestSchema
  );
  return await dropBookmarksApiService.getBookmarkedDrops(searchRequest, ctx);
}

const GetBookmarkedDropsRequestSchema = Joi.object<GetBookmarkedDropsRequest>({
  wave_id: Joi.string().default(null),
  page_size: Joi.number()
    .integer()
    .default(DEFAULT_PAGE_SIZE)
    .max(DEFAULT_MAX_SIZE)
    .min(1),
  page: Joi.number().integer().default(1).min(1),
  sort_direction: Joi.string()
    .valid(...Object.values(ApiPageSortDirection))
    .default(ApiPageSortDirection.Desc)
});
