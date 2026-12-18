import type { Response } from 'express';
import {
  getPage,
  getPageSize,
  nextPageUrl,
  returnCSVResult
} from '@/api/api-helpers';
import {
  type CollectionReportQuery,
  parseCollectionReportQuery
} from '@/api/collection-report-query';
import type { ApiCollectionRoyaltyRow } from '@/api/generated/models/ApiCollectionRoyaltyRow';
import type {
  GetCollectionRoyaltiesRequest,
  GetCollectionRoyaltiesResponse,
  GetRoyaltiesUploadsRequest,
  GetRoyaltiesUploadsResponse
} from '@/api/generated/routes/operations';
import { fetchRoyalties } from '@/api/royalties/royalties.db';
import { fetchRoyaltiesUploads } from '@/db-api';
import { Logger } from '@/logging';

const logger = Logger.get('ROYALTIES_API');

export async function handleGetRoyaltiesUploads(
  req: GetRoyaltiesUploadsRequest
): Promise<GetRoyaltiesUploadsResponse> {
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const result = await fetchRoyaltiesUploads(pageSize, page);
  result.next = nextPageUrl(req, result.next);
  return result;
}

/**
 * GET /royalties/collection/:collection_type: JSON rows, CSV with
 * `download`, or a text `Not found` 404 for another collection. Raw mode,
 * because the handler picks the body's format and sends the 404 itself; the
 * body is the hand-wired route's, unchanged. The query goes to the report
 * parser as Express parsed it (validation works on a copy).
 */
export async function handleGetCollectionRoyalties(
  req: GetCollectionRoyaltiesRequest,
  res: Response<GetCollectionRoyaltiesResponse>
): Promise<void> {
  const collectionType = req.params.collection_type;
  if (collectionType === 'memes' || collectionType === 'memelab') {
    const query = parseCollectionReportQuery({ ...req.query });
    await returnRoyalties(collectionType, query, res);
  } else {
    res.status(404).send('Not found');
  }
}

async function returnRoyalties(
  type: 'memes' | 'memelab',
  query: CollectionReportQuery,
  res: Response
) {
  const fromDate = query.from_date as string;
  const toDate = query.to_date as string;
  const results = await fetchRoyalties(
    type,
    query.primary,
    query.artist as string,
    fromDate,
    toDate,
    query.from_block,
    query.to_block
  );
  logger.info(
    `[${type.toUpperCase()} FROM_DATE ${fromDate} TO_DATE ${toDate} - Fetched ${
      results.length
    }`
  );

  if (query.download) {
    results.forEach(
      (r: Partial<ApiCollectionRoyaltyRow>) => delete r.thumbnail
    );
    return await returnCSVResult(`royalties_${type}`, results, res);
  }
  return res.json(results);
}
