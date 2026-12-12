import { getAuthenticationContext } from '@/api/auth/auth';
import { CommunityMembersQuerySchema } from '@/api/community-members/community-members-query.schema';
import { communityMembersService } from '@/api/community-members/community-members.service';
import type {
  GetCommunityMembersRequest,
  GetCommunityMembersResponse,
  GetTopCommunityMembersRequest,
  GetTopCommunityMembersResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { BadRequestException } from '@/exceptions';
import { Timer } from '@/time';

export async function handleGetCommunityMembers(
  req: GetCommunityMembersRequest
): Promise<GetCommunityMembersResponse> {
  const param = req.query.param?.toLowerCase();
  // The spec types the flag as a boolean; the raw query value is a string.
  const onlyProfileOwners =
    (req.query.only_profile_owners as unknown) === 'true';

  if (req.query.sort !== undefined && req.query.sort !== 'level') {
    throw new BadRequestException('Unsupported community-member sort');
  }

  if (!param) {
    return [];
  }
  return identityFetcher.searchCommunityMemberMinimalsOfClosestMatches({
    param,
    onlyProfileOwners,
    limit: 10,
    sort: req.query.sort === 'level' ? 'level' : undefined,
    ctx: { timer: Timer.getFromRequest(req) }
  });
}

export async function handleGetTopCommunityMembers(
  req: GetTopCommunityMembersRequest
): Promise<GetTopCommunityMembersResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const query = getValidatedByJoiOrThrow(
    req.query,
    CommunityMembersQuerySchema
  );
  return communityMembersService.getCommunityMembersPage(query, {
    timer,
    authenticationContext
  });
}
