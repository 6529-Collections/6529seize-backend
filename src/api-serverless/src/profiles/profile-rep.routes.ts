import { asyncRouter } from '../async.router';
import { needsAuthenticatedUser } from '../auth/auth';
import { Response } from 'express';
import { ApiResponse } from '../api-response';
import { getValidatedByJoiOrThrow } from '../validation';
import { BadRequestException } from '../../../exceptions';
import * as Joi from 'joi';
import { ratingsService } from '../../../rates/ratings.service';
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
import { Timer } from '../../../time';

const router = asyncRouter({ mergeParams: true });
router.use((req, res, next) => {
  if (req.method === 'GET') res.setHeader('X-6529-Display', 'finalized');
  next();
});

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

const ChangeProfileRepRatingSchema: Joi.ObjectSchema<ApiChangeProfileRepRating> =
  Joi.object({
    amount: Joi.number().integer().required(),
    category: Joi.string().max(100).regex(REP_CATEGORY_PATTERN).messages({
      'string.pattern.base': `Invalid category. Category can't be longer than 100 characters. It can only alphanumeric characters, spaces, commas, punctuation, parentheses and single quotes.`
    })
  });

export default router;
