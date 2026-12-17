import { ApiResponse } from '@/api/api-response';
import { asyncRouter } from '@/api/async.router';
import {
  getAuthenticatedWalletOrNull,
  getWalletOrThrow,
  needsAuthenticatedUser
} from '@/api/auth/auth';
import type { ApiMintingClaimActionsResponse } from '@/api/generated/models/ApiMintingClaimActionsResponse';
import type { ApiMintingClaimActionUpdateRequest } from '@/api/generated/models/ApiMintingClaimActionUpdateRequest';
import {
  assertSupportedMintingClaimAction,
  getSupportedMintingClaimActionTypesOrThrow,
  upsertMintingClaimActionAndGetResponse
} from '@/api/minting-claims/minting-claim-actions.api.service';
import {
  ContractClaimParamsSchema,
  type ContractClaimParams
} from '@/api/minting-claims/minting-claims.validation';
import { assertMintingClaimActionAccess } from '@/api/minting-claims/minting-claim-actions.authorization';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { Timer } from '@/time';
import { getClaimsAdminWallets } from '@/api/seize-settings';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { equalIgnoreCase } from '@/strings';
import { Request, Response } from 'express';
import * as Joi from 'joi';
import {
  assertMintingClaimExists,
  parseClaimIdOrThrow
} from '@/api/minting-claims/minting-claim-actions.route-helpers';

const router = asyncRouter();

const MintingClaimActionUpdateRequestSchema: Joi.ObjectSchema<ApiMintingClaimActionUpdateRequest> =
  Joi.object({
    action: Joi.string().trim().required(),
    completed: Joi.boolean().required()
  });

router.post(
  '/:contract/:claim_id',
  needsAuthenticatedUser(),
  async function (
    req: Request<
      ContractClaimParams,
      any,
      ApiMintingClaimActionUpdateRequest,
      any,
      any
    >,
    res: Response<ApiResponse<ApiMintingClaimActionsResponse>>
  ) {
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

    const body: ApiMintingClaimActionUpdateRequest = getValidatedByJoiOrThrow(
      req.body,
      MintingClaimActionUpdateRequestSchema
    );
    assertSupportedMintingClaimAction(params.contract, body.action);

    const wallet = getWalletOrThrow(req);
    const response = await mintLogRecorder.write(
      adminWriteSpec({
        req,
        kind: 'claim.action',
        route: MINT_ADMIN_ROUTES.claimAction,
        card: mintCard(params.contract, claimId),
        authority: getClaimsAdminWallets().some((admin) =>
          equalIgnoreCase(admin, wallet)
        )
          ? MINT_AUTHORITY.claimsAdmins
          : MINT_AUTHORITY.memesContractAdmin,
        body: req.body
      }),
      () =>
        upsertMintingClaimActionAndGetResponse(
          params.contract,
          claimId,
          body,
          wallet,
          { timer: Timer.getFromRequest(req) }
        )
    );

    return res.json(response);
  }
);

export default router;
