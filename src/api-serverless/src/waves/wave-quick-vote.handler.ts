import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiUndiscoveredDrop } from '@/api/generated/models/ApiUndiscoveredDrop';
import { ApiUndiscoveredDrops } from '@/api/generated/models/ApiUndiscoveredDrops';
import {
  GetWaveUndiscoveredDropRequest,
  GetWaveUndiscoveredDropsRequest
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { getQuickVoteIdentity } from '@/api/waves/wave-quick-vote-auth';
import { waveQuickVoteApiService } from '@/api/waves/wave-quick-vote.api.service';
import { Timer } from '@/time';

export async function handleGetWaveUndiscoveredDrops(
  req: GetWaveUndiscoveredDropsRequest
): Promise<ApiUndiscoveredDrops> {
  const { limit, skip } = getValidatedByJoiOrThrow(
    req.query,
    Joi.object<{ limit: number; skip: number }>({
      limit: Joi.number().integer().min(1).max(4).default(4),
      skip: Joi.number().integer().min(0).max(3).default(0)
    }).unknown(false)
  );
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return await waveQuickVoteApiService.findUndiscoveredDrops(
    {
      waveId: req.params.id,
      identityId: getQuickVoteIdentity(authenticationContext),
      limit,
      skip
    },
    { authenticationContext, timer }
  );
}

type GetUndiscoveredDropQuery = {
  readonly skip?: number;
};

const GetUndiscoveredDropQuerySchema = Joi.object<GetUndiscoveredDropQuery>({
  // Joi returns a coerced numeric offset for the shared native LIMIT/OFFSET path.
  skip: Joi.number().integer().min(0).optional()
});

export async function handleGetWaveUndiscoveredDrop(
  req: GetWaveUndiscoveredDropRequest
): Promise<ApiUndiscoveredDrop> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const query = getValidatedByJoiOrThrow(
    req.query as GetUndiscoveredDropQuery,
    GetUndiscoveredDropQuerySchema
  );
  const identityId = getQuickVoteIdentity(authenticationContext);
  return await waveQuickVoteApiService.findUndiscoveredDrop(
    {
      waveId: req.params.id,
      identityId,
      skip: query.skip
    },
    { authenticationContext, timer }
  );
}
