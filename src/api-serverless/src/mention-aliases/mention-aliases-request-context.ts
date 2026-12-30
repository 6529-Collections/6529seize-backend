import { Request } from 'express';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiMentionAlias } from '@/api/generated/models/ApiMentionAlias';
import { ForbiddenException } from '@/exceptions';
import { MentionAlias } from '@/mention-aliases/mention-aliases.db';

export function toApiMentionAlias(alias: MentionAlias): ApiMentionAlias {
  return {
    id: alias.id,
    alias: alias.alias,
    members: alias.members
  };
}

export async function getOwnerProfileId<Params, ResBody, ReqBody, ReqQuery>(
  req: Request<Params, ResBody, ReqBody, ReqQuery>
): Promise<string> {
  const context = await getAuthenticationContext(req);
  if (context.isAuthenticatedAsProxy()) {
    throw new ForbiddenException(
      'Mention shortcuts are unavailable while acting as a proxy.'
    );
  }
  const ownerProfileId = context.getLoggedInUsersProfileId();
  if (!ownerProfileId) {
    throw new ForbiddenException('A profile is required.');
  }
  return ownerProfileId;
}
