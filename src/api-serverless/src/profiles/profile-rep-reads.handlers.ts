import { Request, Response } from 'express';
import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiResponse } from '@/api/api-response';
import type { ApiProfileReceivedRepRatesState } from '@/api/generated/models/ApiProfileReceivedRepRatesState';
import type { ApiRatingWithProfileInfoAndLevelPage } from '@/api/generated/models/ApiRatingWithProfileInfoAndLevelPage';
import type { ApiRepCategoriesPage } from '@/api/generated/models/ApiRepCategoriesPage';
import type { ApiRepContributorsPage } from '@/api/generated/models/ApiRepContributorsPage';
import { ApiRepDirection } from '@/api/generated/models/ApiRepDirection';
import type { ApiRepOverview } from '@/api/generated/models/ApiRepOverview';
import type { ApiRepRating } from '@/api/generated/models/ApiRepRating';
import type {
  GetProfileRepCategoriesRequest,
  GetProfileRepCategoriesResponse,
  GetProfileRepCategoryContributorsRequest,
  GetProfileRepCategoryContributorsResponse,
  GetProfileRepOverviewRequest,
  GetProfileRepOverviewResponse,
  GetProfileRepRatingRequest,
  GetProfileRepRatingResponse,
  GetProfileRepRatingsByRaterRequest,
  GetProfileRepRatingsByRaterResponse,
  GetProfileRepRatingsReceivedRequest,
  GetProfileRepRatingsReceivedResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { profileRatingDisplay } from '@/api/profiles/profile-rating-display';
import { profileRepOverviewApiService } from '@/api/profiles/profile-rep-overview.api.service';
import { optionalQueryString } from '@/api/query-values';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { REP_CATEGORY_PATTERN } from '@/entities/IAbusivenessDetectionResult';
import { RateMatter } from '@/entities/IRating';
import { isHelpBotCreditCategory } from '@/identity-chain-mirror/help-bot-credit-category';
import {
  GetProfileRatingsRequest,
  ratingsService
} from '@/rates/ratings.service';
import { Timer } from '@/time';

// The six REP reads, served by generated routes in raw mode: each body sets
// `X-6529-Display: completed` through an `onCompleted` callback, so it needs
// `res`. Each exported handler passes the generated request and response to
// the hand-wired route's body, which is moved here unchanged with its
// original types. The generated route sets `X-6529-Display: finalized` first
// (`headers.beforeAuth`).

export async function handleGetProfileRepRatingsByRater(
  req: GetProfileRepRatingsByRaterRequest,
  res: Response<GetProfileRepRatingsByRaterResponse>
): Promise<void> {
  await getRepRatingsByRater(
    req as unknown as GetProfileRatingsRequest,
    res as unknown as Response<
      ApiResponse<ApiRatingWithProfileInfoAndLevelPage>
    >
  );
}

export async function handleGetProfileRepOverview(
  req: GetProfileRepOverviewRequest,
  res: Response<GetProfileRepOverviewResponse>
): Promise<void> {
  await getRepOverview(
    req as unknown as Request<
      { identity: string },
      any,
      any,
      ApiRepOverviewQueryParams,
      any
    >,
    res as unknown as Response<ApiResponse<ApiRepOverview>>
  );
}

export async function handleGetProfileRepCategories(
  req: GetProfileRepCategoriesRequest,
  res: Response<GetProfileRepCategoriesResponse>
): Promise<void> {
  await getRepCategories(
    req as unknown as Request<
      { identity: string },
      any,
      any,
      ApiRepCategoriesQueryParams,
      any
    >,
    res as unknown as Response<ApiResponse<ApiRepCategoriesPage>>
  );
}

export async function handleGetProfileRepCategoryContributors(
  req: GetProfileRepCategoryContributorsRequest,
  res: Response<GetProfileRepCategoryContributorsResponse>
): Promise<void> {
  await getRepCategoryContributors(
    req as unknown as Request<
      { identity: string; category: string },
      any,
      any,
      ApiRepContributorsQueryParams,
      any
    >,
    res as unknown as Response<ApiResponse<ApiRepContributorsPage>>
  );
}

export async function handleGetProfileRepRatingsReceived(
  req: GetProfileRepRatingsReceivedRequest,
  res: Response<GetProfileRepRatingsReceivedResponse>
): Promise<void> {
  await getRepRatingsReceived(
    req as unknown as Request<
      { identity: string },
      any,
      any,
      {
        rater?: string | null;
      },
      any
    >,
    res as unknown as Response<ApiResponse<ApiProfileReceivedRepRatesState>>
  );
}

export async function handleGetProfileRepRating(
  req: GetProfileRepRatingRequest,
  res: Response<GetProfileRepRatingResponse>
): Promise<void> {
  await getRepRating(
    req as unknown as Request<
      { identity: string },
      any,
      any,
      { readonly from_identity?: string; readonly category: string },
      any
    >,
    res as unknown as Response<ApiResponse<ApiRepRating>>
  );
}

async function getReceivedRatingsStats(
  raterProfileId: string | null,
  targetProfileId: string | null,
  onCompleted: () => void
): Promise<ApiProfileReceivedRepRatesState> {
  const repRatesLeftForRater = raterProfileId
    ? await ratingsService.getRatesLeftOnMatterForProfile({
        profile_id: raterProfileId,
        matter: RateMatter.REP
      })
    : null;

  const display = targetProfileId
    ? await profileRatingDisplay(
        targetProfileId,
        'incoming',
        'REP',
        onCompleted
      )
    : null;
  const ratingStats = display
    ? display.received(raterProfileId)
    : targetProfileId
      ? await ratingsService.getAllRatingsForMatterOnProfileGroupedByCategories(
          {
            matter: RateMatter.REP,
            matter_target_id: targetProfileId,
            rater_profile_id: raterProfileId ?? null
          }
        )
      : [];

  const numberOfProfileReppers = display
    ? display.contributors().length
    : targetProfileId
      ? await ratingsService.getNumberOfRatersForMatterOnProfile({
          matter: RateMatter.REP,
          profile_id: targetProfileId
        })
      : 0;

  return {
    total_rep_rating: ratingStats.reduce(
      (acc, it) => acc + (it.rating ?? 0),
      0
    ),
    total_rep_rating_by_rater: !raterProfileId
      ? null
      : ratingStats.reduce((acc, it) => acc + (it.rater_contribution ?? 0), 0),
    number_of_raters: numberOfProfileReppers,
    rep_rates_left_for_rater: repRatesLeftForRater,
    rating_stats: ratingStats
  };
}

async function getRepRatingsByRater(
  req: GetProfileRatingsRequest,
  res: Response<ApiResponse<ApiRatingWithProfileInfoAndLevelPage>>
) {
  const result = await ratingsService.getRatingsByRatersForMatter({
    queryParams: req.query,
    onCompleted: () => res.setHeader('X-6529-Display', 'completed'),
    identity: req.params.identity,
    matter: RateMatter.REP
  });
  res.send(result);
}

async function getRepOverview(
  req: Request<{ identity: string }, any, any, ApiRepOverviewQueryParams, any>,
  res: Response<ApiResponse<ApiRepOverview>>
) {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(req.query, ApiRepOverviewQuerySchema);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = {
    timer,
    authenticationContext,
    onCompleted: () => res.setHeader('X-6529-Display', 'completed')
  };
  const response = await profileRepOverviewApiService.getOverview(
    {
      identity: req.params.identity.toLowerCase(),
      direction: query.direction,
      page: query.page,
      page_size: query.page_size
    },
    ctx
  );
  res.send(response);
}

async function getRepCategories(
  req: Request<
    { identity: string },
    any,
    any,
    ApiRepCategoriesQueryParams,
    any
  >,
  res: Response<ApiResponse<ApiRepCategoriesPage>>
) {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(
    req.query,
    ApiRepCategoriesQuerySchema
  );
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = {
    timer,
    authenticationContext,
    onCompleted: () => res.setHeader('X-6529-Display', 'completed')
  };
  const response = await profileRepOverviewApiService.getCategories(
    {
      identity: req.params.identity.toLowerCase(),
      direction: query.direction,
      page: query.page,
      page_size: query.page_size,
      top_contributors_limit: query.top_contributors_limit
    },
    ctx
  );
  res.send(response);
}

async function getRepCategoryContributors(
  req: Request<
    { identity: string; category: string },
    any,
    any,
    ApiRepContributorsQueryParams,
    any
  >,
  res: Response<ApiResponse<ApiRepContributorsPage>>
) {
  const timer = Timer.getFromRequest(req);
  const params = getValidatedByJoiOrThrow(
    { ...req.query, ...req.params },
    ApiRepCategoryContributorsQuerySchema
  );
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = {
    timer,
    authenticationContext,
    onCompleted: () => res.setHeader('X-6529-Display', 'completed')
  };
  const response = await profileRepOverviewApiService.getCategoryContributors(
    {
      identity: params.identity.toLowerCase(),
      category: params.category,
      direction: params.direction,
      page: params.page,
      page_size: params.page_size
    },
    ctx
  );
  res.send(response);
}

async function getRepRatingsReceived(
  req: Request<
    { identity: string },
    any,
    any,
    {
      rater?: string | null;
    },
    any
  >,
  res: Response<ApiResponse<ApiProfileReceivedRepRatesState>>
) {
  const identity = req.params.identity.toLowerCase();
  const raterIdentity =
    optionalQueryString(req.query, 'rater')?.toLowerCase() ?? null;
  const timer = Timer.getFromRequest(req);
  const targetProfileId =
    await identityFetcher.getProfileIdByIdentityKeyOrThrow(
      { identityKey: identity },
      { timer }
    );
  const raterProfileId = !raterIdentity
    ? null
    : await identityFetcher.getProfileIdByIdentityKey(
        { identityKey: raterIdentity },
        { timer }
      );
  const response = await getReceivedRatingsStats(
    raterProfileId,
    targetProfileId,
    () => res.setHeader('X-6529-Display', 'completed')
  );
  res.send(response);
}

async function getRepRating(
  req: Request<
    { identity: string },
    any,
    any,
    { readonly from_identity?: string; readonly category: string },
    any
  >,
  res: Response<ApiResponse<ApiRepRating>>
) {
  const identity = req.params.identity;
  const { category, from_identity } = req.query;
  const timer = Timer.getFromRequest(req);
  const [resolvedTargetProfileId, resolvedRaterProfileId] = await Promise.all([
    identityFetcher.getProfileIdByIdentityKeyOrThrow(
      { identityKey: identity },
      { timer }
    ),
    from_identity
      ? identityFetcher.getProfileIdByIdentityKeyOrThrow(
          { identityKey: from_identity },
          { timer }
        )
      : null
  ]);
  if ((from_identity && !resolvedRaterProfileId) || !resolvedTargetProfileId) {
    res.send({ rating: 0 });
  } else {
    const display =
      category && isHelpBotCreditCategory(category)
        ? null
        : await profileRatingDisplay(
            resolvedTargetProfileId,
            'incoming',
            'REP',
            () => res.setHeader('X-6529-Display', 'completed')
          );
    const repRating =
      display?.total(resolvedRaterProfileId ?? null, category ?? null) ??
      (await ratingsService.getRepRating({
        rater_profile_id: resolvedRaterProfileId ?? null,
        target_profile_id: resolvedTargetProfileId,
        category: category ?? null
      }));
    res.send({
      rating: repRating
    });
  }
}

const ApiRepOverviewQuerySchema: Joi.ObjectSchema<ApiRepOverviewQueryParams> =
  Joi.object<ApiRepOverviewQueryParams>({
    direction: Joi.string()
      .valid(...Object.values(ApiRepDirection))
      .optional()
      .default(ApiRepDirection.Incoming),
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(200).optional().default(5)
  });

const ApiRepCategoriesQuerySchema: Joi.ObjectSchema<ApiRepCategoriesQueryParams> =
  Joi.object<ApiRepCategoriesQueryParams>({
    direction: Joi.string()
      .valid(...Object.values(ApiRepDirection))
      .optional()
      .default(ApiRepDirection.Incoming),
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(100).optional().default(10),
    top_contributors_limit: Joi.number()
      .integer()
      .min(1)
      .max(10)
      .optional()
      .default(5)
  });

const ApiRepCategoryContributorsQuerySchema: Joi.ObjectSchema<ApiRepCategoryContributorsQueryParams> =
  Joi.object<ApiRepCategoryContributorsQueryParams>({
    identity: Joi.string().required(),
    category: Joi.string().max(100).regex(REP_CATEGORY_PATTERN).required(),
    direction: Joi.string()
      .valid(...Object.values(ApiRepDirection))
      .optional()
      .default(ApiRepDirection.Incoming),
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(200).optional().default(50)
  });

interface ApiRepOverviewQueryParams {
  readonly direction: 'incoming' | 'outgoing';
  readonly page: number;
  readonly page_size: number;
}

interface ApiRepCategoriesQueryParams extends ApiRepOverviewQueryParams {
  readonly top_contributors_limit: number;
}

interface ApiRepContributorsQueryParams {
  readonly direction: 'incoming' | 'outgoing';
  readonly page: number;
  readonly page_size: number;
}

interface ApiRepCategoryContributorsQueryParams extends ApiRepContributorsQueryParams {
  readonly identity: string;
  readonly category: string;
}
