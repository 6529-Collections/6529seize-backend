import { Response } from 'express';
import * as Joi from 'joi';
import { fetchEns } from '@/db-api';
import { fetchAirdropAddressForConsolidationKey } from '@/delegationsLoop/db.delegations';
import { getPage, getPageSize, returnCSVResult } from '@/api/api-helpers';
import {
  DownloadRedeemedMemeSubscriptionCountsRequest,
  GetAirdropAddressRequest,
  GetAirdropAddressResponse,
  GetFinalSubscriptionRequest,
  GetFinalSubscriptionResponse,
  GetFinalSubscriptionsByPhaseRequest,
  GetFinalSubscriptionsByPhaseResponse,
  GetMemeSubscriptionCountRequest,
  GetMemeSubscriptionCountResponse,
  GetRedeemedMemeSubscriptionCountsRequest,
  GetRedeemedMemeSubscriptionCountsResponse,
  GetRedeemedSubscriptionsRequest,
  GetRedeemedSubscriptionsResponse,
  GetSubscriptionDetailsRequest,
  GetSubscriptionDetailsResponse,
  GetSubscriptionLogsRequest,
  GetSubscriptionLogsResponse,
  GetSubscriptionTopUpsRequest,
  GetSubscriptionTopUpsResponse,
  GetSubscriptionUploadsRequest,
  GetSubscriptionUploadsResponse,
  GetUpcomingMemeSubscriptionCountsRequest,
  GetUpcomingMemeSubscriptionCountsResponse,
  GetUpcomingMemeSubscriptionStatusRequest,
  GetUpcomingMemeSubscriptionStatusResponse,
  GetUpcomingMemeSubscriptionsRequest,
  GetUpcomingMemeSubscriptionsResponse
} from '@/api/generated/routes/operations';
import {
  fetchDetailsForConsolidationKey,
  fetchFinalSubscription,
  fetchFinalSubscriptionsByPhase,
  fetchLogsForConsolidationKey,
  fetchMemeSubscriptionCount,
  fetchPastMemeSubscriptionCounts,
  fetchRedeemedMemeSubscriptionCountsDownload,
  fetchRedeemedSubscriptionsForConsolidationKey,
  fetchSubscriptionUploads,
  fetchTopUpsForConsolidationKey,
  fetchUpcomingMemeSubscriptionCounts,
  fetchUpcomingMemeSubscriptionStatusForConsolidationKey,
  fetchUpcomingMemeSubscriptions
} from '@/api/subscriptions/api.subscriptions.db';
import { resolveUpcomingCardCount } from '@/api/subscriptions/subscription-request-validation';
import { sendText } from '@/api/raw-route-answers';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { BadRequestException } from '@/exceptions';
import { numbers } from '@/numbers';
import { subscriptionReadScope } from '@/subscriptions-identity/identity/subscription-tables';
import { Timer } from '@/time';

/** Path and query values as Express parsed them: validation works on a copy. */
interface RawPathParams {
  token_id?: string;
  meme_id?: string;
}

interface RawQuery {
  card_count?: string;
  szn?: string;
  contract?: string;
}

function normalizeFinalSubscriptionPhaseName(phaseName: string): string {
  const trimmedPhaseName = phaseName.trim();
  const compactPhaseName = trimmedPhaseName.toLowerCase().replace(/\s+/g, '');

  switch (compactPhaseName) {
    case 'phase0':
      return 'Phase 0';
    case 'phase1':
      return 'Phase 1';
    case 'phase2':
      return 'Phase 2';
    case 'public':
    case 'publicphase':
      return 'Public';
    default:
      return trimmedPhaseName;
  }
}

const redeemedMemeSubscriptionCountsDownloadQuerySchema = Joi.object<{
  szn?: number;
}>({
  szn: Joi.number().integer().min(1).optional()
});

export async function handleGetUpcomingMemeSubscriptionCounts(
  req: GetUpcomingMemeSubscriptionCountsRequest
): Promise<GetUpcomingMemeSubscriptionCountsResponse> {
  const query = req.query as unknown as RawQuery;
  const cardCount = resolveUpcomingCardCount(query.card_count);
  const result = await fetchUpcomingMemeSubscriptionCounts(cardCount);
  return result;
}

