import { Request, Response } from 'express';
import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiResponse } from '@/api/api-response';
import type { ApiCicContributorsPage } from '@/api/generated/models/ApiCicContributorsPage';
import type { ApiCicOverview } from '@/api/generated/models/ApiCicOverview';
import type { ApiProfileRaterCicState } from '@/api/generated/models/ApiProfileRaterCicState';
import type { ApiRatingWithProfileInfoAndLevelPage } from '@/api/generated/models/ApiRatingWithProfileInfoAndLevelPage';
import { ApiRepDirection } from '@/api/generated/models/ApiRepDirection';
import type {
  GetProfileCicContributorsRequest,
  GetProfileCicContributorsResponse,
  GetProfileCicOverviewRequest,
  GetProfileCicOverviewResponse,
  GetProfileCicRatingByRaterRequest,
  GetProfileCicRatingByRaterResponse,
  GetProfileCicRatingsByRaterRequest,
  GetProfileCicRatingsByRaterResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { profileCicOverviewApiService } from '@/api/profiles/profile-cic-overview.api.service';
import { profileRatingDisplay } from '@/api/profiles/profile-rating-display';
import { GetRaterAggregatedRatingRequest } from '@/api/profiles/rating.helper';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { RateMatter } from '@/entities/IRating';
import {
  GetProfileRatingsRequest,
  ratingsService
} from '@/rates/ratings.service';
import { Timer } from '@/time';

// The four CIC reads, served by generated routes in raw mode: each body sets
// `X-6529-Display: completed` through the services' `onCompleted` callback,
// so it needs `res`. Each exported handler passes the generated request and
// response to the hand-wired route's body, which is moved here unchanged
// with its original types. The generated route sets
// `X-6529-Display: finalized` first (`headers.beforeAuth`).

export async function handleGetProfileCicRatingByRater(
  req: GetProfileCicRatingByRaterRequest,
  res: Response<GetProfileCicRatingByRaterResponse>
): Promise<void> {
  await getCicRatingByRater(
    req as unknown as GetRaterAggregatedRatingRequest,
    res as unknown as Response<ApiResponse<ApiProfileRaterCicState>>
  );
}

export async function handleGetProfileCicRatingsByRater(
  req: GetProfileCicRatingsByRaterRequest,
  res: Response<GetProfileCicRatingsByRaterResponse>
): Promise<void> {
  await getCicRatingsByRater(
    req as unknown as GetProfileRatingsRequest,
    res as unknown as Response<
      ApiResponse<ApiRatingWithProfileInfoAndLevelPage>
    >
  );
}

export async function handleGetProfileCicOverview(
  req: GetProfileCicOverviewRequest,
  res: Response<GetProfileCicOverviewResponse>
): Promise<void> {
  await getCicOverview(
    req as unknown as Request<
      { identity: string },
      any,
      any,
      ApiCicOverviewQueryParams,
      any
    >,
    res as unknown as Response<ApiResponse<ApiCicOverview>>
  );
}

export async function handleGetProfileCicContributors(
  req: GetProfileCicContributorsRequest,
  res: Response<GetProfileCicContributorsResponse>
): Promise<void> {
  await getCicContributors(
    req as unknown as Request<
      { identity: string },
      any,
      any,
      ApiCicContributorsQueryParams,
      any
    >,
    res as unknown as Response<ApiResponse<ApiCicContributorsPage>>
  );
}

async function getCicRatingByRater(
  req: GetRaterAggregatedRatingRequest,
  res: Response<ApiResponse<ApiProfileRaterCicState>>
) {
  const timer = Timer.getFromRequest(req);
  const targetIdentityKey = req.params.identity.toLowerCase();
  const raterIdentityKey = req.params.raterIdentity.toLowerCase();
  const targetProfileId = await identityFetcher.getProfileIdByIdentityKey(
    { identityKey: targetIdentityKey },
    { timer }
  );
  const raterProfileId = await identityFetcher.getProfileIdByIdentityKey(
    { identityKey: raterIdentityKey },
    { timer }
  );
  const display =
    targetProfileId && raterProfileId
      ? await profileRatingDisplay(targetProfileId, 'incoming', 'CIC', () =>
          res.setHeader('X-6529-Display', 'completed')
        )
      : null;
  const { rating: cicRatingByRater } = display
    ? { rating: display.total(raterProfileId, null) }
    : targetProfileId && raterProfileId
      ? await ratingsService.getAggregatedRatingOnMatter({
          rater_profile_id: raterProfileId,
          matter: RateMatter.CIC,
          matter_category: RateMatter.CIC,
          matter_target_id: targetProfileId
        })
      : { rating: 0 };
  const cicRatingsLeftToGiveByRater = raterProfileId
    ? await ratingsService.getRatesLeftOnMatterForProfile({
        profile_id: raterProfileId,
        matter: RateMatter.CIC
      })
    : 0;
  res.send({
    cic_rating_by_rater: cicRatingByRater,
    cic_ratings_left_to_give_by_rater: cicRatingsLeftToGiveByRater
  });
}

async function getCicRatingsByRater(
  req: GetProfileRatingsRequest,
  res: Response<ApiResponse<ApiRatingWithProfileInfoAndLevelPage>>
) {
  const result = await ratingsService.getRatingsByRatersForMatter({
    queryParams: req.query,
    onCompleted: () => res.setHeader('X-6529-Display', 'completed'),
    identity: req.params.identity,
    matter: RateMatter.CIC
  });
  res.send(result);
}

async function getCicOverview(
  req: Request<{ identity: string }, any, any, ApiCicOverviewQueryParams, any>,
  res: Response<ApiResponse<ApiCicOverview>>
) {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(req.query, ApiCicOverviewQuerySchema);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = {
    timer,
    authenticationContext,
    onCompleted: () => res.setHeader('X-6529-Display', 'completed')
  };
  const response = await profileCicOverviewApiService.getOverview(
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

async function getCicContributors(
  req: Request<
    { identity: string },
    any,
    any,
    ApiCicContributorsQueryParams,
    any
  >,
  res: Response<ApiResponse<ApiCicContributorsPage>>
) {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(
    req.query,
    ApiCicContributorsQuerySchema
  );
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = {
    timer,
    authenticationContext,
    onCompleted: () => res.setHeader('X-6529-Display', 'completed')
  };
  const response = await profileCicOverviewApiService.getContributors(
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

const ApiCicOverviewQuerySchema: Joi.ObjectSchema<ApiCicOverviewQueryParams> =
  Joi.object<ApiCicOverviewQueryParams>({
    direction: Joi.string()
      .valid(...Object.values(ApiRepDirection))
      .optional()
      .default(ApiRepDirection.Incoming),
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(200).optional().default(5)
  });

const ApiCicContributorsQuerySchema: Joi.ObjectSchema<ApiCicContributorsQueryParams> =
  Joi.object<ApiCicContributorsQueryParams>({
    direction: Joi.string()
      .valid(...Object.values(ApiRepDirection))
      .optional()
      .default(ApiRepDirection.Incoming),
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(200).optional().default(50)
  });

interface ApiCicOverviewQueryParams {
  readonly direction: 'incoming' | 'outgoing';
  readonly page: number;
  readonly page_size: number;
}

interface ApiCicContributorsQueryParams {
  readonly direction: 'incoming' | 'outgoing';
  readonly page: number;
  readonly page_size: number;
}
