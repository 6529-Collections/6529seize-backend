import * as Joi from 'joi';
import { Timer } from '@/time';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiWavesOverviewType } from '@/api/generated/models/ApiWavesOverviewType';
import { ApiWavesPinFilter } from '@/api/generated/models/ApiWavesPinFilter';
import type {
  GetFavouriteWavesOfIdentityRequest,
  GetFavouriteWavesOfIdentityResponse,
  GetHotWavesOverviewRequest,
  GetHotWavesOverviewResponse,
  GetWavesOverviewRequest,
  GetWavesOverviewResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  FavouriteWavesOfIdentityParams,
  RankedWavesOverviewParams,
  waveApiService,
  WavesOverviewParams
} from '@/api/waves/wave.api.service';

export async function handleGetFavouriteWavesOfIdentity(
  req: GetFavouriteWavesOfIdentityRequest
): Promise<GetFavouriteWavesOfIdentityResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const params = getValidatedByJoiOrThrow(
    { ...req.params, ...req.query },
    FavouriteWavesOfIdentityParamsSchema
  );
  return await waveApiService.getFavouriteWavesOfIdentity(params, {
    timer,
    authenticationContext
  });
}

export async function handleGetHotWavesOverview(
  req: GetHotWavesOverviewRequest
): Promise<GetHotWavesOverviewResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const params = getValidatedByJoiOrThrow(
    req.query,
    RankedWavesOverviewParamsSchema
  );
  return await waveApiService.getHotWaves(params, {
    timer,
    authenticationContext
  });
}

export async function handleGetWavesOverview(
  req: GetWavesOverviewRequest
): Promise<GetWavesOverviewResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const params = getValidatedByJoiOrThrow(req.query, WavesOverviewParamsSchema);
  return await waveApiService.getWavesOverview(params, {
    authenticationContext,
    timer
  });
}

const WavesOverviewParamsSchema = Joi.object<WavesOverviewParams>({
  limit: Joi.number().integer().optional().min(1).max(20).default(10),
  offset: Joi.number().integer().optional().min(0).default(0),
  type: Joi.string()
    .required()
    .valid(...Object.values(ApiWavesOverviewType)),
  only_waves_followed_by_authenticated_user: Joi.boolean()
    .optional()
    .default(false),
  direct_message: Joi.boolean().truthy('true').falsy('false').optional(),
  pinned: Joi.string()
    .optional()
    .allow(null, ...Object.values(ApiWavesPinFilter))
    .default(null)
});

const RankedWavesOverviewParamsSchema = Joi.object<RankedWavesOverviewParams>({
  exclude_followed: Joi.boolean()
    .truthy('true')
    .falsy('false')
    .optional()
    .default(false)
});

const FavouriteWavesOfIdentityParamsSchema =
  Joi.object<FavouriteWavesOfIdentityParams>({
    identityKey: Joi.string().trim().required().min(1).max(200),
    limit: Joi.number().integer().optional().min(1).max(100).default(50),
    offset: Joi.number().integer().optional().min(0).default(0)
  });
