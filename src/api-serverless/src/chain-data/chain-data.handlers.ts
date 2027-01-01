import * as Joi from 'joi';
import { DEFAULT_PAGE_SIZE, DISTRIBUTION_PAGE_SIZE } from '@/api/api-constants';
import { TRANSACTION_FILTERS } from '@/api/api-filters';
import {
  getPage,
  getPageSize,
  nextPageUrl,
  transformPaginatedResponse
} from '@/api/api-helpers';
import { ApiUploadItem } from '@/api/generated/models/ApiUploadItem';
import type {
  GetBlocksRequest,
  GetBlocksResponse,
  GetConsolidatedUploadsRequest,
  GetConsolidatedUploadsResponse,
  GetConsolidationsForWalletRequest,
  GetConsolidationsForWalletResponse,
  GetConsolidationsRequest,
  GetConsolidationsResponse,
  GetGlobalTdhHistoryRequest,
  GetGlobalTdhHistoryResponse,
  GetMemeLabTransactionsRequest,
  GetMemeLabTransactionsResponse,
  GetRecentTdhHistoryRequest,
  GetRecentTdhHistoryResponse,
  GetRememesUploadsRequest,
  GetRememesUploadsResponse,
  GetSettingsRequest,
  GetSettingsResponse,
  GetTransactionsRequest,
  GetTransactionsResponse,
  GetUploadsRequest,
  GetUploadsResponse
} from '@/api/generated/routes/operations';
import { DEFAULT_MAX_SIZE } from '@/api/page-request';
import { optionalQueryString } from '@/api/query-values';
import { seizeSettings } from '@/api/seize-settings';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import {
  fetchBlocks,
  fetchConsolidatedUploads,
  fetchConsolidations,
  fetchConsolidationsForWallet,
  fetchLabTransactions,
  fetchRecentTDHHistory,
  fetchRememesUploads,
  fetchTDHGlobalHistory,
  fetchTransactions,
  fetchUploads
} from '@/db-api';
import { Upload } from '@/entities/IUpload';

type QueryValues = Record<string, unknown>;

const UploadsQuerySchema = Joi.object({
  page_size: Joi.number()
    .integer()
    .min(1)
    .max(DEFAULT_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE),
  page: Joi.number().integer().min(1).default(1),
  block: Joi.number().integer().min(0).default(0),
  date: Joi.string()
    .optional()
    .pattern(/\d\d\d\d\d\d\d\d/)
});

function toUploadItem(orig: Upload): ApiUploadItem {
  return {
    date: orig.date,
    block: orig.block,
    url: orig.tdh
  };
}

/** The listed filter itself, so the query never gets the caller's string. */
function transactionFilter(filter: unknown): string | null {
  return TRANSACTION_FILTERS.find((it) => it === filter) ?? null;
}

export async function handleGetBlocks(
  req: GetBlocksRequest
): Promise<GetBlocksResponse> {
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const result = transformPaginatedResponse(
    (orig) => ({
      block_number: orig.block_number,
      timestamp: orig.timestamp,
      created_at: orig.created_at!
    }),
    await fetchBlocks(pageSize, page)
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetSettings(
  _req: GetSettingsRequest
): Promise<GetSettingsResponse> {
  return seizeSettings();
}

export async function handleGetUploads(
  req: GetUploadsRequest
): Promise<GetUploadsResponse> {
  const params = getValidatedByJoiOrThrow(req.query, UploadsQuerySchema);
  const result = transformPaginatedResponse(
    toUploadItem,
    await fetchUploads(params.page_size, params.page, params.block, params.date)
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetConsolidatedUploads(
  req: GetConsolidatedUploadsRequest
): Promise<GetConsolidatedUploadsResponse> {
  const params = getValidatedByJoiOrThrow(req.query, UploadsQuerySchema);
  const result = transformPaginatedResponse(
    toUploadItem,
    await fetchConsolidatedUploads(
      params.page_size,
      params.page,
      params.block,
      params.date
    )
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetTransactions(
  req: GetTransactionsRequest
): Promise<GetTransactionsResponse> {
  const pageSize = getPageSize(req);
  const page = getPage(req);
  // Express parses the query; a repeated filter value is an array here.
  const query = req.query as QueryValues;
  const wallets = optionalQueryString(query, 'wallet');
  const contracts = optionalQueryString(query, 'contract');
  const nfts = optionalQueryString(query, 'id');
  const filter = transactionFilter(query.filter);
  const result = await fetchTransactions(
    pageSize,
    page,
    wallets,
    contracts,
    nfts,
    filter
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetMemeLabTransactions(
  req: GetMemeLabTransactionsRequest
): Promise<GetMemeLabTransactionsResponse> {
  const pageSize = getPageSize(req);
  const page = getPage(req);
  // Express parses the query; a repeated filter value is an array here.
  const query = req.query as QueryValues;
  const wallets = optionalQueryString(query, 'wallet');
  const nfts = optionalQueryString(query, 'id');
  const filter = transactionFilter(query.filter);
  const result = await fetchLabTransactions(
    pageSize,
    page,
    wallets,
    nfts,
    filter
  );
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetConsolidationsForWallet(
  req: GetConsolidationsForWalletRequest
): Promise<GetConsolidationsForWalletResponse> {
  // The raw query string: only the literal `true` (loosely compared, as
  // before) asks for the registration rows.
  const raw = (req.query as QueryValues).show_incomplete;

  const showIncomplete = !!(raw && raw == 'true');
  // Both shapes have no next page: next stays null, as before.
  return await fetchConsolidationsForWallet(req.params.wallet, showIncomplete);
}

export async function handleGetConsolidations(
  req: GetConsolidationsRequest
): Promise<GetConsolidationsResponse> {
  const pageSize = getPageSize(req, DEFAULT_MAX_SIZE);
  const page = getPage(req);
  const result = await fetchConsolidations(pageSize, page);
  result.data.forEach((a: any) => {
    a.wallets = JSON.parse(a.wallets);
  });
  result.next = nextPageUrl(req, result.next);
  return result;
}

export async function handleGetRecentTdhHistory(
  req: GetRecentTdhHistoryRequest
): Promise<GetRecentTdhHistoryResponse> {
  return await fetchRecentTDHHistory(req.params.consolidation_key);
}

export async function handleGetGlobalTdhHistory(
  req: GetGlobalTdhHistoryRequest
): Promise<GetGlobalTdhHistoryResponse> {
  const pageSize = getPageSize(req, DISTRIBUTION_PAGE_SIZE);
  const page = getPage(req);
  const result = await fetchTDHGlobalHistory(pageSize, page);
  result.data.forEach((d: any) => {
    const date = new Date(d.date);
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    d.date = `${year}-${month}-${day}`;
  });
  result.next = nextPageUrl(req, result.next);
  // Each row's date is now the YYYY-MM-DD string the model documents.
  return result as unknown as GetGlobalTdhHistoryResponse;
}

export async function handleGetRememesUploads(
  req: GetRememesUploadsRequest
): Promise<GetRememesUploadsResponse> {
  const pageSize = getPageSize(req, DISTRIBUTION_PAGE_SIZE);
  const page = getPage(req);
  const result = await fetchRememesUploads(pageSize, page);
  result.data.forEach((e: any) => {
    e.date = e.created_at;
    delete e.created_at;
  });
  result.next = nextPageUrl(req, result.next);
  return result;
}
