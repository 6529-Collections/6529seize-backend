export {
  WaveSchema,
  UpdateWaveSchema,
  CreateWaveDecisionsStrategySchema
} from '@/api/waves/wave-write.schemas';
import { Request, Response } from 'express';
import { ProfileProxyActionType } from '../../../entities/IProfileProxyAction';
import { Timer } from '../../../time';
import { ApiResponse } from '../api-response';
import { asyncRouter } from '../async.router';
import { getAuthenticationContext, maybeAuthenticatedUser } from '../auth/auth';
import { userGroupsService } from '../community-members/user-groups.service';
import {
  anonymousWaveResponseCache,
  markShareableWaveResponse
} from './wave-response-cache';
import { ApiWave } from '../generated/models/ApiWave';
import { waveApiService } from './wave.api.service';

const router = asyncRouter();

router.get(
  '/:id',
  maybeAuthenticatedUser(),
  anonymousWaveResponseCache(),
  async (
    req: Request<{ id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiWave>>
  ) => {
    const { id } = req.params;
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const profileId = authenticationContext.getActingAsId();
    const group_ids_user_is_eligible_for =
      !profileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.READ_WAVE
        ])
        ? []
        : await userGroupsService.getGroupsUserIsEligibleFor(profileId, timer);
    const wave = await waveApiService.findWaveByIdOrThrow(
      id,
      group_ids_user_is_eligible_for,
      { authenticationContext, timer }
    );
    markShareableWaveResponse(res, profileId, wave);
    res.send(wave);
  }
);

export default router;
