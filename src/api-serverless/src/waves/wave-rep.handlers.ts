import {
  displayRepCategories,
  displayRepCategoryContributors,
  displayRepRating,
  displayRepOverview
} from '@/api/waves/wave-completed-rep';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { ApiChangeWaveRepRating } from '@/api/generated/models/ApiChangeWaveRepRating';
import type {
  GetWaveRepCategoriesRequest,
  GetWaveRepCategoriesResponse,
  GetWaveRepCategoryContributorsRequest,
  GetWaveRepCategoryContributorsResponse,
  GetWaveRepOverviewRequest,
  GetWaveRepOverviewResponse,
  GetWaveRepRatingRequest,
  GetWaveRepRatingResponse,
  GetWaveRepRatingsByRaterRequest,
  GetWaveRepRatingsByRaterResponse,
  RateWaveRepRequest,
  RateWaveRepResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { optionalQueryString } from '@/api/query-values';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  assertWaveAndParentVisibleOrThrow,
  getGroupsUserIsEligibleForReadContext
} from '@/api/waves/wave-access.helpers';
import { waveRepOverviewApiService } from '@/api/waves/wave-rep-overview.api.service';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { REP_CATEGORY_PATTERN } from '@/entities/IAbusivenessDetectionResult';
import { RateMatter } from '@/entities/IRating';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import { ratingsDb } from '@/rates/ratings.db';
import { ratingsService } from '@/rates/ratings.service';
import { RequestContext } from '@/request.context';
import { Timer } from '@/time';
import * as Joi from 'joi';

interface WaveRepOverviewQueryParams {
  readonly page: number;
  readonly page_size: number;
}

interface WaveRepCategoriesQueryParams extends WaveRepOverviewQueryParams {
  readonly top_contributors_limit: number;
}

interface WaveRepContributorsQueryParams {
  readonly page: number;
  readonly page_size: number;
}

interface WaveRepCategoryContributorsQueryParams extends WaveRepContributorsQueryParams {
  readonly id: string;
  readonly category: string;
}

interface WaveRepRatingsByRaterQuery {
  readonly page: number;
  readonly page_size: number;
  readonly order: 'ASC' | 'DESC';
  readonly order_by: string;
  readonly category?: string;
}

const WaveRepOverviewQuerySchema: Joi.ObjectSchema<WaveRepOverviewQueryParams> =
  Joi.object<WaveRepOverviewQueryParams>({
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(200).optional().default(5)
  });

const WaveRepCategoriesQuerySchema: Joi.ObjectSchema<WaveRepCategoriesQueryParams> =
  Joi.object<WaveRepCategoriesQueryParams>({
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(100).optional().default(10),
    top_contributors_limit: Joi.number()
      .integer()
      .min(1)
      .max(10)
      .optional()
      .default(5)
  });

const WaveRepCategoryContributorsQuerySchema: Joi.ObjectSchema<WaveRepCategoryContributorsQueryParams> =
  Joi.object<WaveRepCategoryContributorsQueryParams>({
    id: Joi.string().required(),
    category: Joi.string().max(100).regex(REP_CATEGORY_PATTERN).required(),
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(200).optional().default(50)
  });

const WaveRepRatingsByRaterQuerySchema: Joi.ObjectSchema<WaveRepRatingsByRaterQuery> =
  Joi.object<WaveRepRatingsByRaterQuery>({
    page: Joi.number().integer().min(1).optional().default(1),
    page_size: Joi.number().integer().min(1).max(200).optional().default(50),
    order: Joi.string().valid('ASC', 'DESC').optional().default('DESC'),
    order_by: Joi.string()
      .valid('rating', 'handle', 'last_modified', 'tdh', 'cic')
      .optional()
      .default('rating'),
    category: Joi.string().max(100).regex(REP_CATEGORY_PATTERN).optional()
  });

/** The wave, if the caller may read it and its parent; 404 otherwise. */
export async function assertWaveVisible(waveId: string, ctx: RequestContext) {
  const eligibleGroups = await getGroupsUserIsEligibleForReadContext(
    userGroupsService,
    ctx
  );
  const wave = await wavesApiDb.findWaveById(waveId, ctx.connection);
  if (!wave) {
    throw new NotFoundException(`Wave ${waveId} not found`);
  }
  await assertWaveAndParentVisibleOrThrow({
    wave,
    groupsUserIsEligibleFor: eligibleGroups,
    message: `Wave ${waveId} not found`,
    wavesApiDb,
    ctx
  });
  return wave;
}

export async function handleGetWaveRepRatingsByRater(
  req: GetWaveRepRatingsByRaterRequest
): Promise<GetWaveRepRatingsByRaterResponse> {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(
    req.query,
    WaveRepRatingsByRaterQuerySchema
  );
  const authenticationContext = await getAuthenticationContext(req, timer);
  await assertWaveVisible(req.params.id, { authenticationContext, timer });
  const result = await ratingsDb.getRatingsByRatersForMatter({
    given: false,
    profileId: req.params.id,
    matter: RateMatter.WAVE_REP,
    page: query.page,
    page_size: query.page_size,
    order: query.order,
    order_by: query.order_by,
    category: query.category ?? null
  });
  return ratingsService.withLevels(result);
}

