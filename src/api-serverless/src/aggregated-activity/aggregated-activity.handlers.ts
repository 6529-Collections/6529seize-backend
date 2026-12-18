import type {
  GetAggregatedActivityByConsolidationKeyRequest,
  GetAggregatedActivityByConsolidationKeyResponse,
  GetAggregatedActivityByWalletRequest,
  GetAggregatedActivityByWalletResponse,
  GetMemesAggregatedActivityByConsolidationKeyRequest,
  GetMemesAggregatedActivityByConsolidationKeyResponse,
  GetMemesAggregatedActivityByWalletRequest,
  GetMemesAggregatedActivityByWalletResponse
} from '@/api/generated/routes/operations';
import {
  fetchAggregatedActivityForConsolidationKey,
  fetchAggregatedActivityForWallet,
  fetchMemesAggregatedActivityForConsolidationKey,
  fetchMemesAggregatedActivityForWallet
} from '@/api/aggregated-activity/api.aggregated-activity.db';
import { NotFoundException } from '@/exceptions';

export async function handleGetAggregatedActivityByConsolidationKey(
  req: GetAggregatedActivityByConsolidationKeyRequest
): Promise<GetAggregatedActivityByConsolidationKeyResponse> {
  const consolidationKey = req.params.consolidation_key;

  const result =
    await fetchAggregatedActivityForConsolidationKey(consolidationKey);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Consolidated Aggregated activity for ${consolidationKey} not found`
  );
}

export async function handleGetMemesAggregatedActivityByConsolidationKey(
  req: GetMemesAggregatedActivityByConsolidationKeyRequest
): Promise<GetMemesAggregatedActivityByConsolidationKeyResponse> {
  const consolidationKey = req.params.consolidation_key;
  const result =
    await fetchMemesAggregatedActivityForConsolidationKey(consolidationKey);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Consolidated Memes Aggregated activity for ${consolidationKey} not found`
  );
}

export async function handleGetAggregatedActivityByWallet(
  req: GetAggregatedActivityByWalletRequest
): Promise<GetAggregatedActivityByWalletResponse> {
  const wallet = req.params.wallet;

  const result = await fetchAggregatedActivityForWallet(wallet);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Wallet Aggregated activity for ${wallet} not found`
  );
}

export async function handleGetMemesAggregatedActivityByWallet(
  req: GetMemesAggregatedActivityByWalletRequest
): Promise<GetMemesAggregatedActivityByWalletResponse> {
  const wallet = req.params.wallet;

  const result = await fetchMemesAggregatedActivityForWallet(wallet);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Wallet Memes Aggregated activity for ${wallet} not found`
  );
}
