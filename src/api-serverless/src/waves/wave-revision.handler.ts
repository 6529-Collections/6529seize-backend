import { getAuthenticationContext } from '@/api/auth/auth';
import type {
  GetCompletedWaveV2Request,
  GetCompletedWaveV2Response
} from '@/api/generated/routes/operations';
import { completedWave } from './wave-revision';
import {
  NotFoundException,
  TemporarilyUnavailableException
} from '@/exceptions';
import { Timer } from '@/time';

export async function handleGetCompletedWaveV2(
  req: GetCompletedWaveV2Request
): Promise<GetCompletedWaveV2Response> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  try {
    return await completedWave(req.params.id, { timer, authenticationContext });
  } catch (error) {
    if (error instanceof NotFoundException)
      throw new NotFoundException('Wave unavailable');
    throw new TemporarilyUnavailableException('Wave revision unavailable', {
      code: 'WAVE_REVISION_UNAVAILABLE',
      retryAfterSeconds: 5
    });
  }
}
