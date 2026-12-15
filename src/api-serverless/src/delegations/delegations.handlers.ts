import { getPage, getPageSize, nextPageUrl } from '@/api/api-helpers';
import type {
  GetDelegationsRequest,
  GetDelegationsResponse,
  GetWalletDelegationsRequest,
  GetWalletDelegationsResponse
} from '@/api/generated/routes/operations';
import { fetchDelegations, fetchDelegationsByUseCase } from '@/db-api';

export async function handleGetDelegations(
  req: GetDelegationsRequest
): Promise<GetDelegationsResponse> {
  const useCases = req.query.use_case;
  const collections = req.query.collection;
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const showExpired = !!(
    req.query.show_expired && String(req.query.show_expired) == 'true'
  );
  // The raw query values go to the query builder unchanged, as before.
  const result = await fetchDelegationsByUseCase(
    collections as unknown as string,
    useCases as unknown as string,
    showExpired,
    pageSize,
    page
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetWalletDelegations(
  req: GetWalletDelegationsRequest
): Promise<GetWalletDelegationsResponse> {
  const wallet = req.params.wallet;
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const result = await fetchDelegations(wallet, pageSize, page);
  result.next = nextPageUrl(req, result.next);
  return result;
}
