import { getAuthenticationContext } from '@/api/auth/auth';
import { GroupDescriptionSchema } from '@/api/community-members/group-description.schema';
import { toNewUserGroupInput } from '@/api/community-members/new-user-group-input';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { ApiChangeGroupVisibility } from '@/api/generated/models/ApiChangeGroupVisibility';
import { ApiCreateGroup } from '@/api/generated/models/ApiCreateGroup';
import type {
  ChangeGroupVisibilityRequest,
  ChangeGroupVisibilityResponse,
  CreateGroupRequest,
  CreateGroupResponse,
  GetGroupByIdRequest,
  GetGroupByIdResponse,
  GetIdentityGroupIdentitiesRequest,
  GetIdentityGroupIdentitiesResponse,
  SearchUserGroupsRequest,
  SearchUserGroupsResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { waveApiService } from '@/api/waves/wave.api.service';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import { RequestContext } from '@/request.context';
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

const NewUserGroupSchema = Joi.object<ApiCreateGroup>({
  name: Joi.string()
    .max(100)
    .regex(/^[\x20-\x7E]{1,100}$/)
    .messages({
      'string.pattern.base': `Invalid name! Name must be 1-100 characters long and can only include standard letters, numbers, symbols, and spaces.`
    }),
  group: GroupDescriptionSchema,
  is_private: Joi.boolean().optional().default(false)
});

const ChangeUserGroupVisibilitySchema: Joi.ObjectSchema<
  ApiChangeGroupVisibility & { group_id: string; profile_id: string }
> = Joi.object<
  ApiChangeGroupVisibility & { group_id: string; profile_id: string }
>({
  visible: Joi.boolean().required(),
  group_id: Joi.string().required(),
  profile_id: Joi.string().required(),
  old_version_id: Joi.string().allow(null).default(null)
});

export async function handleCreateGroup(
  req: CreateGroupRequest
): Promise<CreateGroupResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const savingProfileId = authenticationContext.authenticatedProfileId;
  if (!savingProfileId) {
    throw new ForbiddenException(`Please create a profile first.`);
  }
  rejectProxySession(authenticationContext, `Proxies cannot create groups`);
  const apiUserGroup = getValidatedByJoiOrThrow(req.body, NewUserGroupSchema);
  const userGroup = await toNewUserGroupInput(apiUserGroup);
  return userGroupsService.save(userGroup, savingProfileId, {
    authenticationContext,
    timer
  });
}

export async function handleChangeGroupVisibility(
  req: ChangeGroupVisibilityRequest
): Promise<ChangeGroupVisibilityResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const requestContext: RequestContext = {
    timer,
    authenticationContext
  };
  const savingProfileId = authenticationContext.getActingAsId();
  if (!savingProfileId) {
    throw new ForbiddenException(`Please create a profile first.`);
  }
  rejectProxySession(
    authenticationContext,
    `Proxies cannot change group visibility`
  );
  const request = getValidatedByJoiOrThrow(
    {
      visible: req.body.visible,
      // The spec names the path parameter id; the old route called it group_id.
      group_id: req.params.id,
      old_version_id: req.body.old_version_id,
      profile_id: savingProfileId
    },
    ChangeUserGroupVisibilitySchema
  );
  return userGroupsService.changeVisibility(
    { ...request, idempotencyKey: req.get('Idempotency-Key') },
    requestContext,
    async (replacement, ctx) =>
      await waveApiService.assertGroupReplacementPreservesWaveViewAccess(
        replacement,
        ctx
      )
  );
}