export async function handleGetWaveRepOverview(
  req: GetWaveRepOverviewRequest
): Promise<GetWaveRepOverviewResponse> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(req.query, WaveRepOverviewQuerySchema);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx: RequestContext = { timer, authenticationContext };
  const overview = await waveRepOverviewApiService.getOverview(
    {
      waveId: req.params.id,
      page: query.page,
      page_size: query.page_size
    },
    ctx
  );
  return displayRepOverview(
    overview,
    req.params.id,
    authenticationContext.getActingAsId() ?? null,
    ctx,
    query.page_size
  );
}

export async function handleGetWaveRepCategories(
  req: GetWaveRepCategoriesRequest
): Promise<GetWaveRepCategoriesResponse> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(
    req.query,
    WaveRepCategoriesQuerySchema
  );
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx: RequestContext = { timer, authenticationContext };
  const fallback = await waveRepOverviewApiService.getCategories(
    {
      waveId: req.params.id,
      page: query.page,
      page_size: query.page_size,
      top_contributors_limit: query.top_contributors_limit
    },
    ctx
  );
  return displayRepCategories(fallback, req.params.id, ctx, query);
}

export async function handleGetWaveRepCategoryContributors(
  req: GetWaveRepCategoryContributorsRequest
): Promise<GetWaveRepCategoryContributorsResponse> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  const timer = Timer.getFromRequest(req);
  const params = getValidatedByJoiOrThrow(
    { ...req.query, ...req.params },
    WaveRepCategoryContributorsQuerySchema
  );
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx: RequestContext = { timer, authenticationContext };
  const fallback = await waveRepOverviewApiService.getCategoryContributors(
    {
      waveId: params.id,
      category: params.category,
      page: params.page,
      page_size: params.page_size
    },
    ctx
  );
  return displayRepCategoryContributors(fallback, ctx, params);
}

export async function handleGetWaveRepRating(
  req: GetWaveRepRatingRequest
): Promise<GetWaveRepRatingResponse> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  const timer = Timer.getFromRequest(req);
  const query = req.query as Record<string, unknown>;
  const authenticationContext = await getAuthenticationContext(req, timer);
  await assertWaveVisible(req.params.id, { authenticationContext, timer });
  const fromIdentity =
    optionalQueryString(query, 'from_identity')?.trim() || null;
  const raterProfileId = fromIdentity
    ? await identityFetcher.getProfileIdByIdentityKey(
        { identityKey: fromIdentity },
        { timer, authenticationContext }
      )
    : (authenticationContext.getActingAsId() ?? null);
  if (!raterProfileId) {
    return { rating: 0 };
  }
  const rating = await ratingsDb.getRatingForMatterTarget({
    rater_profile_id: raterProfileId,
    matter_target_id: req.params.id,
    matter: RateMatter.WAVE_REP,
    category: optionalQueryString(query, 'category') ?? null
  });
  return {
    rating: await displayRepRating(
      rating,
      req.params.id,
      raterProfileId,
      optionalQueryString(query, 'category') ?? null,
      { timer, authenticationContext }
    )
  };
}

const ChangeWaveRepRatingSchema: Joi.ObjectSchema<ApiChangeWaveRepRating> =
  Joi.object({
    amount: Joi.number().integer().required(),
    category: Joi.string().max(100).regex(REP_CATEGORY_PATTERN).messages({
      'string.pattern.base': `Invalid category. Category can't be longer than 100 characters. It can only alphanumeric characters, spaces, commas, punctuation, parentheses and single quotes.`
    })
  });

export async function handleRateWaveRep(
  req: RateWaveRepRequest
): Promise<RateWaveRepResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  if (authenticationContext.isAuthenticatedAsProxy()) {
    throw new ForbiddenException(`Proxy is not allowed to give Wave REP`);
  }
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  const { amount, category } = getValidatedByJoiOrThrow(
    req.body,
    ChangeWaveRepRatingSchema
  );
  const ctx: RequestContext = { timer, authenticationContext };
  const wave = await assertWaveVisible(req.params.id, ctx);
  if (wave.created_by === authenticatedProfileId) {
    throw new BadRequestException(`Wave creator can not rate their own wave`);
  }
  timer.start(`abusivenessDetection`);
  const proposedCategory = category?.trim() ?? '';
  if (proposedCategory !== '') {
    const abusivenessDetectionResult =
      await abusivenessCheckService.checkRepPhrase(proposedCategory, ctx);
    if (abusivenessDetectionResult.status === 'DISALLOWED') {
      throw new BadRequestException(
        abusivenessDetectionResult.explanation ??
          'Given category is not allowed'
      );
    }
  }
  timer.stop(`abusivenessDetection`);
  await ratingsService.updateRating(
    {
      authenticationContext,
      rater_profile_id: authenticatedProfileId,
      matter: RateMatter.WAVE_REP,
      matter_category: proposedCategory,
      matter_target_id: req.params.id,
      rating: amount
    },
    ctx
  );
  await waveScoreService.requestWaveScoreRefreshBestEffort(
    [req.params.id],
    WaveScoreDirtyRefreshReason.WAVE_REP_CHANGED,
    ctx
  );
  await giveReadReplicaTimeToCatchUp();
  return {};
}
