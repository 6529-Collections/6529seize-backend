import { getAuthenticationContext } from '@/api/auth/auth';
import { curationsApiService } from '@/api/curations/curations.api.service';
import type {
  ListWaveCurationsRequest,
  ListWaveCurationsResponse
} from '@/api/generated/routes/operations';
import { Timer } from '@/time';

export async function handleListWaveCurations(
  req: ListWaveCurationsRequest
): Promise<ListWaveCurationsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return curationsApiService.findWaveCurations(req.params.id, {
    authenticationContext,
    timer
  });
}
