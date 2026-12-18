import { getAuthenticationContext } from '@/api/auth/auth';
import type {
  GetWavePendingEntriesV2Request,
  GetWavePendingEntriesV2Response
} from '@/api/generated/routes/operations';
import { assertWaveVisible } from '@/api/waves/wave-rep.handlers';
import { pendingEntries } from '@/api/waves/wave-pending-entries';
import {
  NotFoundException,
  TemporarilyUnavailableException
} from '@/exceptions';
import { Timer } from '@/time';
export async function handleGetWavePendingEntriesV2(
  req: GetWavePendingEntriesV2Request
): Promise<GetWavePendingEntriesV2Response> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  const timer = Timer.getFromRequest(req);
  const ctx = {
    timer,
    authenticationContext: await getAuthenticationContext(req, timer)
  };
  const wave = await assertWaveVisible(req.params.id, ctx);
  if (wave.is_direct_message) throw new NotFoundException('Wave unavailable');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pendingEntries(
        wave.id,
        ctx,
        wave.is_direct_message === false &&
          wave.visibility_group_id === null &&
          wave.parent_wave_id === null
      ),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Wave submissions timeout')),
          5000
        );
      })
    ]);
  } catch {
    throw new TemporarilyUnavailableException(
      'Network submissions unavailable',
      { code: 'WAVE_SUBMISSIONS_UNAVAILABLE', retryAfterSeconds: 5 }
    );
  } finally {
    clearTimeout(timeout);
  }
}
