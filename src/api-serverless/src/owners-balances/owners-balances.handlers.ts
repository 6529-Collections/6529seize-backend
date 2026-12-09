import { nextPageUrl, resolveSortDirection } from '@/api/api-helpers';
import type {
  GetMemesOwnerBalanceByConsolidationKeyRequest,
  GetMemesOwnerBalanceByConsolidationKeyResponse,
  GetMemesOwnerBalanceByWalletRequest,
  GetMemesOwnerBalanceByWalletResponse,
  GetOwnerBalanceByConsolidationKeyRequest,
  GetOwnerBalanceByConsolidationKeyResponse,
  GetOwnerBalanceByWalletRequest,
  GetOwnerBalanceByWalletResponse,
  GetOwnerBalancesRequest,
  GetOwnerBalancesResponse
} from '@/api/generated/routes/operations';
import {
  fetchAllOwnerBalances,
  fetchMemesOwnerBalancesForConsolidationKey,
  fetchMemesOwnerBalancesForWallet,
  fetchOwnerBalancesForConsolidationKey,
  fetchOwnerBalancesForWallet
} from '@/api/owners-balances/api.owners-balances.db';
import { DEFAULT_PAGE_SIZE } from '@/api/page-request';
import { NotFoundException } from '@/exceptions';

/**
 * ORDER BY gets a keyword, never the caller's string. resolveSortDirection
 * already accepts only asc or desc, in any case, so the order is unchanged.
 */
function sortKeyword(direction: unknown): 'ASC' | 'DESC' {
  return resolveSortDirection(direction).toUpperCase() === 'ASC'
    ? 'ASC'
    : 'DESC';
}

export async function handleGetOwnerBalances(
  req: GetOwnerBalancesRequest
): Promise<GetOwnerBalancesResponse> {
  const page = req.query.page ?? 1;
  const pageSize = req.query.page_size ?? DEFAULT_PAGE_SIZE;
  const sortDir = sortKeyword(req.query.sort_direction);
  const result = await fetchAllOwnerBalances(page, pageSize, sortDir);
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetOwnerBalanceByConsolidationKey(
  req: GetOwnerBalanceByConsolidationKeyRequest
): Promise<GetOwnerBalanceByConsolidationKeyResponse> {
  const consolidationKey = req.params.consolidation_key;
  const result = await fetchOwnerBalancesForConsolidationKey(consolidationKey);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Consolidation Owner Balance for ${consolidationKey} not found`
  );
}

export async function handleGetMemesOwnerBalanceByConsolidationKey(
  req: GetMemesOwnerBalanceByConsolidationKeyRequest
): Promise<GetMemesOwnerBalanceByConsolidationKeyResponse> {
  const consolidationKey = req.params.consolidation_key;
  const result =
    await fetchMemesOwnerBalancesForConsolidationKey(consolidationKey);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Consolidation Memes Owner Balance for ${consolidationKey} not found`
  );
}

export async function handleGetOwnerBalanceByWallet(
  req: GetOwnerBalanceByWalletRequest
): Promise<GetOwnerBalanceByWalletResponse> {
  const wallet = req.params.wallet;
  const result = await fetchOwnerBalancesForWallet(wallet);
  if (result) {
    return result;
  }
  throw new NotFoundException(`Wallet Owner Balance for ${wallet} not found`);
}

export async function handleGetMemesOwnerBalanceByWallet(
  req: GetMemesOwnerBalanceByWalletRequest
): Promise<GetMemesOwnerBalanceByWalletResponse> {
  const wallet = req.params.wallet;
  const result = await fetchMemesOwnerBalancesForWallet(wallet);
  if (result) {
    return result;
  }
  throw new NotFoundException(
    `Wallet Memes Owner Balance for ${wallet} not found`
  );
}
