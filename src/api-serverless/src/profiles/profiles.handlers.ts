import { ApiCicStatement } from '@/api/generated/models/ApiCicStatement';
import { ApiCicStatementGroup } from '@/api/generated/models/ApiCicStatementGroup';
import { ApiSetProfileWaveRequest } from '@/api/generated/models/ApiSetProfileWaveRequest';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { getAuthenticationContext } from '@/api/auth/auth';
import type {
  GetProfileCicStatementRequest,
  GetProfileCicStatementResponse,
  GetProfileCicStatementsRequest,
  GetProfileCicStatementsResponse,
  GetProfileCollectedRequest,
  GetProfileCollectedResponse,
  GetProfileProxiesRequest,
  GetProfileProxiesResponse,
  GetProfileWaveRequest,
  GetProfileWaveResponse,
  GetProxiesGrantedRequest,
  GetProxiesGrantedResponse,
  GetProxiesReceivedRequest,
  GetProxiesReceivedResponse,
  ClearProfileWaveRequest,
  ClearProfileWaveResponse,
  SetProfileWaveRequest,
  SetProfileWaveResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import {
  DEFAULT_MAX_SIZE,
  DEFAULT_PAGE_SIZE,
  PageSortDirection
} from '@/api/page-request';
import { collectedService } from '@/api/profiles/collected/collected.service';
import {
  CardSeizedStatus,
  CollectedQuery,
  CollectionType
} from '@/api/profiles/collected/collected.types';
import { profileWavesApiService } from '@/api/profiles/profile-waves.api.service';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { cicService } from '@/cic/cic.service';
import { moderationPresentationService } from '@/content-moderation/moderation-presentation.service';
import { CicStatement } from '@/entities/ICICStatement';
import { enums } from '@/enums';
import { Timer } from '@/time';
import * as Joi from 'joi';

export function toApiCicStatement(statement: CicStatement): ApiCicStatement {
  return {
    ...statement,
    statement_group: enums.resolveOrThrow(
      ApiCicStatementGroup,
      statement.statement_group
    )
  };
}

export async function handleGetProfileProxies(
  req: GetProfileProxiesRequest
): Promise<GetProfileProxiesResponse> {
  const targetProfile = await identityFetcher.getProfileIdByIdentityKeyOrThrow(
    { identityKey: req.params.identity },
    { timer: Timer.getFromRequest(req) }
  );

  return await profileProxyApiService.getProfileReceivedAndGrantedProxies({
    profile_id: targetProfile
  });
}

export async function handleGetProxiesReceived(
  req: GetProxiesReceivedRequest
): Promise<GetProxiesReceivedResponse> {
  const targetProfile = await identityFetcher.getProfileIdByIdentityKeyOrThrow(
    { identityKey: req.params.identity },
    { timer: Timer.getFromRequest(req) }
  );

  return await profileProxyApiService.getProfileReceivedProfileProxies({
    target_id: targetProfile
  });
}

export async function handleGetProxiesGranted(
  req: GetProxiesGrantedRequest
): Promise<GetProxiesGrantedResponse> {
  const targetProfile = await identityFetcher.getProfileIdByIdentityKeyOrThrow(
    { identityKey: req.params.identity },
    { timer: Timer.getFromRequest(req) }
  );

  return await profileProxyApiService.getProfileGrantedProfileProxies({
    created_by: targetProfile
  });
}

export async function handleGetProfileCicStatements(
  req: GetProfileCicStatementsRequest
): Promise<GetProfileCicStatementsResponse> {
  const identity = req.params.identity.toLowerCase();
  const resolvedProfileId = await identityFetcher.getProfileIdByIdentityKey(
    { identityKey: identity },
    { timer: Timer.getFromRequest(req) }
  );
  if (!resolvedProfileId) {
    return [];
  }
  const statements =
    await cicService.getCicStatementsByProfileId(resolvedProfileId);
  const visibleStatements = await moderationPresentationService.cicStatements(
    statements,
    {
      timer: Timer.getFromRequest(req)
    }
  );
  return visibleStatements.map(toApiCicStatement);
}

export async function handleGetProfileCicStatement(
  req: GetProfileCicStatementRequest
): Promise<GetProfileCicStatementResponse> {
  const identity = req.params.identity.toLowerCase();
  const statementId = req.params.statement_id;
  const resolvedProfileId =
    await identityFetcher.getProfileIdByIdentityKeyOrThrow(
      { identityKey: identity },
      { timer: Timer.getFromRequest(req) }
    );
  const statement = await cicService.getCicStatementByIdAndProfileIdOrThrow({
    id: statementId,
    profile_id: resolvedProfileId
  });
  const [visibleStatement] = await moderationPresentationService.cicStatements(
    [statement],
    {
      timer: Timer.getFromRequest(req)
    }
  );
  return toApiCicStatement(visibleStatement);
}

export async function handleGetProfileWave(
  req: GetProfileWaveRequest
): Promise<GetProfileWaveResponse> {
  const timer = Timer.getFromRequest(req);
  return await profileWavesApiService.getProfileWave(
    req.params.identity.toLowerCase(),
    { timer }
  );
}

export async function handleSetProfileWave(
  req: SetProfileWaveRequest
): Promise<SetProfileWaveResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(
    req.body,
    ApiSetProfileWaveRequestSchema
  );
  const response = await profileWavesApiService.setProfileWave(
    req.params.identity.toLowerCase(),
    request,
    { authenticationContext, timer }
  );
  await giveReadReplicaTimeToCatchUp();
  return response;
}

export async function handleClearProfileWave(
  req: ClearProfileWaveRequest
): Promise<ClearProfileWaveResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const response = await profileWavesApiService.clearProfileWave(
    req.params.identity.toLowerCase(),
    { authenticationContext, timer }
  );
  await giveReadReplicaTimeToCatchUp();
  return response;
}

const ApiSetProfileWaveRequestSchema: Joi.ObjectSchema<ApiSetProfileWaveRequest> =
  Joi.object({
    expected_profile_wave_id: Joi.string().trim().min(1).max(100).allow(null),
    expected_profile_curation_id: Joi.string()
      .trim()
      .min(1)
      .max(50)
      .allow(null),
    wave_id: Joi.string().trim().required().min(1).max(100),
    profile_curation_id: Joi.string().trim().min(1).max(50).allow(null)
  });

const ApiGetCollectedCardsRequestSchema: Joi.ObjectSchema<CollectedQuery> =
  Joi.object({
    identity: Joi.string().required(),
    collection: Joi.valid(...Object.values(CollectionType)).optional(),
    account_for_consolidations: Joi.boolean().optional().default(true),
    seized: Joi.valid(...Object.values(CardSeizedStatus))
      .optional()
      .default(CardSeizedStatus.ALL),
    szn: Joi.string().optional(),
    page: Joi.number().integer().positive().optional().default(1),
    page_size: Joi.number()
      .integer()
      .positive()
      .max(DEFAULT_MAX_SIZE)
      .optional()
      .default(DEFAULT_PAGE_SIZE),
    sort_direction: Joi.string()
      .valid(...Object.values(PageSortDirection))
      .optional()
      .default(PageSortDirection.ASC),
    sort: Joi.string()
      .valid('token_id', 'tdh', 'rank')
      .optional()
      .default('token_id')
  });

export async function handleGetProfileCollected(
  req: GetProfileCollectedRequest
): Promise<GetProfileCollectedResponse> {
  const query = getValidatedByJoiOrThrow(
    {
      identity: req.params.identity,
      ...req.query
    },
    ApiGetCollectedCardsRequestSchema
  );
  return await collectedService.getCollectedCards(query);
}
