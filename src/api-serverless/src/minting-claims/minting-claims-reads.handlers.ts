import { Response } from 'express';
import * as Joi from 'joi';
import { getAuthenticatedWalletOrNull } from '@/api/auth/auth';
import type { ApiMintingClaimsPhaseTotalItem } from '@/api/generated/models/ApiMintingClaimsPhaseTotalItem';
import type { MintingClaimsPageResponse } from '@/api/generated/models/MintingClaimsPageResponse';
import type { MintingClaimsProofsResponse } from '@/api/generated/models/MintingClaimsProofsResponse';
import type { MintingClaimsRootItem } from '@/api/generated/models/MintingClaimsRootItem';
import {
  GetMintingClaimActionTypesRequest,
  GetMintingClaimActionTypesResponse,
  GetMintingClaimActionsRequest,
  GetMintingClaimActionsResponse,
  GetMintingClaimByIdRequest,
  GetMintingClaimByIdResponse,
  GetMintingClaimsAirdropsRequest,
  GetMintingClaimsAirdropsResponse,
  GetMintingClaimsAllowlistsRequest,
  GetMintingClaimsAllowlistsResponse,
  GetMintingClaimsProofsRequest,
  GetMintingClaimsProofsResponse,
  GetMintingClaimsRequest,
  GetMintingClaimsResponse,
  GetMintingClaimsRootsRequest,
  GetMintingClaimsRootsResponse
} from '@/api/generated/routes/operations';
import {
  doesMintingMerkleRootExistForCard,
  fetchMintingAirdrops,
  fetchMintingAllowlists,
  fetchMintingClaimByClaimId,
  fetchMintingClaimsPage,
  fetchMintingClaimsTotalCount,
  fetchMintingMerkleProofs,
  fetchMintingMerkleRoots
} from '@/api/minting-claims/api.minting-claims.db';
import { rowToMintingClaim } from '@/api/minting-claims/api.minting-claims.mappers';
import {
  getMintingClaimActionTypesResponse,
  getMintingClaimActionsResponse,
  getSupportedMintingClaimActionTypesOrThrow
} from '@/api/minting-claims/minting-claim-actions.api.service';
import { assertMintingClaimActionAccess } from '@/api/minting-claims/minting-claim-actions.authorization';
import {
  assertMintingClaimExists,
  parseClaimIdOrThrow
} from '@/api/minting-claims/minting-claim-actions.route-helpers';
import { isDistributionAdmin } from '@/api/minting-claims/minting-claims-access';
import {
  ContractCardParamsSchema,
  ContractClaimParamsSchema,
  ContractOnlyParamsSchema,
  ProofsPathParamsSchema
} from '@/api/minting-claims/minting-claims.validation';
import { sendJsonError } from '@/api/raw-route-answers';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { findDropForgePolicy } from '@/drop-forge/drop-forge.policy';
import { ForbiddenException } from '@/exceptions';
import { numbers } from '@/numbers';
import { equalIgnoreCase } from '@/strings';
import { Timer } from '@/time';

/** The query as Express parsed it: validation works on a copy. */
interface ClaimsListRawQuery {
  page?: string;
  page_size?: string;
}

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 20;

const ClaimsListQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  page_size: Joi.number()
    .integer()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE)
});

export async function handleGetMintingClaims(
  req: GetMintingClaimsRequest
): Promise<GetMintingClaimsResponse> {
  if (!isDistributionAdmin(req)) {
    throw new ForbiddenException(
      'Only distribution admins can access minting claims'
    );
  }

  const params = getValidatedByJoiOrThrow(req.params, ContractOnlyParamsSchema);
  const contract = params.contract;

  const rawQuery = req.query as unknown as ClaimsListRawQuery;
  const query = getValidatedByJoiOrThrow(
    {
      page: rawQuery.page == null ? undefined : Number(rawQuery.page),
      page_size:
        rawQuery.page_size == null ? undefined : Number(rawQuery.page_size)
    },
    ClaimsListQuerySchema
  );

  const page = query.page ?? 1;
  const pageSize = query.page_size ?? DEFAULT_PAGE_SIZE;
  const offset = (page - 1) * pageSize;
  const policy = findDropForgePolicy();
  // Drop Forge plans are visible for the creator on this deployment's chain.
  const launchChainId =
    policy && equalIgnoreCase(policy.creator, contract) ? policy.chainId : null;

  const [rows, total] = await Promise.all([
    fetchMintingClaimsPage(contract, pageSize, offset, launchChainId),
    fetchMintingClaimsTotalCount(contract)
  ]);

  const response: MintingClaimsPageResponse = {
    claims: rows.map((row) => ({
      ...rowToMintingClaim(row),
      has_auto_launch_plan: Number(row.has_auto_launch_plan) === 1
    })),
    count: total,
    page,
    page_size: pageSize,
    next: page * pageSize < total
  };

  return response;
}

export async function handleGetMintingClaimActionTypes(
  req: GetMintingClaimActionTypesRequest
): Promise<GetMintingClaimActionTypesResponse> {
  const params = getValidatedByJoiOrThrow(req.params, ContractOnlyParamsSchema);
  await assertMintingClaimActionAccess(
    getAuthenticatedWalletOrNull(req),
    params.contract
  );

  return getMintingClaimActionTypesResponse(params.contract);
}

