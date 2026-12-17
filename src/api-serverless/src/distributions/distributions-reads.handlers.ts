import * as Joi from 'joi';
import { DISTRIBUTION_PAGE_SIZE } from '@/api/api-constants';
import { getPage, getPageSize, nextPageUrl } from '@/api/api-helpers';
import type { DistributionFilters } from '@/api/distributions/api.distributions.db';
import {
  fetchDistributionOverview,
  fetchDistributionPhases,
  fetchDistributions
} from '@/api/distributions/api.distributions.db';
import type {
  GetDistributionOverviewRequest,
  GetDistributionOverviewResponse,
  GetDistributionPhasesRequest,
  GetDistributionPhasesResponse,
  GetDistributionsRequest,
  GetDistributionsResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { ExactErrorResponseException } from '@/exceptions';
import { numbers } from '@/numbers';

interface DistributionQueryParams {
  search?: string;
  card_id?: string;
  contract?: string;
  wallet?: string;
  phase?: string;
  minted?: boolean;
  page?: string;
  page_size?: string;
}

const DistributionQuerySchema = Joi.object<DistributionQueryParams>({
  search: Joi.string().allow('').optional(),
  card_id: Joi.string().allow('').optional(),
  contract: Joi.string().allow('').optional(),
  wallet: Joi.string().allow('').optional(),
  phase: Joi.string().allow('').optional(),
  minted: Joi.alternatives()
    .try(
      Joi.boolean().strict(),
      Joi.string().valid('true', 'false', '1', '0'),
      Joi.number().valid(1, 0)
    )
    .empty('')
    .custom((value: boolean | string | number) => {
      return value === true || value === 'true' || value === '1' || value === 1;
    })
    .optional(),
  page: Joi.string().allow('').optional(),
  page_size: Joi.string().allow('').optional()
}).unknown(false);

export async function handleGetDistributionPhases(
  req: GetDistributionPhasesRequest
): Promise<GetDistributionPhasesResponse> {
  const contract = req.params.contract;
  // Express passes the path value as a string, as before.
  const nftId = req.params.nft_id;

  const result = await fetchDistributionPhases(contract, nftId);
  result.next = nextPageUrl(req, result.next);
  return result as unknown as GetDistributionPhasesResponse;
}

export async function handleGetDistributions(
  req: GetDistributionsRequest
): Promise<GetDistributionsResponse> {
  const query = getValidatedByJoiOrThrow(req.query, DistributionQuerySchema);

  const pageSize = getPageSize(req, DISTRIBUTION_PAGE_SIZE);
  const page = getPage(req);

  const distributionFilters: DistributionFilters = {
    search: query.search,
    cards: query.card_id,
    contracts: query.contract,
    wallets: query.wallet,
    phases: query.phase,
    minted: query.minted
  };

  const result = await fetchDistributions(distributionFilters, pageSize, page);
  result.next = nextPageUrl(req, result.next);
  return result as unknown as GetDistributionsResponse;
}

export async function handleGetDistributionOverview(
  req: GetDistributionOverviewRequest
): Promise<GetDistributionOverviewResponse> {
  const contract = req.params.contract;
  const cardId = numbers.parseIntOrNull(req.params.id as unknown as string);

  if (cardId === null) {
    throw new ExactErrorResponseException(400, {
      success: false,
      error: 'Invalid id parameter'
    });
  }

  const overview = await fetchDistributionOverview(contract, cardId);
  return overview as unknown as GetDistributionOverviewResponse;
}
