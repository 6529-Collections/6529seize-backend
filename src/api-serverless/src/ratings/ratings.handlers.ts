import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiBulkRateRequest } from '@/api/generated/models/ApiBulkRateRequest';
import { ApiRateMatter } from '@/api/generated/models/ApiRateMatter';
import type {
  BulkRateRequest,
  BulkRateResponse,
  GetCreditLeftRequest,
  GetCreditLeftResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { WALLET_REGEX } from '@/constants';
import { REP_CATEGORY_PATTERN } from '@/entities/IAbusivenessDetectionResult';
import { RateMatter } from '@/entities/IRating';
import { BadRequestException } from '@/exceptions';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import { ratingsService } from '@/rates/ratings.service';
import { Timer } from '@/time';
import * as Joi from 'joi';

type CreditLeftQuery = {
  rater: string;
  rater_representative: string | null;
};

const CreditLeftRequestSchema = Joi.object<CreditLeftQuery>({
  rater: Joi.string().required().min(1),
  rater_representative: Joi.string().allow(null).optional().default(null)
});

const NO_CREDIT: GetCreditLeftResponse = {
  cic_credit: 0,
  rep_credit: 0,
  wave_rep_credit: 0
};

export async function handleGetCreditLeft(
  req: GetCreditLeftRequest
): Promise<GetCreditLeftResponse> {
  const timer = Timer.getFromRequest(req);
  const request = getValidatedByJoiOrThrow<CreditLeftQuery>(
    req.query as unknown as CreditLeftQuery,
    CreditLeftRequestSchema
  );
  const rater_id = await identityFetcher.getProfileIdByIdentityKey(
    { identityKey: request.rater },
    { timer }
  );
  if (!rater_id) {
    return { ...NO_CREDIT };
  }
  let rater_representative_id: string | null = null;
  if (request.rater_representative) {
    rater_representative_id = await identityFetcher.getProfileIdByIdentityKey(
      { identityKey: request.rater_representative },
      { timer }
    );
    if (!rater_representative_id) {
      return { ...NO_CREDIT };
    }
  }
  return ratingsService.getCreditLeft({
    rater_id,
    rater_representative_id
  });
}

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

export async function handleBulkRate(
  req: BulkRateRequest
): Promise<BulkRateResponse> {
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
  return ratingsService.bulkRateProfiles(authContext, apiRequest);
}
