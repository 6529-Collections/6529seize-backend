import type {
  GetCommunityMetricsRequest,
  GetCommunityMetricsResponse,
  GetCommunityMetricsSeriesRequest,
  GetCommunityMetricsSeriesResponse,
  GetCommunityMintMetricsRequest,
  GetCommunityMintMetricsResponse
} from '@/api/generated/routes/operations';
import { ApiPageSortDirection } from '@/api/generated/models/ApiPageSortDirection';
import {
  CommunityMetricsSeriesQuery,
  communityMetricsService
} from '@/api/community-metrics/community-metrics.service';
import { DEFAULT_MAX_SIZE, DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { numbers } from '@/numbers';
import { RequestContext } from '@/request.context';
import { Time, Timer } from '@/time';
import * as Joi from 'joi';

type CommunityMetricsQuery = {
  interval: 'DAY' | 'WEEK';
};

const CommunityMetricsQuerySchema: Joi.ObjectSchema<CommunityMetricsQuery> =
  Joi.object({
    interval: Joi.string().valid('DAY', 'WEEK').required()
  });

type MintMetricsQuery = {
  page: number;
  page_size: number;
  sort_direction: ApiPageSortDirection;
  sort: 'mint_time';
};

const MintMetricsQuerySchema: Joi.ObjectSchema<MintMetricsQuery> = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  page_size: Joi.number()
    .integer()
    .min(1)
    .max(DEFAULT_MAX_SIZE)
    .default(DEFAULT_PAGE_SIZE),
  sort_direction: Joi.string()
    .valid(...Object.values(ApiPageSortDirection))
    .default(ApiPageSortDirection.Desc),
  sort: Joi.string().valid('mint_time').default('mint_time')
});

const CommunityMetricsSeriesQuerySchema: Joi.ObjectSchema<CommunityMetricsSeriesQuery> =
  Joi.object({
    since: Joi.number().integer().required(),
    to: Joi.number().integer().required()
  })
    .custom((value, helpers) => {
      const since = numbers.parseIntOrNull(value?.since);
      const to = numbers.parseIntOrNull(value?.to);
      if (since === null || to === null) {
        return helpers.error('any.invalid');
      }
      if (to <= since) {
        return helpers.error('metrics.series.to.not.after.since');
      }
      const stepMs = Time.days(1).toMillis();
      if (to - since < stepMs) {
        return helpers.error('metrics.series.to.too.close');
      }
      if (to - since > Time.days(365).toMillis()) {
        return helpers.error('metrics.series.too.large');
      }
      if (to > Time.now().toMillis()) {
        return helpers.error('metrics.series.future');
      }
      return { since, to };
    })
    .messages({
      'metrics.series.to.not.after.since': `"to" must be greater than "since".`,
      'metrics.series.to.too.close': `"to" must be at least one day after "since".`,
      'metrics.series.too.large': `"since" and "to" cannot be more than 365 days apart.`,
      'metrics.series.future': `"to" cannot be in the future.`
    });

export async function handleGetCommunityMetrics(
  req: GetCommunityMetricsRequest
): Promise<GetCommunityMetricsResponse> {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(
    req.query,
    CommunityMetricsQuerySchema
  );
  const ctx: RequestContext = { timer };
  return communityMetricsService.getCommunityMetricsSummary(
    query.interval,
    ctx
  );
}

export async function handleGetCommunityMetricsSeries(
  req: GetCommunityMetricsSeriesRequest
): Promise<GetCommunityMetricsSeriesResponse> {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(
    req.query,
    CommunityMetricsSeriesQuerySchema
  );
  const ctx: RequestContext = { timer };
  return communityMetricsService.getCommunityMetricsSeries(query, ctx);
}

export async function handleGetCommunityMintMetrics(
  req: GetCommunityMintMetricsRequest
): Promise<GetCommunityMintMetricsResponse> {
  const timer = Timer.getFromRequest(req);
  const query = getValidatedByJoiOrThrow(req.query, MintMetricsQuerySchema);
  const ctx: RequestContext = { timer };
  return communityMetricsService.getCommunityMintMetrics(query, ctx);
}