export async function handleGetMintingClaimActions(
  req: GetMintingClaimActionsRequest
): Promise<GetMintingClaimActionsResponse> {
  const params = getValidatedByJoiOrThrow(
    req.params,
    ContractClaimParamsSchema
  );
  await assertMintingClaimActionAccess(
    getAuthenticatedWalletOrNull(req),
    params.contract
  );
  getSupportedMintingClaimActionTypesOrThrow(params.contract);

  const claimId = parseClaimIdOrThrow(params.claim_id);
  await assertMintingClaimExists(params.contract, claimId);

  const response = await getMintingClaimActionsResponse(
    params.contract,
    claimId,
    { timer: Timer.getFromRequest(req) }
  );

  return response;
}

export async function handleGetMintingClaimsRoots(
  req: GetMintingClaimsRootsRequest,
  res: Response<GetMintingClaimsRootsResponse>
): Promise<void> {
  const params = getValidatedByJoiOrThrow(req.params, ContractCardParamsSchema);
  const cardId = numbers.parseIntOrNull(params.card_id);
  if (cardId === null || cardId < 0) {
    sendJsonError(res, 400, 'card_id must be a non-negative integer');
    return;
  }

  const rows = await fetchMintingMerkleRoots(cardId, params.contract);
  const response: MintingClaimsRootItem[] = rows.map((row) => ({
    phase: row.phase,
    merkle_root: row.merkle_root,
    addresses_count: row.addresses_count ?? 0,
    total_spots: row.total_spots ?? 0
  }));

  res.json(response);
}

export async function handleGetMintingClaimsAirdrops(
  req: GetMintingClaimsAirdropsRequest,
  res: Response<GetMintingClaimsAirdropsResponse>
): Promise<void> {
  const params = getValidatedByJoiOrThrow(req.params, ContractCardParamsSchema);
  const cardId = numbers.parseIntOrNull(params.card_id);
  if (cardId === null || cardId < 0) {
    sendJsonError(res, 400, 'card_id must be a non-negative integer');
    return;
  }

  const rows = await fetchMintingAirdrops(cardId, params.contract);
  const response: ApiMintingClaimsPhaseTotalItem[] = rows.map((row) => ({
    phase: row.phase,
    addresses: row.addresses ?? 0,
    total: row.total ?? 0
  }));

  res.json(response);
}

export async function handleGetMintingClaimsAllowlists(
  req: GetMintingClaimsAllowlistsRequest,
  res: Response<GetMintingClaimsAllowlistsResponse>
): Promise<void> {
  const params = getValidatedByJoiOrThrow(req.params, ContractCardParamsSchema);
  const cardId = numbers.parseIntOrNull(params.card_id);
  if (cardId === null || cardId < 0) {
    sendJsonError(res, 400, 'card_id must be a non-negative integer');
    return;
  }

  const rows = await fetchMintingAllowlists(cardId, params.contract);
  const response: ApiMintingClaimsPhaseTotalItem[] = rows.map((row) => ({
    phase: row.phase,
    addresses: row.addresses ?? 0,
    total: row.total ?? 0
  }));

  res.json(response);
}

export async function handleGetMintingClaimById(
  req: GetMintingClaimByIdRequest,
  res: Response<GetMintingClaimByIdResponse>
): Promise<void> {
  if (!isDistributionAdmin(req)) {
    throw new ForbiddenException(
      'Only distribution admins can access minting claims'
    );
  }

  const params = getValidatedByJoiOrThrow(
    req.params,
    ContractClaimParamsSchema
  );
  const claimId = Number.parseInt(params.claim_id, 10);

  const row = await fetchMintingClaimByClaimId(params.contract, claimId);
  if (row) {
    res.json(rowToMintingClaim(row));
    return;
  }

  sendJsonError(res, 404, 'Claim not found');
}

export async function handleGetMintingClaimsProofs(
  req: GetMintingClaimsProofsRequest,
  res: Response<GetMintingClaimsProofsResponse>
): Promise<void> {
  const params = getValidatedByJoiOrThrow(req.params, ProofsPathParamsSchema);
  const cardId = numbers.parseIntOrNull(params.card_id);
  if (cardId === null || cardId < 0) {
    sendJsonError(res, 400, 'card_id must be a non-negative integer');
    return;
  }

  const merkleRoot = params.merkle_root;
  const rootExists = await doesMintingMerkleRootExistForCard(
    cardId,
    params.contract,
    merkleRoot
  );

  if (!rootExists) {
    sendJsonError(
      res,
      404,
      'No merkle root found for the given contract, card_id and merkle_root'
    );
    return;
  }

  const proofs = await fetchMintingMerkleProofs(merkleRoot, params.address);
  const response: MintingClaimsProofsResponse = {
    proofs: (proofs ?? []).map((proof) => ({
      merkle_proof: proof.merkleProof,
      value: proof.value
    }))
  };

  res.json(response);
}