export async function handleGetMemeSubscriptionCount(
  req: GetMemeSubscriptionCountRequest
): Promise<GetMemeSubscriptionCountResponse> {
  const params = req.params as unknown as RawPathParams;
  const tokenId = numbers.parseIntOrNull(params.token_id);
  if (tokenId === null || tokenId < 1) {
    throw new BadRequestException('Invalid token ID');
  }

  const result = await fetchMemeSubscriptionCount(tokenId);
  return result;
}

export async function handleDownloadRedeemedMemeSubscriptionCounts(
  req: DownloadRedeemedMemeSubscriptionCountsRequest,
  res: Response<string>
): Promise<void> {
  const query = req.query as unknown as RawQuery;
  const timer = Timer.getFromRequest(req);
  timer.start('validate_redeemed_meme_subscription_counts_download');
  const rawSzn = query.szn;
  const parsedSzn = numbers.parseIntOrNull(rawSzn);
  if (
    rawSzn !== undefined &&
    rawSzn !== null &&
    rawSzn !== '' &&
    parsedSzn === null
  ) {
    throw new BadRequestException(`Invalid szn: ${rawSzn}`);
  }
  const params = getValidatedByJoiOrThrow(
    {
      szn: parsedSzn ?? undefined
    },
    redeemedMemeSubscriptionCountsDownloadQuerySchema
  );
  timer.stop('validate_redeemed_meme_subscription_counts_download');

  timer.start('fetch_redeemed_meme_subscription_counts_download');
  const result = await fetchRedeemedMemeSubscriptionCountsDownload(params.szn);
  timer.stop('fetch_redeemed_meme_subscription_counts_download');

  await returnCSVResult(
    params.szn
      ? `redeemed-memes-counts-szn-${params.szn}`
      : `redeemed-memes-counts`,
    result,
    res
  );
}

export async function handleGetRedeemedMemeSubscriptionCounts(
  req: GetRedeemedMemeSubscriptionCountsRequest
): Promise<GetRedeemedMemeSubscriptionCountsResponse> {
  const pageSize = getPageSize(req, 20);
  const page = getPage(req);

  const result = await fetchPastMemeSubscriptionCounts(pageSize, page);
  return result;
}

export async function handleGetSubscriptionUploads(
  req: GetSubscriptionUploadsRequest
): Promise<GetSubscriptionUploadsResponse> {
  const query = req.query as unknown as RawQuery;
  const contract = query.contract;
  if (!contract) {
    throw new BadRequestException('Contract is required');
  }
  const pageSize = getPageSize(req, 20);
  const page = getPage(req);

  const result = await fetchSubscriptionUploads(contract, pageSize, page);
  return result;
}

export async function handleGetUpcomingMemeSubscriptionStatus(
  req: GetUpcomingMemeSubscriptionStatusRequest,
  res: Response<GetUpcomingMemeSubscriptionStatusResponse>
): Promise<void> {
  const params = req.params as unknown as RawPathParams;
  const memeId = numbers.parseIntOrNull(params.meme_id);
  if (memeId === null || memeId < 1) {
    sendText(res, 400, 'Invalid meme ID');
    return;
  }

  const consolidationKey = req.params.consolidation_key.toLowerCase();
  const result = await fetchUpcomingMemeSubscriptionStatusForConsolidationKey(
    consolidationKey,
    memeId
  );
  res.json(result);
}

export async function handleGetFinalSubscriptionsByPhase(
  req: GetFinalSubscriptionsByPhaseRequest,
  res: Response<GetFinalSubscriptionsByPhaseResponse>
): Promise<void> {
  const params = req.params as unknown as RawPathParams;
  const contract = req.params.contract;
  const tokenId = numbers.parseIntOrNull(params.token_id);
  if (tokenId === null) {
    sendText(res, 400, 'Invalid token ID');
    return;
  }

  const phaseName = normalizeFinalSubscriptionPhaseName(req.params.phase_name);
  const results = await fetchFinalSubscriptionsByPhase(
    contract,
    tokenId,
    phaseName
  );
  res.json(results);
}

