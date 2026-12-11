import { getAuthenticationContext } from '@/api/auth/auth';
import type {
  CheckRepCategoryAvailabilityRequest,
  CheckRepCategoryAvailabilityResponse,
  GetTopRepCategoriesRequest,
  GetTopRepCategoriesResponse,
  SearchRepCategoriesRequest,
  SearchRepCategoriesResponse
} from '@/api/generated/routes/operations';
import { globalRepCategoryApiService } from '@/api/rep-categories/global-rep-category.api.service';
import { BadRequestException } from '@/exceptions';
import { abusivenessCheckDb } from '@/profiles/abusiveness-check.db';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import { Timer } from '@/time';

export async function handleGetTopRepCategories(
  req: GetTopRepCategoriesRequest
): Promise<GetTopRepCategoriesResponse> {
  const timer = Timer.getFromRequest(req);
  // The route has no auth middleware (auth: none), so this context is always
  // anonymous, as on the old hand-wired route: the suggestions are the same
  // for every caller and never personalised.
  return globalRepCategoryApiService.getSuggestedCategories({
    timer,
    authenticationContext: await getAuthenticationContext(req, timer)
  });
}

export async function handleSearchRepCategories(
  req: SearchRepCategoriesRequest
): Promise<SearchRepCategoriesResponse> {
  const searchParam = req.query.param?.trim() ?? '';
  if (searchParam.length < 3 || searchParam.length > 100) {
    return [];
  }
  return abusivenessCheckDb.searchAllowedTextsLike({
    text: searchParam,
    limit: 10
  });
}

export async function handleCheckRepCategoryAvailability(
  req: CheckRepCategoryAvailabilityRequest
): Promise<CheckRepCategoryAvailabilityResponse> {
  const searchParam = req.query.param?.trim() ?? '';
  if (searchParam.length < 3 || searchParam.length > 100) {
    throw new BadRequestException(`Given category is not allowed`);
  }
  // Read-only probe: no moderation rows and no new category suggestions.
  const abusivenessDetectionResult =
    await abusivenessCheckService.probeRepPhrase(searchParam);
  if (abusivenessDetectionResult.status === 'DISALLOWED') {
    throw new BadRequestException(
      abusivenessDetectionResult.explanation ?? 'Given category is not allowed'
    );
  }
  return true;
}
