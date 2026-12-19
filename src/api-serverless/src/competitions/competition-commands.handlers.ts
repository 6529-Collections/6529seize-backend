import { displayDropContext } from '@/api/waves/wave-completed-display';
import { WaveHubPictureSchema } from '@/api/waves/wave-hub.schemas';
import { loggerContext } from '@/logger-context';
import {
  competitionDropVoteSummary,
  completedSummary
} from './competition-drop-votes.service';
import * as Joi from 'joi';
import { ApiDropCompetitionContext } from '@/api/generated/models/ApiDropCompetitionContext';
import { getAuthenticationContext } from '@/api/auth/auth';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  DropMetadataListSchema,
  NewDropSchema,
  NewWaveDropSchema
} from '@/api/drops/drop.validator';
import { ApiValidateMainStageTraitsRequest } from '@/api/generated/models/ApiValidateMainStageTraitsRequest';
import { ApiMainStageTraitValidation } from '@/api/generated/models/ApiMainStageTraitValidation';
import { checkMainStageTraits, mainStageTraitRules } from './main-stage-traits';
import {
  WaveChatSchema,
  WaveScopeSchema,
  WaveVisibilitySchema
} from '@/api/waves/wave-write.schemas';
import { Timer } from '@/time';
import { RequestContext } from '@/request.context';
import { NotFoundException } from '@/exceptions';
import { ApiCompetition } from '@/api/generated/models/ApiCompetition';
import { ApiCompetitionCreditBudget } from '@/api/generated/models/ApiCompetitionCreditBudget';
import { ApiCompetitionEntryStatus } from '@/api/generated/models/ApiCompetitionEntryStatus';
import { ApiCompetitionEntry } from '@/api/generated/models/ApiCompetitionEntry';
import { ApiCompetitionDraftInput } from '@/api/generated/models/ApiCompetitionDraftInput';
import { ApiCreateDropRequest } from '@/api/generated/models/ApiCreateDropRequest';
import { ApiCompetitionMyVotePage } from '@/api/generated/models/ApiCompetitionMyVotePage';
import { ApiCompetitionAwardPage } from '@/api/generated/models/ApiCompetitionAwardPage';
import { ApiCreateCompetitionEntryRequest } from '@/api/generated/models/ApiCreateCompetitionEntryRequest';
import { ApiUpdateCompetitionEntryContentRequest } from '@/api/generated/models/ApiUpdateCompetitionEntryContentRequest';
import { ApiCompetitionActionRequest } from '@/api/generated/models/ApiCompetitionActionRequest';
import { ApiCreateWaveHubRequest } from '@/api/generated/models/ApiCreateWaveHubRequest';
import { ApiSetCompetitionVoteRequest } from '@/api/generated/models/ApiSetCompetitionVoteRequest';
import { ApiCreateCompetitionRequest } from '@/api/generated/models/ApiCreateCompetitionRequest';
import { ApiUpdateCompetitionRequest } from '@/api/generated/models/ApiUpdateCompetitionRequest';
import { ApiWaveCreditType } from '@/api/generated/models/ApiWaveCreditType';
import { ApiWaveCreditScope } from '@/api/generated/models/ApiWaveCreditScope';
import { ApiWaveV3 } from '@/api/generated/models/ApiWaveV3';
import {
  GetDropCompetitionContextV3Request,
  CreateWaveHubV3Request,
  CreateCompetitionV3Request,
  UpdateCompetitionV3Request,
  ExecuteCompetitionActionV3Request,
  CreateCompetitionEntryV3Request,
  ValidateMainStageTraitsV3Request,
  SetCompetitionVoteV3Request,
  GetCompetitionCreditBudgetV3Request,
  ListCompetitionMyVotesV3Request,
  ListCompetitionAwardsV3Request,
  GetCompetitionConfigurationV3Request,
  GetCompetitionEntryContentV3Request,
  UpdateCompetitionEntryContentV3Request
} from '@/api/generated/routes/operations';
import { CompetitionCreditBudget } from '@/competitions/competition-credit.service';
import { competitionService } from '@/competitions/competition.service';
import { competitionRepository } from '@/competitions/competition.repository';
import { competitionCursorCodec } from '@/competitions/competition-cursor';
import { competitionInteractionRepository } from '@/competitions/competition-interaction.repository';
import { CompetitionDraftSchema } from './competition-configuration';
import { competitionLifecycleService } from './competition-lifecycle.service';
import { competitionVotingService } from './competition-voting.service';
import { competitionEntryService } from './competition-entry.service';
import { waveHubCreationService } from './wave-hub-creation.service';
import { competitionActor } from './competition-command-access';
import {
  toApiCompetitionInScope,
  toApiEntry
} from './competitions-v3.handlers';
import { enums } from '@/enums';
import { toApiCompetitionAward } from './competition-award.mapper';
import { readCompetitionEntryContexts } from '@/api/competitions/competition-entry-context.reader';
import { ApiCompetitionMyVotesSort } from '@/api/generated/models/ApiCompetitionMyVotesSort';

