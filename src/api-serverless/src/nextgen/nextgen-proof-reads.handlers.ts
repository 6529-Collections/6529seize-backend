import type { Response } from 'express';
import {
  ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
  CONTENT_TYPE_HEADER,
  corsOptions,
  JSON_HEADER_VALUE
} from '@/api/api-constants';
import type {
  GetNextgenBurnProofRequest,
  GetNextgenBurnProofResponse,
  GetNextgenWalletProofsRequest,
  GetNextgenWalletProofsResponse
} from '@/api/generated/routes/operations';
import * as db from '@/api/nextgen/nextgen.db-api';
import { numbers } from '@/numbers';

/**
 * How the NextGen allowlist reads have always answered: the JSON text ended
 * with `res.end`, with the content type and the CORS origin set by hand.
 */
export function endWithJson(res: Response, result: unknown) {
  res.setHeader(CONTENT_TYPE_HEADER, JSON_HEADER_VALUE);
  res.setHeader(
    ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
    corsOptions.origin as string
  );
  res.end(JSON.stringify(result));
}

export async function handleGetNextgenWalletProofs(
  req: GetNextgenWalletProofsRequest,
  res: Response<GetNextgenWalletProofsResponse>
): Promise<void> {
  const merkleRoot = req.params.merkle_root;
  const address = req.params.address;

  const result = await db.fetchNextGenAllowlist(merkleRoot, address);
  endWithJson(res, result);
}

export async function handleGetNextgenBurnProof(
  req: GetNextgenBurnProofRequest,
  res: Response<GetNextgenBurnProofResponse>
): Promise<void> {
  const merkleRoot = req.params.merkle_root;
  const tokenId = numbers.parseIntOrNull(
    req.params.tokenId as unknown as string
  );

  if (tokenId === null) {
    // The 400 body is an empty object, not the 200 shape.
    (res as Response).status(400).send({});
    return;
  }

  const result = await db.fetchNextGenBurnAllowlist(merkleRoot, tokenId);
  endWithJson(res, result);
}
