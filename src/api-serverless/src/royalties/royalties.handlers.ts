import { getPage, getPageSize, nextPageUrl } from '@/api/api-helpers';
import type {
  GetRoyaltiesUploadsRequest,
  GetRoyaltiesUploadsResponse
} from '@/api/generated/routes/operations';
import { fetchRoyaltiesUploads } from '@/db-api';

export async function handleGetRoyaltiesUploads(
  req: GetRoyaltiesUploadsRequest
): Promise<GetRoyaltiesUploadsResponse> {
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const result = await fetchRoyaltiesUploads(pageSize, page);
  result.next = nextPageUrl(req, result.next);
  return result;
}
