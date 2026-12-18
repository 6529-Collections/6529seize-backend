import { Request, Response } from 'express';
import * as Joi from 'joi';
import { asyncRouter } from '@/api/async.router';
import { ApiResponse } from '@/api/api-response';
import { needsAuthenticatedUser } from '@/api/auth/auth';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { MAX_MEMBERS_PER_MENTION_ALIAS } from '@/mention-aliases/mention-aliases.constants';
import {
  MentionAliasInput,
  mentionAliasesService
} from '@/mention-aliases/mention-aliases.service';
import { ApiMentionAlias } from '@/api/generated/models/ApiMentionAlias';
import { ApiMentionAliasRequest } from '@/api/generated/models/ApiMentionAliasRequest';
import {
  getOwnerProfileId,
  toApiMentionAlias
} from '@/api/mention-aliases/mention-aliases-request-context';

const router = asyncRouter();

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

router.post(
  '/',
  needsAuthenticatedUser(),
  async (
    req: Request<any, any, ApiMentionAliasRequest>,
    res: Response<ApiResponse<ApiMentionAlias>>
  ) => {
    const ownerProfileId = await getOwnerProfileId(req);
    const input = getValidatedByJoiOrThrow(req.body, MentionAliasInputSchema);
    res
      .status(201)
      .send(
        toApiMentionAlias(
          await mentionAliasesService.create(
            ownerProfileId,
            toServiceInput(input)
          )
        )
      );
  }
);

router.put(
  '/:aliasId',
  needsAuthenticatedUser(),
  async (
    req: Request<{ aliasId: string }, any, ApiMentionAliasRequest>,
    res: Response<ApiResponse<ApiMentionAlias>>
  ) => {
    const ownerProfileId = await getOwnerProfileId(req);
    const input = getValidatedByJoiOrThrow(req.body, MentionAliasInputSchema);
    const { aliasId } = getValidatedByJoiOrThrow(req.params, AliasParamsSchema);
    res
      .status(200)
      .send(
        toApiMentionAlias(
          await mentionAliasesService.update(
            ownerProfileId,
            aliasId,
            toServiceInput(input)
          )
        )
      );
  }
);

router.delete(
  '/:aliasId',
  needsAuthenticatedUser(),
  async (
    req: Request<{ aliasId: string }>,
    res: Response<ApiResponse<void>>
  ) => {
    const ownerProfileId = await getOwnerProfileId(req);
    const { aliasId } = getValidatedByJoiOrThrow(req.params, AliasParamsSchema);
    await mentionAliasesService.delete(ownerProfileId, aliasId);
    res.status(204).send();
  }
);

export default router;
