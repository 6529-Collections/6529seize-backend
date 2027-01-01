import { collectedStatsService } from '@/api/collected-stats/api.collected-stats.service';
import type {
  GetCollectedStatsRequest,
  GetCollectedStatsResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { Timer } from '@/time';
import * as Joi from 'joi';

const IdentityParamsSchema = Joi.object({
  identityKey: Joi.string().required()
});

export async function handleGetCollectedStats(
  req: GetCollectedStatsRequest
): Promise<GetCollectedStatsResponse> {
  const { identityKey } = getValidatedByJoiOrThrow(
    req.params,
    IdentityParamsSchema
  );
  const timer = Timer.getFromRequest(req);
  return collectedStatsService.getStats(identityKey, { timer });
}
