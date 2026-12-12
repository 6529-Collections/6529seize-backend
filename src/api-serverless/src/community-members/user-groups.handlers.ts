import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import type {
  GetGroupByIdRequest,
  GetGroupByIdResponse
} from '@/api/generated/routes/operations';
import { Timer } from '@/time';

export async function handleGetGroupById(
  req: GetGroupByIdRequest
): Promise<GetGroupByIdResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return userGroupsService.getByIdOrThrow(req.params.group_id, {
    authenticationContext,
    timer
  });
}
