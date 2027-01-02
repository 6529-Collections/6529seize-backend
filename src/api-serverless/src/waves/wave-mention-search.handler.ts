import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiWaveMentionSearchResult } from '@/api/generated/models/ApiWaveMentionSearchResult';
import {
  SearchDraftWaveMentionsRequest,
  SearchWaveMentionsRequest
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { waveMentionSearchApiService } from '@/api/waves/wave-mention-search.api.service';
import { Timer } from '@/time';
import * as Joi from 'joi';

type SearchWaveMentionsPathParams = {
  readonly waveId: string;
};

type SearchWaveMentionsQuery = {
  readonly handle: string;
  readonly limit: number;
};

type SearchDraftWaveMentionsQuery = SearchWaveMentionsQuery & {
  readonly visibility_group_id?: string;
};

const SearchWaveMentionsPathParamsSchema: Joi.ObjectSchema<SearchWaveMentionsPathParams> =
  Joi.object({
    waveId: Joi.string().required()
  });

// Searches are prefixes, so T- needs only one more character to start.
const mentionHandlePrefix = Joi.string()
  .trim()
  .lowercase()
  .min(3)
  .max(15)
  .pattern(/^(?:\w{3,15}|[Tt]-\w{1,13})$/)
  .required();

const SearchWaveMentionsQuerySchema: Joi.ObjectSchema<SearchWaveMentionsQuery> =
  Joi.object({
    handle: mentionHandlePrefix,
    limit: Joi.number().integer().min(1).max(20).optional().default(5)
  });

const SearchDraftWaveMentionsQuerySchema: Joi.ObjectSchema<SearchDraftWaveMentionsQuery> =
  Joi.object({
    handle: mentionHandlePrefix,
    limit: Joi.number().integer().min(1).max(20).optional().default(5),
    visibility_group_id: Joi.string().optional()
  });

export async function handleSearchWaveMentions(
  req: SearchWaveMentionsRequest
): Promise<ApiWaveMentionSearchResult[]> {
  const { waveId } = getValidatedByJoiOrThrow(
    req.params,
    SearchWaveMentionsPathParamsSchema
  );
  const query = getValidatedByJoiOrThrow(
    req.query,
    SearchWaveMentionsQuerySchema
  );
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return await waveMentionSearchApiService.search(
    { waveId, ...query },
    { authenticationContext, timer }
  );
}

export async function handleSearchDraftWaveMentions(
  req: SearchDraftWaveMentionsRequest
): Promise<ApiWaveMentionSearchResult[]> {
  const query = getValidatedByJoiOrThrow(
    req.query,
    SearchDraftWaveMentionsQuerySchema
  );
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return await waveMentionSearchApiService.searchDraft(
    {
      visibilityGroupId: query.visibility_group_id ?? null,
      handle: query.handle,
      limit: query.limit
    },
    { authenticationContext, timer }
  );
}
