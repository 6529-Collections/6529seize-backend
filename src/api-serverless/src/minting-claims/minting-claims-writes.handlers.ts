import { Response } from 'express';
import * as Joi from 'joi';
import {
  getAuthenticatedWalletOrNull,
  getWalletOrThrow
} from '@/api/auth/auth';
import type { ApiMintingClaimActionUpdateRequest } from '@/api/generated/models/ApiMintingClaimActionUpdateRequest';
import {
  PatchMintingClaimRequest,
  PatchMintingClaimResponse,
  PostMintingClaimActionRequest,
  PostMintingClaimActionResponse,
  PostMintingClaimArweaveUploadRequest,
  PostMintingClaimArweaveUploadResponse
} from '@/api/generated/routes/operations';
import {
  fetchMintingClaimByClaimId,
  type MintingClaimRow,
  updateMintingClaim,
  updateMintingClaimIfNotUploading
} from '@/api/minting-claims/api.minting-claims.db';
import { rowToMintingClaim } from '@/api/minting-claims/api.minting-claims.mappers';
import { patchMintingClaim } from '@/api/minting-claims/api.minting-claims.service';
import { enqueueClaimMediaArweaveUpload } from '@/api/minting-claims/claims-media-arweave-upload-publisher';
import {
  assertSupportedMintingClaimAction,
  getSupportedMintingClaimActionTypesOrThrow,
  upsertMintingClaimActionAndGetResponse
} from '@/api/minting-claims/minting-claim-actions.api.service';
import { assertMintingClaimActionAccess } from '@/api/minting-claims/minting-claim-actions.authorization';
import {
  assertMintingClaimExists,
  parseClaimIdOrThrow
} from '@/api/minting-claims/minting-claim-actions.route-helpers';
import { isDistributionAdmin } from '@/api/minting-claims/minting-claims-access';
import { ContractClaimParamsSchema } from '@/api/minting-claims/minting-claims.validation';
import { sendJsonError } from '@/api/raw-route-answers';
import { getClaimsAdminWallets } from '@/api/seize-settings';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { DbPoolName } from '@/db-query.options';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { CustomApiCompliantException, ForbiddenException } from '@/exceptions';
import { Logger } from '@/logging';
import {
  MIN_EDITION_SIZE,
  validateMintingClaimReadyForArweaveUpload
} from '@/minting-claims/claims-media-arweave-upload';
import { isMemesContract } from '@/minting-claims/external-url';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { loggedPreparationWrite } from '@/mint-log/mint-log-preparation';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { equalIgnoreCase } from '@/strings';
import { Timer } from '@/time';

const logger = Logger.get('api.minting-claims.routes');

const MintingClaimAttributeSchema = Joi.object({
  trait_type: Joi.string().trim().min(1).required(),
  value: Joi.alternatives()
    .try(Joi.string().allow(''), Joi.number())
    .required(),
  display_type: Joi.string().optional(),
  max_value: Joi.number().optional()
}).custom((attribute: any, helpers) => {
  const value = attribute?.value;
  if (typeof value === 'string' && value.trim() === '') {
    const traitType =
      typeof attribute?.trait_type === 'string' && attribute.trait_type !== ''
        ? attribute.trait_type
        : 'unknown';
    const path = (helpers.state.path ?? []).join('.');
    return helpers.message({
      custom: `Invalid attributes entry (${path}): trait_type "${traitType}" has an empty value`
    });
  }
  return attribute;
});

const StrictMintingClaimUpdateRequestSchema = Joi.object({
  edition_size: Joi.number()
    .integer()
    .min(MIN_EDITION_SIZE)
    .allow(null)
    .optional()
    .label('Edition Size'),
  description: Joi.string().optional(),
  name: Joi.string().optional(),
  image_url: Joi.string().allow(null).optional(),
  external_url: Joi.string().allow(null, '').optional(),
  attributes: Joi.array().items(MintingClaimAttributeSchema).optional(),
  animation_url: Joi.string().allow(null).optional()
});

const RelaxedMintingClaimUpdateRequestSchema = Joi.object({
  edition_size: Joi.number().integer().allow(null).optional(),
  description: Joi.string().allow('').optional(),
  name: Joi.string().allow('').optional(),
  image_url: Joi.string().allow(null, '').optional(),
  external_url: Joi.string().allow(null, '').optional(),
  attributes: Joi.array().optional(),
  animation_url: Joi.string().allow(null, '').optional()
}).unknown(true);

const MintingClaimActionUpdateRequestSchema: Joi.ObjectSchema<ApiMintingClaimActionUpdateRequest> =
  Joi.object({
    action: Joi.string().trim().required(),
    completed: Joi.boolean().required()
  });

/**
 * Raw: the "Claim not found" 404 is sent here, as the hand-wired route sent
 * it, not thrown.
 */
