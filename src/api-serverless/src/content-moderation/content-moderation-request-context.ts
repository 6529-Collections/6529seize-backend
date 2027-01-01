import { Request } from 'express';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ForbiddenException } from '@/exceptions';
import { Timer } from '@/time';

export async function getRequiredProfileId(
  req: Request<any, any, any, any, any>
): Promise<{
  profileId: string;
  timer: Timer;
  authenticationContext: Awaited<ReturnType<typeof getAuthenticationContext>>;
}> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  if (authenticationContext.isAuthenticatedAsProxy()) {
    throw new ForbiddenException(
      'Content moderation actions cannot be performed through a proxy'
    );
  }
  const profileId = authenticationContext.getActingAsId();
  if (!profileId) {
    throw new ForbiddenException('Please create a profile first');
  }
  return { profileId, timer, authenticationContext };
}
