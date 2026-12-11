import { asyncRouter } from '../async.router';
import { Request, Response } from 'express';
import { ApiResponse } from '../api-response';
import { getValidatedByJoiOrThrow } from '../validation';
import * as Joi from 'joi';
import { ratingsService } from '../../../rates/ratings.service';
import { RateMatter } from '../../../entities/IRating';
import { ApiRateMatter } from '../generated/models/ApiRateMatter';
import { getAuthenticationContext, needsAuthenticatedUser } from '../auth/auth';
import { REP_CATEGORY_PATTERN } from '../../../entities/IAbusivenessDetectionResult';
import { WALLET_REGEX } from '@/constants';
import { abusivenessCheckService } from '../../../profiles/abusiveness-check.service';
import { BadRequestException } from '../../../exceptions';
import { ApiBulkRateResponse } from '../generated/models/ApiBulkRateResponse';
import { ApiBulkRateRequest } from '../generated/models/ApiBulkRateRequest';

const router = asyncRouter();

router.post(
  `/`,
  needsAuthenticatedUser(),
  async function (
    req: Request<any, any, ApiBulkRateRequest, any, any>,
    res: Response<ApiResponse<ApiBulkRateResponse>>
  ) {
    let apiRequest = getValidatedByJoiOrThrow(req.body, BulkRateRequestSchema);
    const authContext = await getAuthenticationContext(req);
    if (apiRequest.matter === ApiRateMatter.Rep) {
      const proposedCategory = apiRequest.category?.trim() ?? '';
      if (proposedCategory !== '') {
        const abusivenessDetectionResult =
          await abusivenessCheckService.checkRepPhrase(proposedCategory, {
            authenticationContext: authContext
          });
        if (abusivenessDetectionResult.status === 'DISALLOWED') {
          throw new BadRequestException(
            abusivenessDetectionResult.explanation ??
              'Given category is not allowed'
          );
        }
        apiRequest = { ...apiRequest, category: proposedCategory };
      } else {
        throw new BadRequestException('Category is required');
      }
    }
    const response = await ratingsService.bulkRateProfiles(
      authContext,
      apiRequest
    );
    res.send(response);
  }
);

const BulkRateRequestSchema: Joi.ObjectSchema<ApiBulkRateRequest> =
  Joi.object<ApiBulkRateRequest>({
    amount_to_add: Joi.number().integer().not(0).required(),
    // Wave REP is wave-scoped and uses /waves/:id/rep/rating, not profile bulk rating.
    matter: Joi.string().valid(ApiRateMatter.Rep, ApiRateMatter.Cic).required(),
    category: Joi.when('matter', {
      is: RateMatter.REP,
      then: Joi.string()
        .required()
        .min(1)
        .max(100)
        .regex(REP_CATEGORY_PATTERN)
        .messages({
          'string.pattern.base': `Invalid category. Category can't be longer than 100 characters. It can only alphanumeric characters, spaces, commas, punctuation, parentheses and single quotes.`
        }),
      otherwise: Joi.allow(null).optional().default(null)
    }),
    target_wallet_addresses: Joi.array()
      .items(Joi.string().regex(WALLET_REGEX).required())
      .min(1)
      .max(100)
      .required()
  });

export default router;
