import type {
  GetCreditLeftRequest,
  GetCreditLeftResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { getValidatedByJoiOrThrow } from '@/api/validation';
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
