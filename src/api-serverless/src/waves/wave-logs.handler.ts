import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { dropsService } from '@/api/drops/drops.api.service';
import {
  WAVE_LOGS_TIMEOUT_TTL,
  WaveLogsUnavailableException
} from '@/api/drops/wave-logs-timeout';
import type {
  GetDropLogsRequest,
  GetDropLogsResponse
} from '@/api/generated/routes/operations';
import { PageSortDirection } from '@/api/page-request';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { DropLogsQueryParams } from '@/drops/drops.db';
import { DROP_LOG_TYPES } from '@/entities/IProfileActivityLog';
import { BadRequestException } from '@/exceptions';
import { Timer } from '@/time';

/** `GET /waves/:id/logs`: the handler body as the hand-wired route had it. */
export async function handleGetDropLogs(
  req: GetDropLogsRequest
): Promise<GetDropLogsResponse> {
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
    return await dropsService.findWaveLogs(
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
  } catch (error) {
    if (error instanceof WaveLogsUnavailableException) {
      // The error middleware sends the 503 on this response, keeping
      // headers already set. The generated route passes only the request,
      // so the header goes on the response Express links to it.
      req.res?.setHeader(
        'Retry-After',
        WAVE_LOGS_TIMEOUT_TTL.toSeconds().toString()
      );
    }
    throw error;
  }
}