const pathFields = {
  wave_id: Joi.string().min(1).max(100).required(),
  competition_id: Joi.string().uuid().required()
};
const commandFields = {
  idempotency_key: Joi.string().uuid().required(),
  config_version: Joi.number().integer().min(1).required()
};
const signatureSchema = Joi.object({
  message: Joi.string().max(10000).required(),
  signature: Joi.string().max(20000).required()
}).unknown(false);
const actionSchema = Joi.object<ApiCompetitionActionRequest>({
  ...commandFields,
  reason: Joi.string().max(2000).allow(null, ''),
  starts_at: Joi.number().integer().min(0).allow(null),
  ends_at: Joi.number().integer().min(0).allow(null)
}).unknown(false);
const pageSchema = Joi.object<{ cursor?: string; limit: number }>({
  cursor: Joi.string().max(1000),
  limit: Joi.number().integer().min(1).max(100).default(50)
}).unknown(false);

async function context(
  req: Parameters<typeof getAuthenticationContext>[0]
): Promise<RequestContext> {
  const timer = Timer.getFromRequest(req);
  return {
    timer,
    authenticationContext: await getAuthenticationContext(req, timer)
  };
}
function noQuery(query: unknown): void {
  getValidatedByJoiOrThrow(query, Joi.object({}).unknown(false));
}
function path<T>(params: T, extra: Joi.SchemaMap = {}): T {
  return getValidatedByJoiOrThrow(
    params,
    Joi.object({ ...pathFields, ...extra }).unknown(false)
  );
}
function budgetResponse(
  budget: CompetitionCreditBudget
): ApiCompetitionCreditBudget {
  return {
    ...budget,
    credit_type: budget.credit_type as ApiWaveCreditType,
    credit_scope: budget.credit_scope as ApiWaveCreditScope
  };
}

export async function handleCreateWaveHubV3(
  req: CreateWaveHubV3Request
): Promise<ApiWaveV3> {
  noQuery(req.query);
  const request = getValidatedByJoiOrThrow(
    req.body,
    Joi.object<ApiCreateWaveHubRequest>({
      idempotency_key: commandFields.idempotency_key,
      name: Joi.string().min(1).max(250).required(),
      picture: WaveHubPictureSchema.required(),
      description_drop: NewWaveDropSchema.required(),
      visibility: WaveVisibilitySchema.required(),
      chat: WaveChatSchema.required(),
      admin_group: WaveScopeSchema.required(),
      admin_drop_deletion_enabled: Joi.boolean().default(false),
      parent_wave_id: Joi.string().min(1).max(100).allow(null)
    }).options({ stripUnknown: true })
  );
  return waveHubCreationService.create(request, await context(req));
}

export async function handleCreateCompetitionV3(
  req: CreateCompetitionV3Request
): Promise<ApiCompetition> {
  noQuery(req.query);
  const { wave_id } = getValidatedByJoiOrThrow(
    req.params,
    Joi.object({ wave_id: pathFields.wave_id })
  );
  const request = getValidatedByJoiOrThrow(
    req.body,
    Joi.object<ApiCreateCompetitionRequest>({
      idempotency_key: commandFields.idempotency_key,
      config: CompetitionDraftSchema.required()
    }).unknown(false)
  );
  const ctx = await context(req);
  return toApiCompetitionInScope(
    await competitionLifecycleService.create(wave_id, request, ctx),
    ctx
  );
}

export async function handleUpdateCompetitionV3(
  req: UpdateCompetitionV3Request
): Promise<ApiCompetition> {
  noQuery(req.query);
  const { wave_id, competition_id } = path(req.params);
  const request = getValidatedByJoiOrThrow(
    req.body,
    Joi.object<ApiUpdateCompetitionRequest>({
      ...commandFields,
      config: CompetitionDraftSchema.required()
    }).unknown(false)
  );
  const ctx = await context(req);
  return toApiCompetitionInScope(
    await competitionLifecycleService.update(
      wave_id,
      competition_id,
      request,
      ctx
    ),
    ctx
  );
}

export async function handleExecuteCompetitionActionV3(
  req: ExecuteCompetitionActionV3Request
): Promise<ApiCompetition> {
  noQuery(req.query);
  const { wave_id, competition_id, action } = path(req.params, {
    action: Joi.string()
      .valid('publish', 'archive', 'clone', 'pause', 'resume')
      .required()
  });
  const request = getValidatedByJoiOrThrow(req.body, actionSchema);
  const ctx = await context(req);
  return toApiCompetitionInScope(
    await competitionLifecycleService.action(
      wave_id,
      competition_id,
      action,
      request,
      ctx
    ),
    ctx
  );
}

