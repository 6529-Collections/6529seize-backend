import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import type {
  GetGroupByIdRequest,
  GetGroupByIdResponse,
  GetIdentityGroupIdentitiesRequest,
  GetIdentityGroupIdentitiesResponse,
  SearchUserGroupsRequest,
  SearchUserGroupsResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { NotFoundException } from '@/exceptions';
import { Timer } from '@/time';
import * as Joi from 'joi';

export interface SearchUserGroupsQuery {
  group_name: string | null;
  author_identity: string | null;
  created_at_less_than: number | null;
  include_profile_groups: boolean;
}

const SearchNullableStringSchema: Joi.StringSchema = Joi.string()
  .empty('')
  .optional()
  .allow(null)
  .default(null);

const SearchNullableIntegerSchema: Joi.NumberSchema = Joi.number()
  .integer()
  .empty('')
  .optional()
  .allow(null)
  .default(null);

export const SearchUserGroupsQuerySchema: Joi.ObjectSchema<SearchUserGroupsQuery> =
  Joi.object<SearchUserGroupsQuery>({
    group_name: SearchNullableStringSchema,
    author_identity: SearchNullableStringSchema,
    created_at_less_than: SearchNullableIntegerSchema,
    include_profile_groups: Joi.boolean().empty('').optional().default(false)
  });

export async function handleSearchUserGroups(
  req: SearchUserGroupsRequest
): Promise<SearchUserGroupsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const query = getValidatedByJoiOrThrow<SearchUserGroupsQuery>(
    req.query as unknown as SearchUserGroupsQuery,
    SearchUserGroupsQuerySchema
  );
  let authorId: string | null = null;
  if (query.author_identity) {
    authorId = await identityFetcher.getProfileIdByIdentityKey(
      { identityKey: query.author_identity },
      {}
    );
    if (!authorId) {
      return [];
    }
  }
  // include_profile_groups is validated but not used: the search has always
  // included profile groups.
  return userGroupsService.searchByNameOrAuthor(
    query.group_name,
    authorId,
    query.created_at_less_than,
    true,
    { authenticationContext, timer }
  );
}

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

export async function handleGetIdentityGroupIdentities(
  req: GetIdentityGroupIdentitiesRequest
): Promise<GetIdentityGroupIdentitiesResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const group = await userGroupsService.getByIdOrThrow(req.params.id, {
    timer,
    authenticationContext
  });
  const identityGroupId = group.group.identity_group_id;
  const exclusionGroupId = group.group.excluded_identity_group_id;
  const givenIdentityGroupId = req.params.identity_group_id;
  if (![identityGroupId, exclusionGroupId].includes(givenIdentityGroupId)) {
    throw new NotFoundException(
      `Group does not have identity group with id ${givenIdentityGroupId}`
    );
  }
  return userGroupsService.findUserGroupsIdentityGroupIdentities(
    givenIdentityGroupId
  );
}
