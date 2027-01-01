import { getAuthenticationContext } from '@/api/auth/auth';
import { curationsApiService } from '@/api/curations/curations.api.service';
import type {
  GetDropCurationsRequest,
  GetDropCurationsResponse
} from '@/api/generated/routes/operations';
import { Timer } from '@/time';

export async function handleGetDropCurations(
  req: GetDropCurationsRequest
): Promise<GetDropCurationsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return curationsApiService.findDropCurations(req.params.dropId, {
    timer,
    authenticationContext
  });
}
