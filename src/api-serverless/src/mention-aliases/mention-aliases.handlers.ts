import * as Joi from 'joi';
import {
  getOwnerProfileId,
  toApiMentionAlias
} from '@/api/mention-aliases/mention-aliases-request-context';
import { ApiMentionAliasRequest } from '@/api/generated/models/ApiMentionAliasRequest';
import {
  CreateMentionAliasRequest,
  CreateMentionAliasResponse,
  DeleteMentionAliasRequest,
  DeleteMentionAliasResponse,
  ListMentionAliasesRequest,
  ListMentionAliasesResponse,
  UpdateMentionAliasRequest,
  UpdateMentionAliasResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { MAX_MEMBERS_PER_MENTION_ALIAS } from '@/mention-aliases/mention-aliases.constants';
import {
  MentionAliasInput,
  mentionAliasesService
} from '@/mention-aliases/mention-aliases.service';

const MentionAliasInputSchema: Joi.ObjectSchema<ApiMentionAliasRequest> =
  Joi.object({
    alias: Joi.string()
      .trim()
      .pattern(/^@?\w{3,15}$/)
      .required(),
    member_profile_ids: Joi.array()
      .items(
        Joi.string()
          .max(100)
          .pattern(/^[\w-]+$/)
          .required()
      )
      .min(1)
      .max(MAX_MEMBERS_PER_MENTION_ALIAS)
      .unique()
      .custom((profileIds: string[]) => new Set(profileIds))
      .required()
  });

interface AliasParams {
  readonly aliasId: string;
}

const AliasParamsSchema: Joi.ObjectSchema<AliasParams> = Joi.object({
  aliasId: Joi.string()
    .guid({ version: ['uuidv4'] })
    .required()
});

function toServiceInput(input: ApiMentionAliasRequest): MentionAliasInput {
  return {
    alias: input.alias,
    member_profile_ids: Array.from(input.member_profile_ids)
  };
}

export async function handleListMentionAliases(
  req: ListMentionAliasesRequest
): Promise<ListMentionAliasesResponse> {
  const ownerProfileId = await getOwnerProfileId(req);
  const aliases = await mentionAliasesService.list(ownerProfileId);
  return aliases.map(toApiMentionAlias);
}

export async function handleCreateMentionAlias(
  req: CreateMentionAliasRequest
): Promise<CreateMentionAliasResponse> {
  const ownerProfileId = await getOwnerProfileId(req);
  const input = getValidatedByJoiOrThrow(req.body, MentionAliasInputSchema);
  return toApiMentionAlias(
    await mentionAliasesService.create(ownerProfileId, toServiceInput(input))
  );
}

export async function handleUpdateMentionAlias(
  req: UpdateMentionAliasRequest
): Promise<UpdateMentionAliasResponse> {
  const ownerProfileId = await getOwnerProfileId(req);
  const input = getValidatedByJoiOrThrow(req.body, MentionAliasInputSchema);
  const { aliasId } = getValidatedByJoiOrThrow(req.params, AliasParamsSchema);
  return toApiMentionAlias(
    await mentionAliasesService.update(
      ownerProfileId,
      aliasId,
      toServiceInput(input)
    )
  );
}

export async function handleDeleteMentionAlias(
  req: DeleteMentionAliasRequest
): Promise<DeleteMentionAliasResponse> {
  const ownerProfileId = await getOwnerProfileId(req);
  const { aliasId } = getValidatedByJoiOrThrow(req.params, AliasParamsSchema);
  await mentionAliasesService.delete(ownerProfileId, aliasId);
}
