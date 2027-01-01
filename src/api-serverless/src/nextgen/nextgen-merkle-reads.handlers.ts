import type { Response } from 'express';
import { DISTRIBUTION_PAGE_SIZE } from '@/api/api-constants';
import { getPage, getPageSize } from '@/api/api-helpers';
import type {
  GetNextgenAllowlistByMerkleRootRequest,
  GetNextgenAllowlistByMerkleRootResponse,
  GetNextgenAllowlistRequest,
  GetNextgenAllowlistResponse,
  GetNextgenMerkleRootRequest,
  GetNextgenMerkleRootResponse
} from '@/api/generated/routes/operations';
import { endWithJson } from '@/api/nextgen/nextgen-proof-reads.handlers';
import * as db from '@/api/nextgen/nextgen.db-api';
import { numbers } from '@/numbers';

export async function handleGetNextgenMerkleRoot(
  req: GetNextgenMerkleRootRequest,
  res: Response<GetNextgenMerkleRootResponse>
): Promise<void> {
  const merkleRoot = req.params.merkle_root;

  const result = await db.fetchNextGenAllowlistCollection(merkleRoot);
  if (result) {
    result.merkle_tree = JSON.parse(result.merkle_tree);
  }
  endWithJson(res, result ?? null);
}

/**
 * The two allowlist reads were one route, `/:collection_id/allowlist_merkle/:merkle_root?`;
 * without a root the lookup gets `undefined`, as it did there.
 */
async function answerAllowlist(
  req: GetNextgenAllowlistRequest | GetNextgenAllowlistByMerkleRootRequest,
  res: Response,
  merkleRoot: string | undefined
): Promise<void> {
  const id = numbers.parseIntOrNull(
    req.params.collection_id as unknown as string
  );
  if (id === null) {
    // The 404 body is an empty object, not the 200 shape.
    res.status(404).send({});
    return;
  }

  // Passed on as Express parsed it (absent, text or repeated), as before.
  const addresses = req.query.address as string;

  const pageSize = getPageSize(req, DISTRIBUTION_PAGE_SIZE);
  const page = getPage(req);

  const result = await db.fetchNextGenAllowlistByPhase(
    id,
    addresses,
    merkleRoot,
    pageSize,
    page
  );
  endWithJson(res, result);
}

export async function handleGetNextgenAllowlist(
  req: GetNextgenAllowlistRequest,
  res: Response<GetNextgenAllowlistResponse>
): Promise<void> {
  await answerAllowlist(req, res as Response, undefined);
}

export async function handleGetNextgenAllowlistByMerkleRoot(
  req: GetNextgenAllowlistByMerkleRootRequest,
  res: Response<GetNextgenAllowlistByMerkleRootResponse>
): Promise<void> {
  await answerAllowlist(req, res as Response, req.params.merkle_root);
}
