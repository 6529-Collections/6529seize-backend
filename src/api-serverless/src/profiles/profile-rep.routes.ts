import { profileRatingDisplay } from './profile-rating-display';
import { isHelpBotCreditCategory } from '@/identity-chain-mirror/help-bot-credit-category';
import { asyncRouter } from '../async.router';
import { optionalQueryString } from '@/api/query-values';
import {
  getAuthenticationContext,
  maybeAuthenticatedUser,
  needsAuthenticatedUser
} from '../auth/auth';
import { Request, Response } from 'express';
import { ApiResponse } from '../api-response';
import { getValidatedByJoiOrThrow } from '../validation';
import { BadRequestException } from '../../../exceptions';
import * as Joi from 'joi';
import {
  GetProfileRatingsRequest,
  ratingsService
} from '../../../rates/ratings.service';
import { RateMatter } from '../../../entities/IRating';
import { REP_CATEGORY_PATTERN } from '../../../entities/IAbusivenessDetectionResult';
import { abusivenessCheckService } from '../../../profiles/abusiveness-check.service';
import {
  getRaterAuthenticationContext,
  getRatingTargetProfileId,
  RateProfileRequest
} from './rating.helper';
import { giveReadReplicaTimeToCatchUp } from '../api-helpers';
import { ApiChangeProfileRepRating } from '../generated/models/ApiChangeProfileRepRating';
import { ApiRepRating } from '../generated/models/ApiRepRating';
import { ApiRatingWithProfileInfoAndLevelPage } from '../generated/models/ApiRatingWithProfileInfoAndLevelPage';
import { identityFetcher } from '../identities/identity.fetcher';
import { Timer } from '../../../time';
import { ApiRepCategoriesPage } from '@/api/generated/models/ApiRepCategoriesPage';
import { ApiRepContributorsPage } from '@/api/generated/models/ApiRepContributorsPage';
import { ApiRepOverview } from '@/api/generated/models/ApiRepOverview';
import { profileRepOverviewApiService } from '@/api/profiles/profile-rep-overview.api.service';
import { ApiRepDirection } from '@/api/generated/models/ApiRepDirection';
import type { ApiProfileReceivedRepRatesState } from '@/api/generated/models/ApiProfileReceivedRepRatesState';

const router = asyncRouter({ mergeParams: true });
router.use((req, res, next) => {
  if (req.method === 'GET') res.setHeader('X-6529-Display', 'finalized');
  next();
});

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

router.get(
  `/ratings/by-rater`,
  async function (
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
);

router.get(
  `/overview`,
  maybeAuthenticatedUser(),
  async function (
    req: Request<
      { identity: string },
      any,
      any,
      ApiRepOverviewQueryParams,
      any
    >,
    res: Response<ApiResponse<ApiRepOverview>>
  ) {
    const timer = Timer.getFromRequest(req);
    const query = getValidatedByJoiOrThrow(
      req.query,
      ApiRepOverviewQuerySchema
    );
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
);

router.get(
  `/categories`,
  maybeAuthenticatedUser(),
  async function (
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
);

router.get(
  `/categories/:category/contributors`,
  maybeAuthenticatedUser(),
  async function (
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
);

router.get(
  `/ratings/received`,
  async function (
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
);

router.post(
  `/rating`,
  needsAuthenticatedUser(),
  async function (
    req: RateProfileRequest<ApiChangeProfileRepRating>,
    res: Response<ApiResponse<any>>
  ) {
    const timer = Timer.getFromRequest(req);
    const { amount, category } = getValidatedByJoiOrThrow(
      req.body,
      ChangeProfileRepRatingSchema
    );
    const authContext = await getRaterAuthenticationContext(req);
    timer.start(`abusivenessDetection`);
    const proposedCategory = category?.trim() ?? '';
    if (proposedCategory !== '') {
      const abusivenessDetectionResult =
        await abusivenessCheckService.checkRepPhrase(category, {
          authenticationContext: authContext,
          timer
        });
      if (abusivenessDetectionResult.status === 'DISALLOWED') {
        throw new BadRequestException(
          abusivenessDetectionResult.explanation ??
            'Given category is not allowed'
        );
      }
    }
    timer.stop(`abusivenessDetection`);
    const targetProfileId = await getRatingTargetProfileId(
      req.params.identity,
      authContext,
      timer
    );
    await ratingsService.updateRating(
      {
        authenticationContext: authContext,
        rater_profile_id: authContext.getActingAsId()!,
        matter: RateMatter.REP,
        matter_category: proposedCategory,
        matter_target_id: targetProfileId,
        rating: amount
      },
      { authenticationContext: authContext, timer }
    );
    timer.start(`artificial500msLag`);
    await giveReadReplicaTimeToCatchUp();
    timer.stop(`artificial500msLag`);
    res.send({});
  }
);

router.get(
  `/rating`,
  async function (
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
    const [resolvedTargetProfileId, resolvedRaterProfileId] = await Promise.all(
      [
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
      ]
    );
    if (
      (from_identity && !resolvedRaterProfileId) ||
      !resolvedTargetProfileId
    ) {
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
);

const ChangeProfileRepRatingSchema: Joi.ObjectSchema<ApiChangeProfileRepRating> =
  Joi.object({
    amount: Joi.number().integer().required(),
    category: Joi.string().max(100).regex(REP_CATEGORY_PATTERN).messages({
      'string.pattern.base': `Invalid category. Category can't be longer than 100 characters. It can only alphanumeric characters, spaces, commas, punctuation, parentheses and single quotes.`
    })
  });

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

export default router;
