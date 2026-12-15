export {
  WaveSchema,
  UpdateWaveSchema,
  CreateWaveDecisionsStrategySchema
} from '@/api/waves/wave-write.schemas';
import { Request, Response } from 'express';
import * as Joi from 'joi';
import { DropLogsQueryParams } from '../../../drops/drops.db';
import { DROP_LOG_TYPES } from '../../../entities/IProfileActivityLog';
import { ProfileProxyActionType } from '../../../entities/IProfileProxyAction';
import { BadRequestException } from '../../../exceptions';
import { Timer } from '../../../time';
import { ApiResponse } from '../api-response';
import { asyncRouter } from '../async.router';
import { getAuthenticationContext, maybeAuthenticatedUser } from '../auth/auth';
import { userGroupsService } from '../community-members/user-groups.service';
import { dropsService } from '../drops/drops.api.service';
import {
  WAVE_LOGS_TIMEOUT_TTL,
  WaveLogsUnavailableException
} from '../drops/wave-logs-timeout';
import {
  anonymousWaveResponseCache,
  markShareableWaveResponse
} from './wave-response-cache';
import { ApiWave } from '../generated/models/ApiWave';
import { ApiWaveLog } from '../generated/models/ApiWaveLog';
import { PageSortDirection } from '../page-request';
import { getValidatedByJoiOrThrow } from '../validation';
import { waveApiService } from './wave.api.service';

const router = asyncRouter();

router.get(
  '/:id',
  maybeAuthenticatedUser(),
  anonymousWaveResponseCache(),
  async (
    req: Request<{ id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiWave>>
  ) => {
    const { id } = req.params;
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const profileId = authenticationContext.getActingAsId();
    const group_ids_user_is_eligible_for =
      !profileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.READ_WAVE
        ])
        ? []
        : await userGroupsService.getGroupsUserIsEligibleFor(profileId, timer);
    const wave = await waveApiService.findWaveByIdOrThrow(
      id,
      group_ids_user_is_eligible_for,
      { authenticationContext, timer }
    );
    markShareableWaveResponse(res, profileId, wave);
    res.send(wave);
  }
);

router.get(
  '/:id/logs',
  maybeAuthenticatedUser(),
  async (
    req: Request<
      { id: string },
      any,
      any,
      Omit<DropLogsQueryParams, 'log_types'> & { log_types: string | null },
      any
    >,
    res: Response<ApiResponse<ApiWaveLog[]>>
  ) => {
    const { id } = req.params;
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req);
    const params: Omit<DropLogsQueryParams, 'log_types' | 'wave_id'> & {
      log_types: string | null;
    } = getValidatedByJoiOrThrow(
      req.query,
      Joi.object<
        Omit<DropLogsQueryParams, 'log_types' | 'wave_id'> & {
          log_types: string | null;
        }
      >({
        drop_id: Joi.string().optional().default(null),
        offset: Joi.number().integer().optional().min(0).default(0),
        limit: Joi.number().integer().optional().min(1).default(20).max(100),
        sort_direction: Joi.string()
          .valid(...Object.values(PageSortDirection))
          .default(PageSortDirection.DESC),
        log_types: Joi.string().optional().default(null)
      })
    );
    let logTypes = params.log_types?.split(`,`) ?? [];
    if (logTypes.length === 1 && logTypes[0] === '') {
      logTypes = [];
    }
    const unknownLogType = logTypes.find(
      (it) => !DROP_LOG_TYPES.includes(it as any)
    );
    if (unknownLogType) {
      throw new BadRequestException(
        `Unknown log type: ${unknownLogType}. Valid options are ${DROP_LOG_TYPES.join(
          `, `
        )}`
      );
    }
    if (logTypes.length === 0) {
      logTypes = [...DROP_LOG_TYPES];
    }
    try {
      const result = await dropsService.findWaveLogs(
        {
          ...params,
          wave_id: id,
          log_types: logTypes
        },
        {
          authenticationContext,
          timer
        }
      );
      res.send(result);
    } catch (error) {
      if (error instanceof WaveLogsUnavailableException) {
        // The error middleware sends the 503 on this response, keeping
        // headers already set.
        res.setHeader(
          'Retry-After',
          WAVE_LOGS_TIMEOUT_TTL.toSeconds().toString()
        );
      }
      throw error;
    }
  }
);

export default router;
