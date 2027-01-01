import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import type {
  GetWaveByIdRequest,
  GetWaveByIdResponse
} from '@/api/generated/routes/operations';
import { waveApiService } from '@/api/waves/wave.api.service';
import { markShareableWaveResponse } from '@/api/waves/wave-response-cache';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { Timer } from '@/time';

/**
 * `GET /waves/:id`: the handler body as the hand-wired route had it. The
 * route's cache middleware stores the response only when this marks it
 * shareable, so it marks the response before returning it.
 */
export async function handleGetWaveById(
  req: GetWaveByIdRequest
): Promise<GetWaveByIdResponse> {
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
  if (req.res) {
    markShareableWaveResponse(req.res, profileId, wave);
  }
  return wave;
}