export async function handleGetCompetitionConfigurationV3(
  req: GetCompetitionConfigurationV3Request
): Promise<ApiCompetitionDraftInput> {
  noQuery(req.query);
  const { wave_id, competition_id } = path(req.params);
  return competitionLifecycleService.configuration(
    wave_id,
    competition_id,
    await context(req)
  );
}

export async function handleValidateMainStageTraitsV3(
  req: ValidateMainStageTraitsV3Request
): Promise<ApiMainStageTraitValidation> {
  noQuery(req.query);
  const { wave_id, competition_id } = path(req.params);
  const ctx = await context(req);
  const competition = await competitionService.getCompetition(
    wave_id,
    competition_id,
    ctx
  );
  const rules = mainStageTraitRules(competition.capabilities);
  if (!rules)
    throw new NotFoundException('Main Stage trait validation is unavailable');
  const { metadata } = getValidatedByJoiOrThrow(
    req.body,
    Joi.object<ApiValidateMainStageTraitsRequest>({
      metadata: DropMetadataListSchema.required()
    }).required()
  );
  return { issues: checkMainStageTraits(metadata, rules).issues };
}

export async function handleCreateCompetitionEntryV3(
  req: CreateCompetitionEntryV3Request
): Promise<ApiCompetitionEntry> {
  noQuery(req.query);
  const { wave_id, competition_id } = path(req.params);
  const schema = Joi.object<ApiCreateCompetitionEntryRequest>({
    ...commandFields,
    drop: NewDropSchema.prefs({ noDefaults: true, convert: false }).required(),
    signature: signatureSchema
  }).unknown(false);
  const request = getValidatedByJoiOrThrow(req.body, schema);
  const ctx = await context(req);
  return toApiEntry(
    await competitionEntryService.create(wave_id, competition_id, request, ctx),
    ctx
  );
}

export async function handleUpdateCompetitionEntryContentV3(
  req: UpdateCompetitionEntryContentV3Request
): Promise<ApiCompetitionEntry> {
  noQuery(req.query);
  const { wave_id, competition_id, entry_id } = path(req.params, {
    entry_id: Joi.string().uuid().required()
  });
  const schema = Joi.object<ApiUpdateCompetitionEntryContentRequest>({
    ...commandFields,
    drop: NewDropSchema.prefs({ noDefaults: true, convert: false }).required(),
    signature: signatureSchema
  }).unknown(false);
  const request = getValidatedByJoiOrThrow(req.body, schema);
  const ctx = await context(req);
  return toApiEntry(
    await competitionEntryService.update(
      wave_id,
      competition_id,
      entry_id,
      request,
      ctx
    ),
    ctx
  );
}

export async function handleGetCompetitionEntryContentV3(
  req: GetCompetitionEntryContentV3Request
): Promise<ApiCreateDropRequest> {
  noQuery(req.query);
  const { wave_id, competition_id, entry_id } = path(req.params, {
    entry_id: Joi.string().uuid().required()
  });
  return competitionEntryService.getContent(
    wave_id,
    competition_id,
    entry_id,
    await context(req)
  );
}

export async function handleSetCompetitionVoteV3(
  req: SetCompetitionVoteV3Request
): Promise<ApiCompetitionCreditBudget> {
  noQuery(req.query);
  const { wave_id, competition_id, entry_id } = path(req.params, {
    entry_id: Joi.string().uuid().required()
  });
  const request = getValidatedByJoiOrThrow(
    req.body,
    Joi.object<ApiSetCompetitionVoteRequest>({
      ...commandFields,
      value: Joi.number()
        .integer()
        .min(Number.MIN_SAFE_INTEGER)
        .max(Number.MAX_SAFE_INTEGER)
        .required(),
      signature: signatureSchema
    }).unknown(false)
  );
  return budgetResponse(
    await competitionVotingService.vote(
      wave_id,
      competition_id,
      entry_id,
      request,
      await context(req)
    )
  );
}

export async function handleGetCompetitionCreditBudgetV3(
  req: GetCompetitionCreditBudgetV3Request
): Promise<ApiCompetitionCreditBudget> {
  const { wave_id, competition_id } = path(req.params);
  const { entry_id } = getValidatedByJoiOrThrow(
    req.query,
    Joi.object<{ entry_id?: string }>({
      entry_id: Joi.string().uuid()
    }).unknown(false)
  );
  return budgetResponse(
    await competitionVotingService.budget(
      wave_id,
      competition_id,
      entry_id,
      await context(req)
    )
  );
}

