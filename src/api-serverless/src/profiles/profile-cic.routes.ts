import { asyncRouter } from '../async.router';
import { getWalletOrThrow, needsAuthenticatedUser } from '../auth/auth';
import { Request, Response } from 'express';
import { ApiResponse } from '../api-response';
import { getValidatedByJoiOrThrow } from '../validation';
import { ForbiddenException, NotFoundException } from '../../../exceptions';
import * as Joi from 'joi';
import { CicStatementGroup } from '../../../entities/ICICStatement';
import { ratingsService } from '../../../rates/ratings.service';
import { RateMatter } from '../../../entities/IRating';
import { cicService } from '../../../cic/cic.service';
import { getRaterInfoFromRequest, RateProfileRequest } from './rating.helper';
import { giveReadReplicaTimeToCatchUp } from '../api-helpers';
import { ApiChangeProfileCicRating } from '../generated/models/ApiChangeProfileCicRating';
import { ApiCreateProfileCicStatement } from '@/api/generated/models/ApiCreateProfileCicStatement';
import { identityFetcher } from '../identities/identity.fetcher';
import { Timer } from '../../../time';
import { ApiIdentity } from '../generated/models/ApiIdentity';
import { ProfileClassification } from '../../../entities/IProfile';
import { enums } from '../../../enums';
import { ApiCreateOrUpdateProfileCicStatementSchema } from '@/api/profiles/profile-cic.schemas';
import { toApiCicStatement } from '@/api/profiles/profiles.handlers';

const router = asyncRouter({ mergeParams: true });
router.use((req, res, next) => {
  if (req.method === 'GET') res.setHeader('X-6529-Display', 'finalized');
  next();
});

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

export default router;
