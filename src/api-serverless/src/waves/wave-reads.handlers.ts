import { getAuthenticationContext } from '@/api/auth/auth';
import { dropsService } from '@/api/drops/drops.api.service';
import type {
  GetWavesRequest,
  GetWavesResponse,
  GetWaveVotersInfoRequest,
  GetWaveVotersInfoResponse,
  GetWaveDecisionsRequest,
  GetWaveDecisionsResponse,
  GetWaveLeaderboardRequest,
  GetWaveLeaderboardResponse,
  GetWaveOutcomeDistributionRequest,
  GetWaveOutcomeDistributionResponse,
  GetWaveOutcomesRequest,
  GetWaveOutcomesResponse,
  ListWaveCurationDropsRequest,
  ListWaveCurationDropsResponse,
  SearchDropsInWaveRequest,
  SearchDropsInWaveResponse
} from '@/api/generated/routes/operations';
import { PageSortDirection } from '@/api/page-request';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  waveDecisionsApiService,
  WaveDecisionsQuery,
  WaveDecisionsQuerySort,
  WaveOutcomeDistributionQuery,
  WaveOutcomesQuery
} from '@/api/waves/wave-decisions-api.service';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { waveApiService } from '@/api/waves/wave.api.service';
import { SearchWavesParams } from '@/api/waves/waves.api.db';
import {
  DropVotersStatsParams,
  DropVotersStatsSort,
  LeaderboardParams,
  LeaderboardSort
} from '@/drops/drops.db';
import { Timer } from '@/time';
import * as Joi from 'joi';

const LeaderboardQuerySchema = Joi.object<Omit<LeaderboardParams, 'wave_id'>>({
  page_size: Joi.number().integer().min(1).max(100).default(50),
  page: Joi.number().integer().min(1).default(1),
  curation_id: Joi.string().optional().default(null),
  unvoted_by_me: Joi.boolean().optional().default(false),
  is_additional_action_promised: Joi.boolean()
    .optional()
    .allow(null)
    .default(null),
  price_currency: Joi.string().trim().empty('').optional().default(null),
  min_price: Joi.number().min(0).optional().default(null),
  max_price: Joi.number().min(0).optional().default(null),
  sort_direction: Joi.string()
    .valid(...Object.values(PageSortDirection))
    .default(PageSortDirection.ASC),
  sort: Joi.string()
    .valid(...Object.values(LeaderboardSort))
    .default(LeaderboardSort.RANK)
});

const WavesSearchQuerySchema = Joi.object<SearchWavesParams>({
  name: Joi.string().optional(),
  author: Joi.string().optional(),
  limit: Joi.number().integer().min(1).max(50).default(20),
  serial_no_less_than: Joi.number().integer().min(1).optional(),
  group_id: Joi.string().optional().min(1),
  direct_message: Joi.boolean().truthy('true').falsy('false').optional()
});

const WaveVotersQuerySchema = Joi.object<
  Omit<DropVotersStatsParams, 'wave_id'>
>({
  page_size: Joi.number().integer().min(1).max(100).default(50),
  page: Joi.number().integer().min(1).default(1),
  sort_direction: Joi.string()
    .valid(...Object.values(PageSortDirection))
    .default(PageSortDirection.DESC),
  sort: Joi.string()
    .valid(...Object.values(DropVotersStatsSort))
    .default(DropVotersStatsSort.ABSOLUTE),
  drop_id: Joi.string().optional().default(null)
});

const CurationDropsQuerySchema = Joi.object<{
  page: number;
  page_size: number;
}>({
  page: Joi.number().integer().min(1).optional().default(1),
  page_size: Joi.number().integer().min(1).max(100).optional().default(50)
});

const SearchDropsInWaveQuerySchema = Joi.object<{
  term: string;
  page: number;
  size: number;
}>({
  term: Joi.string().min(1).required(),
  size: Joi.number().integer().min(1).max(100).optional().default(20),
  page: Joi.number().integer().min(1).optional().default(1)
});

const WaveDecisionsQuerySchema = Joi.object<
  Omit<WaveDecisionsQuery, 'wave_id'>
>({
  page_size: Joi.number().integer().min(1).max(2000).default(100),
  page: Joi.number().integer().min(1).default(1),
  is_additional_action_promised: Joi.boolean()
    .optional()
    .allow(null)
    .default(null),
  sort_direction: Joi.string()
    .valid(...Object.values(PageSortDirection))
    .default(PageSortDirection.DESC),
  sort: Joi.string()
    .valid(...Object.values(WaveDecisionsQuerySort))
    .default(WaveDecisionsQuerySort.decision_time)
});