export async function handleListCompetitionMyVotesV3(
  req: ListCompetitionMyVotesV3Request
): Promise<ApiCompetitionMyVotePage> {
  const { wave_id, competition_id } = path(req.params);
  const query = getValidatedByJoiOrThrow(
    req.query,
    pageSchema.append<{
      cursor?: string;
      limit: number;
      include?: 'cards';
      sort: ApiCompetitionMyVotesSort;
    }>({
      include: Joi.string().valid('cards').optional(),
      sort: Joi.string()
        .valid(...Object.values(ApiCompetitionMyVotesSort))
        .default(ApiCompetitionMyVotesSort.VoteAmount)
    })
  );
  const ctx = await context(req);
  const actor = competitionActor(ctx);
  await competitionService.getCompetition(wave_id, competition_id, ctx);
  const record = await competitionRepository.findCompetitionRecordById(
    competition_id,
    ctx
  );
  if (!record) throw new NotFoundException('Decision not found');
  const scope = `competition:${competition_id}:my-votes:${actor}`;
  // Preserve existing default cursors while rejecting reuse between orders.
  const filters =
    query.sort === ApiCompetitionMyVotesSort.VoteAmount
      ? {}
      : { sort: query.sort };
  const offset = competitionCursorCodec.decode(query.cursor, scope, filters);
  const rows = await competitionInteractionRepository.myVotes(
    record,
    actor,
    offset,
    query.limit + 1,
    ctx,
    query.sort
  );
  const data = rows.slice(0, query.limit).map((row) => ({
    ...row,
    entry_status: enums.resolveOrThrow(
      ApiCompetitionEntryStatus,
      row.entry_status
    )
  }));
  const cards =
    query.include === 'cards' && data.length
      ? (
          await readCompetitionEntryContexts(
            wave_id,
            competition_id,
            data.map((row) => row.entry_id),
            ctx,
            true
          )
        ).data
      : [];
  return {
    data,
    ...(query.include === 'cards' ? { cards } : {}),
    has_more: rows.length > query.limit,
    next_cursor:
      rows.length > query.limit
        ? competitionCursorCodec.encode(scope, filters, offset + query.limit)
        : null
  };
}

export async function handleListCompetitionAwardsV3(
  req: ListCompetitionAwardsV3Request
): Promise<ApiCompetitionAwardPage> {
  const { wave_id, competition_id } = path(req.params);
  const query = getValidatedByJoiOrThrow(req.query, pageSchema);
  const ctx = await context(req);
  await competitionService.getCompetition(wave_id, competition_id, ctx);
  const record = await competitionRepository.findCompetitionRecordById(
    competition_id,
    ctx
  );
  if (!record) throw new NotFoundException('Decision not found');
  const scope = `competition:${competition_id}:awards`;
  const offset = competitionCursorCodec.decode(query.cursor, scope, {});
  const rows = await competitionInteractionRepository.awards(
    record,
    offset,
    query.limit + 1,
    ctx
  );
  return {
    data: rows.slice(0, query.limit).map(toApiCompetitionAward),
    has_more: rows.length > query.limit,
    next_cursor:
      rows.length > query.limit
        ? competitionCursorCodec.encode(scope, {}, offset + query.limit)
        : null
  };
}

export async function handleGetDropCompetitionContextV3(
  req: GetDropCompetitionContextV3Request
): Promise<ApiDropCompetitionContext> {
  req.res?.setHeader('Cache-Control', 'private, no-store');
  noQuery(req.query);
  const { wave_id, drop_id } = getValidatedByJoiOrThrow(
    req.params,
    Joi.object({
      wave_id: pathFields.wave_id,
      drop_id: Joi.string().min(1).max(100).required()
    }).unknown(false)
  );
  const ctx = await context(req);
  const result = await competitionEntryService.getDropContext(
    wave_id,
    drop_id,
    ctx
  );
  const response: ApiDropCompetitionContext = {
    competition: result.competition
      ? await toApiCompetitionInScope(result.competition, ctx)
      : null,
    entry: result.entry ? await toApiEntry(result.entry, ctx) : null,
    vote_summary:
      result.competition && result.entry
        ? await competitionDropVoteSummary(
            result.competition,
            result.entry,
            ctx
          )
        : null
  };
  if (
    result.entry &&
    result.competition &&
    response.vote_summary &&
    response.competition &&
    !response.competition.stays_on_site &&
    response.entry?.chain_id &&
    !response.entry.submitter?.is_anonymous
  ) {
    const live = await completedSummary(
      result.competition,
      result.entry,
      ctx,
      response.vote_summary
    );
    if (live) {
      loggerContext.setWaveDisplay('completed');
      return { ...response, vote_summary: live };
    }
  }
  return displayDropContext(response);
}
