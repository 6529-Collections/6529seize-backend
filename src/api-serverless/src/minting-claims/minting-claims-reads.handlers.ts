import * as Joi from 'joi';
import { getAuthenticatedWalletOrNull } from '@/api/auth/auth';
import type { MintingClaimsPageResponse } from '@/api/generated/models/MintingClaimsPageResponse';
import {
  GetMintingClaimActionTypesRequest,
  GetMintingClaimActionTypesResponse,
  GetMintingClaimActionsRequest,
  GetMintingClaimActionsResponse,
  GetMintingClaimsRequest,
  GetMintingClaimsResponse
} from '@/api/generated/routes/operations';
import {
  fetchMintingClaimsPage,
  fetchMintingClaimsTotalCount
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
  ContractClaimParamsSchema,
  ContractOnlyParamsSchema
} from '@/api/minting-claims/minting-claims.validation';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { findDropForgePolicy } from '@/drop-forge/drop-forge.policy';
import { ForbiddenException } from '@/exceptions';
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