export async function handlePatchMintingClaim(
  req: PatchMintingClaimRequest,
  res: Response<PatchMintingClaimResponse>
): Promise<void> {
  try {
    if (!isDistributionAdmin(req)) {
      throw new ForbiddenException(
        'Only distribution admins can update minting claims'
      );
    }

    const params = getValidatedByJoiOrThrow(
      req.params,
      ContractClaimParamsSchema
    );
    const claimId = Number.parseInt(params.claim_id, 10);
    const memesContract = isMemesContract(params.contract);

    const bodySchema = memesContract
      ? StrictMintingClaimUpdateRequestSchema
      : RelaxedMintingClaimUpdateRequestSchema;
    const body = getValidatedByJoiOrThrow(req.body ?? {}, bodySchema);

    const spec = adminWriteSpec({
      req,
      kind: 'claim.edit',
      route: MINT_ADMIN_ROUTES.claimEdit,
      card: mintCard(params.contract, claimId),
      authority: MINT_AUTHORITY.distributionAdmins,
      body: req.body
    });
    const updated =
      memesContract && body.edition_size !== undefined
        ? await loggedPreparationWrite({
            spec,
            contract: params.contract,
            claim: claimId,
            allowPending: true,
            write: (ctx) =>
              patchMintingClaim(
                params.contract,
                claimId,
                body,
                memesContract,
                ctx
              )
          }).catch(async (error: unknown) => {
            if (!(error instanceof LaunchSafetyError)) throw error;
            // Craft also sends the current edition size when saving a season edit.
            const { edition_size, ...otherEdits } = body;
            const current = await fetchMintingClaimByClaimId(
              params.contract,
              claimId,
              { forcePool: DbPoolName.WRITE }
            );
            if (!current || current.edition_size !== edition_size) throw error;
            if (!Object.keys(otherEdits).length) return current;
            return mintLogRecorder.write(spec, () =>
              patchMintingClaim(
                params.contract,
                claimId,
                otherEdits,
                memesContract
              )
            );
          })
        : await mintLogRecorder.write(spec, () =>
            patchMintingClaim(params.contract, claimId, body, memesContract)
          );
    if (updated === null) {
      sendJsonError(res, 404, 'Claim not found');
      return;
    }

    res.json(rowToMintingClaim(updated));
  } catch (error) {
    // The hand-wired route passed these to next(); thrown, they reach the
    // same error middleware.
    if (error instanceof LaunchSafetyError)
      throw new CustomApiCompliantException(409, error.message);
    throw error;
  }
}

async function assertCanStartArweaveUpload(
  claim: MintingClaimRow,
  contract: string
): Promise<void> {
  if (claim.metadata_location != null) {
    throw new CustomApiCompliantException(
      409,
      'Claim already synced to Arweave'
    );
  }

  if (claim.media_uploading) {
    throw new CustomApiCompliantException(
      409,
      'Claim media upload is already in progress'
    );
  }

  await validateMintingClaimReadyForArweaveUpload(claim, contract);
}

async function queueArweaveUploadOrRollback(
  contract: string,
  claimId: number
): Promise<void> {
  const locked = await updateMintingClaimIfNotUploading(contract, claimId, {
    media_uploading: true
  });
  if (!locked) {
    throw new CustomApiCompliantException(
      409,
      'Claim media upload is already in progress'
    );
  }

  try {
    await enqueueClaimMediaArweaveUpload(contract, claimId);
  } catch (enqueueError) {
    try {
      await updateMintingClaim(contract, claimId, {
        media_uploading: false
      });
    } catch (rollbackError) {
      logger.error('Failed to rollback media_uploading after enqueue error', {
        contract,
        claimId,
        rollbackError
      });
    }
    throw enqueueError;
  }
}

/** Raw, for the same 404 as handlePatchMintingClaim. */
export async function handlePostMintingClaimArweaveUpload(
  req: PostMintingClaimArweaveUploadRequest,
  res: Response<PostMintingClaimArweaveUploadResponse>
): Promise<void> {
  if (!isDistributionAdmin(req)) {
    throw new ForbiddenException(
      'Only distribution admins can upload minting claims to Arweave'
    );
  }

  const params = getValidatedByJoiOrThrow(
    req.params,
    ContractClaimParamsSchema
  );
  const claimId = Number.parseInt(params.claim_id, 10);
  const claim = await fetchMintingClaimByClaimId(params.contract, claimId);
  if (claim === null) {
    sendJsonError(res, 404, 'Claim not found');
    return;
  }

  await assertCanStartArweaveUpload(claim, params.contract);
  // Only the upload lease changes here, and the lease is not logged; the
  // entry records the admin's request. The uploader logs the locations.
  await mintLogRecorder.write(
    adminWriteSpec({
      req,
      kind: 'claim.media-request',
      route: MINT_ADMIN_ROUTES.claimMediaRequest,
      card: mintCard(params.contract, claimId),
      authority: MINT_AUTHORITY.distributionAdmins,
      body: req.body
    }),
    () => queueArweaveUploadOrRollback(params.contract, claimId)
  );

  res.status(202).json(
    rowToMintingClaim({
      ...claim,
      media_uploading: true
    })
  );
}

export async function handlePostMintingClaimAction(
  req: PostMintingClaimActionRequest
): Promise<PostMintingClaimActionResponse> {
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

  return response;
}
