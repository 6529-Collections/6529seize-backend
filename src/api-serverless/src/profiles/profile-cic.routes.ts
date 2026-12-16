import { profileRatingDisplay } from './profile-rating-display';
import { asyncRouter } from '../async.router';
import {
  getAuthenticationContext,
  getWalletOrThrow,
  maybeAuthenticatedUser,
  needsAuthenticatedUser
} from '../auth/auth';
import { Request, Response } from 'express';
import { ApiResponse } from '../api-response';
import { getValidatedByJoiOrThrow } from '../validation';
import { ForbiddenException, NotFoundException } from '../../../exceptions';
import * as Joi from 'joi';
import {
  CicStatement,
  CicStatementGroup
} from '../../../entities/ICICStatement';
import {
  GetProfileRatingsRequest,
  ratingsService
} from '../../../rates/ratings.service';
import { RateMatter } from '../../../entities/IRating';
import { cicService } from '../../../cic/cic.service';
import {
  GetRaterAggregatedRatingRequest,
  getRaterInfoFromRequest,
  RateProfileRequest
} from './rating.helper';
import { giveReadReplicaTimeToCatchUp } from '../api-helpers';
import { ApiChangeProfileCicRating } from '../generated/models/ApiChangeProfileCicRating';
import { ApiCicContributorsPage } from '../generated/models/ApiCicContributorsPage';
import { ApiCicOverview } from '../generated/models/ApiCicOverview';
import { ApiRepDirection } from '../generated/models/ApiRepDirection';
import { ApiCicStatement } from '@/api/generated/models/ApiCicStatement';
import { ApiCicStatementGroup } from '@/api/generated/models/ApiCicStatementGroup';
import { ApiCreateProfileCicStatement } from '@/api/generated/models/ApiCreateProfileCicStatement';
import type { ApiProfileRaterCicState } from '@/api/generated/models/ApiProfileRaterCicState';
import { ApiRatingWithProfileInfoAndLevelPage } from '../generated/models/ApiRatingWithProfileInfoAndLevelPage';
import { identityFetcher } from '../identities/identity.fetcher';
import { Timer } from '../../../time';
import { ApiIdentity } from '../generated/models/ApiIdentity';
import { ProfileClassification } from '../../../entities/IProfile';
import { enums } from '../../../enums';
import { profileCicOverviewApiService } from './profile-cic-overview.api.service';
import { moderationPresentationService } from '@/content-moderation/moderation-presentation.service';
import { ApiCreateOrUpdateProfileCicStatementSchema } from '@/api/profiles/profile-cic.schemas';

const router = asyncRouter({ mergeParams: true });
router.use((req, res, next) => {
  if (req.method === 'GET') res.setHeader('X-6529-Display', 'finalized');
  next();
});

function toApiCicStatement(statement: CicStatement): ApiCicStatement {
  return {
    ...statement,
    statement_group: enums.resolveOrThrow(
      ApiCicStatementGroup,
      statement.statement_group
    )
  };
}

function isAuthenticatedWalletProfileOwner(
  req: Request,
  identity: ApiIdentity | null
) {
  const authenticatedWallet = getWalletOrThrow(req);
  return (
    identity?.wallets?.find(
      (it) => it.wallet.toLowerCase() === authenticatedWallet
    ) ?? false
  );
}

router.get(
  `/rating/:raterIdentity`,
  async function (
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
);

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
      matter: RateMatter.CIC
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
      ApiCicOverviewQueryParams,
      any
    >,
    res: Response<ApiResponse<ApiCicOverview>>
  ) {
    const timer = Timer.getFromRequest(req);
    const query = getValidatedByJoiOrThrow(
      req.query,
      ApiCicOverviewQuerySchema
    );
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
);