export async function handleGetFinalSubscription(
  req: GetFinalSubscriptionRequest,
  res: Response<GetFinalSubscriptionResponse>
): Promise<void> {
  const params = req.params as unknown as RawPathParams;
  const consolidationKey = req.params.consolidation_key.toLowerCase();
  const contract = req.params.contract;
  const tokenId = numbers.parseIntOrNull(params.token_id);
  if (tokenId === null) {
    sendText(res, 400, 'Invalid token ID');
    return;
  }

  const result = await fetchFinalSubscription(
    consolidationKey,
    contract,
    tokenId
  );
  if (result) {
    res.json(result);
  } else {
    sendText(res, 404, 'Not found');
  }
}

export async function handleGetSubscriptionDetails(
  req: GetSubscriptionDetailsRequest,
  res: Response<GetSubscriptionDetailsResponse>
): Promise<void> {
  const consolidationKey = req.params.consolidation_key.toLowerCase();

  const result = await fetchDetailsForConsolidationKey(consolidationKey);
  if (result) {
    res.json(result);
  } else {
    sendText(res, 404, 'Not found');
  }
}

export async function handleGetSubscriptionTopUps(
  req: GetSubscriptionTopUpsRequest,
  res: Response<GetSubscriptionTopUpsResponse>
): Promise<void> {
  const consolidationKey = req.params.consolidation_key.toLowerCase();
  const pageSize = getPageSize(req, 20);
  const page = getPage(req);

  const result = await fetchTopUpsForConsolidationKey(
    consolidationKey,
    pageSize,
    page
  );
  if (result) {
    res.json(result);
  } else {
    sendText(res, 404, 'Not found');
  }
}

export async function handleGetUpcomingMemeSubscriptions(
  req: GetUpcomingMemeSubscriptionsRequest
): Promise<GetUpcomingMemeSubscriptionsResponse> {
  const query = req.query as unknown as RawQuery;
  const consolidationKey = req.params.consolidation_key.toLowerCase();
  const cardCount = resolveUpcomingCardCount(query.card_count);

  return await fetchUpcomingMemeSubscriptions(consolidationKey, cardCount);
}

export async function handleGetSubscriptionLogs(
  req: GetSubscriptionLogsRequest,
  res: Response<GetSubscriptionLogsResponse>
): Promise<void> {
  const consolidationKey = req.params.consolidation_key.toLowerCase();
  const pageSize = getPageSize(req, 20);
  const page = getPage(req);

  const result = await fetchLogsForConsolidationKey(
    consolidationKey,
    pageSize,
    page
  );
  if (result) {
    res.json(result);
  } else {
    sendText(res, 404, 'Not found');
  }
}

export async function handleGetRedeemedSubscriptions(
  req: GetRedeemedSubscriptionsRequest,
  res: Response<GetRedeemedSubscriptionsResponse>
): Promise<void> {
  const consolidationKey = req.params.consolidation_key.toLowerCase();
  const pageSize = getPageSize(req, 20);
  const page = getPage(req);

  const result = await fetchRedeemedSubscriptionsForConsolidationKey(
    consolidationKey,
    pageSize,
    page
  );
  if (result) {
    res.json(result);
  } else {
    sendText(res, 404, 'Not found');
  }
}

export async function handleGetAirdropAddress(
  req: GetAirdropAddressRequest
): Promise<GetAirdropAddressResponse> {
  const consolidationKey = req.params.consolidation_key.toLowerCase();
  // After the identity switch the key may be a principal id; the airdrop
  // rule still reads the identity's consolidation key.
  const scope = await subscriptionReadScope(consolidationKey);
  const result = await fetchAirdropAddressForConsolidationKey(
    scope.consolidationKey
  );
  const ensTdhWallet = await fetchEns(result.tdh_wallet);
  const ensAirdrop = await fetchEns(result.airdrop_address);
  return {
    tdh_wallet: {
      address: result.tdh_wallet,
      ens: ensTdhWallet[0]?.display ?? ''
    },
    airdrop_address: {
      address: result.airdrop_address,
      ens: ensAirdrop[0]?.display ?? ''
    }
  };
}