const WaveOutcomesQuerySchema = Joi.object<Omit<WaveOutcomesQuery, 'wave_id'>>({
  page_size: Joi.number().integer().min(1).max(2000).default(100),
  page: Joi.number().integer().min(1).default(1),
  sort_direction: Joi.string()
    .valid(...Object.values(PageSortDirection))
    .default(PageSortDirection.DESC)
});

const WaveOutcomeDistributionQuerySchema = Joi.object<
  Omit<WaveOutcomeDistributionQuery, 'wave_id'>
>({
  page_size: Joi.number().integer().min(1).max(2000).default(100),
  page: Joi.number().integer().min(1).default(1),
  sort_direction: Joi.string()
    .valid(...Object.values(PageSortDirection))
    .default(PageSortDirection.DESC),
  outcome_index: Joi.number().required().integer().min(1)
});

export async function handleGetWaveLeaderboard(
  req: GetWaveLeaderboardRequest
): Promise<GetWaveLeaderboardResponse> {
  const { id } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req);
  const params: LeaderboardParams = {
    wave_id: id,
    ...getValidatedByJoiOrThrow(req.query, LeaderboardQuerySchema)
  };
  return dropsService.findLeaderboard(
    {
      ...params
    },
    {
      authenticationContext,
      timer
    }
  );
}

export async function handleListWaveCurationDrops(
  req: ListWaveCurationDropsRequest
): Promise<ListWaveCurationDropsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const { page, page_size } = getValidatedByJoiOrThrow(
    req.query,
    CurationDropsQuerySchema
  );
  return dropsService.findWaveCurationDrops(
    {
      wave_id: req.params.id,
      curation_id: req.params.curation_id,
      page,
      page_size
    },
    { authenticationContext, timer }
  );
}

export async function handleSearchDropsInWave(
  req: SearchDropsInWaveRequest
): Promise<SearchDropsInWaveResponse> {
  const { waveId } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req);
  const { term, page, size } = getValidatedByJoiOrThrow(
    req.query,
    SearchDropsInWaveQuerySchema
  );
  return dropsService.searchDropsContainingPhraseInWave(
    { term, page, size, wave_id: waveId },
    {
      authenticationContext,
      timer
    }
  );
}

export async function handleGetWaveDecisions(
  req: GetWaveDecisionsRequest
): Promise<GetWaveDecisionsResponse> {
  const { id } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const params: WaveDecisionsQuery = {
    wave_id: id,
    ...getValidatedByJoiOrThrow(req.query, WaveDecisionsQuerySchema)
  };
  return waveDecisionsApiService.searchConcludedWaveDecisions(params, {
    authenticationContext,
    timer
  });
}

export async function handleGetWaveOutcomes(
  req: GetWaveOutcomesRequest
): Promise<GetWaveOutcomesResponse> {
  const { waveId } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const params: WaveOutcomesQuery = {
    wave_id: waveId,
    ...getValidatedByJoiOrThrow(req.query, WaveOutcomesQuerySchema)
  };
  return waveDecisionsApiService.getOutcomes(params, {
    authenticationContext,
    timer
  });
}

export async function handleGetWaveOutcomeDistribution(
  req: GetWaveOutcomeDistributionRequest
): Promise<GetWaveOutcomeDistributionResponse> {
  const { waveId } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const params: WaveOutcomeDistributionQuery = {
    wave_id: waveId,
    ...getValidatedByJoiOrThrow(
      { ...req.query, outcome_index: req.params.outcomeIndex },
      WaveOutcomeDistributionQuerySchema
    )
  };
  return waveDecisionsApiService.getOutcomeDistribution(params, {
    authenticationContext,
    timer
  });
}

async function validateWavesSearchParams(
  req: GetWavesRequest
): Promise<SearchWavesParams> {
  const validatedRequest = getValidatedByJoiOrThrow(
    req.query,
    WavesSearchQuerySchema
  );
  if (validatedRequest.author) {
    const authorId = await identityFetcher.getProfileIdByIdentityKeyOrThrow(
      { identityKey: validatedRequest.author },
      { timer: Timer.getFromRequest(req) }
    );
    return {
      ...validatedRequest,
      author: authorId
    };
  }
  return validatedRequest;
}

export async function handleGetWaves(
  req: GetWavesRequest
): Promise<GetWavesResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const params = await validateWavesSearchParams(req);
  return waveApiService.searchWaves(params, {
    authenticationContext,
    timer
  });
}

export async function handleGetWaveVotersInfo(
  req: GetWaveVotersInfoRequest
): Promise<GetWaveVotersInfoResponse> {
  const { id } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req);
  const params: DropVotersStatsParams = {
    wave_id: id,
    ...getValidatedByJoiOrThrow(req.query, WaveVotersQuerySchema)
  };
  return dropsService.findVotersInfo(params, {
    authenticationContext,
    timer
  });
}