router.get(
  `/contributors`,
  maybeAuthenticatedUser(),
  async function (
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
);

router.post(
  `/rating`,
  needsAuthenticatedUser(),
  async function (
    req: RateProfileRequest<ApiChangeProfileCicRating>,
    res: Response<ApiResponse<any>>
  ) {
    const { amount } = getValidatedByJoiOrThrow(
      req.body,
      ChangeProfileCicRatingSchema
    );
    const { authContext, targetProfileId } = await getRaterInfoFromRequest(req);
    await ratingsService.updateRating(
      {
        authenticationContext: authContext,
        rater_profile_id: authContext.getActingAsId()!,
        matter: RateMatter.CIC,
        matter_category: 'CIC',
        matter_target_id: targetProfileId,
        rating: amount
      },
      { authenticationContext: authContext, timer: Timer.getFromRequest(req) }
    );
    await giveReadReplicaTimeToCatchUp();
    res.status(201).send({});
  }
);

router.get(
  `/statements`,
  async function (
    req: Request<
      {
        identity: string;
      },
      any,
      any,
      any,
      any
    >,
    res: Response<ApiResponse<ApiCicStatement[]>>
  ) {
    const identity = req.params.identity.toLowerCase();
    const resolvedProfileId = await identityFetcher.getProfileIdByIdentityKey(
      { identityKey: identity },
      { timer: Timer.getFromRequest(req) }
    );
    if (resolvedProfileId) {
      const statements =
        await cicService.getCicStatementsByProfileId(resolvedProfileId);
      const visibleStatements =
        await moderationPresentationService.cicStatements(statements, {
          timer: Timer.getFromRequest(req)
        });
      res.status(200).send(visibleStatements.map(toApiCicStatement));
    } else {
      res.status(200).send([]);
    }
  }
);

router.get(
  `/statements/:statementId`,
  async function (
    req: Request<
      {
        identity: string;
        statementId: string;
      },
      any,
      any,
      any,
      any
    >,
    res: Response<ApiResponse<ApiCicStatement>>
  ) {
    const identity = req.params.identity.toLowerCase();
    const statementId = req.params.statementId;
    const resolvedProfileId =
      await identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey: identity },
        { timer: Timer.getFromRequest(req) }
      );
    const statement = await cicService.getCicStatementByIdAndProfileIdOrThrow({
      id: statementId,
      profile_id: resolvedProfileId
    });
    const [visibleStatement] =
      await moderationPresentationService.cicStatements([statement], {
        timer: Timer.getFromRequest(req)
      });
    res.status(200).send(toApiCicStatement(visibleStatement));
  }
);

router.delete(
  `/statements/:statementId`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      {
        identity: string;
        statementId: string;
      },
      any,
      any,
      any,
      any
    >,
    res: Response
  ) {
    const identity = req.params.identity.toLowerCase();
    const resolvedIdentity =
      await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: identity },
        { timer: Timer.getFromRequest(req) }
      );
    if (!isAuthenticatedWalletProfileOwner(req, resolvedIdentity)) {
      throw new ForbiddenException(
        `User can only add statements to their own profile`
      );
    }
    const statementId = req.params.statementId;
    const profileId = resolvedIdentity?.id;
    if (!profileId) {
      throw new NotFoundException(`No profile found for ${identity}`);
    }
    await cicService.deleteCicStatement({
      id: statementId,
      profile_id: profileId
    });
    await giveReadReplicaTimeToCatchUp();
    res.status(201).send();
  }
);

router.post(
  `/statements`,
  needsAuthenticatedUser(),
  async function (
    req: Request<
      {
        identity: string;
      },
      any,
      ApiCreateProfileCicStatement,
      any,
      any
    >,
    res: Response
  ) {
    const identity = req.params.identity.toLowerCase();
    const resolvedIdentity =
      await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: identity },
        { timer: Timer.getFromRequest(req) }
      );
    if (!isAuthenticatedWalletProfileOwner(req, resolvedIdentity)) {
      throw new ForbiddenException(
        `User can only add statements to its own profile`
      );
    }
    const requestPayload = getValidatedByJoiOrThrow(
      req.body,
      ApiCreateOrUpdateProfileCicStatementSchema
    );
    const profileId = resolvedIdentity?.id;
    if (!profileId) {
      throw new NotFoundException(`No profile found for ${identity}`);
    }
    const updatedStatement = await cicService.addCicStatement({
      moderationRequestId: req.get('Idempotency-Key'),
      profile: {
        profile_id: profileId,
        classification:
          enums.resolve(
            ProfileClassification,
            resolvedIdentity.classification
          ) ?? null,
        handle: resolvedIdentity.handle!
      },
      statement: {
        profile_id: profileId,
        ...requestPayload,
        statement_group: enums.resolveOrThrow(
          CicStatementGroup,
          requestPayload.statement_group
        )
      }
    });
    await giveReadReplicaTimeToCatchUp();
    res.status(201).send(toApiCicStatement(updatedStatement));
  }
);

const ChangeProfileCicRatingSchema: Joi.ObjectSchema<ApiChangeProfileCicRating> =
  Joi.object({
    amount: Joi.number().integer().required()
  });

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

export default router;
