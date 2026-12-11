import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import {
  PinDropMediaToIpfsRequest,
  PinDropMediaToIpfsResponse
} from '@/api/generated/routes/operations';
import { dropMediaIpfsPinService } from '@/drops/drop-media-ipfs-pin.service';
import { ForbiddenException } from '@/exceptions';

export async function handlePinDropMediaToIpfs(
  req: PinDropMediaToIpfsRequest
): Promise<PinDropMediaToIpfsResponse> {
  const profileId = await getAuthenticatedProfileIdOrNull(req);
  if (!profileId) {
    throw new ForbiddenException('Please create a profile first');
  }
  return dropMediaIpfsPinService.pin(req.body, profileId);
}
