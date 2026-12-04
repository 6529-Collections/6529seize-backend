import { ApiResponse } from '@/api/api-response';
import { asyncRouter } from '@/api/async.router';
import {
  getAuthenticatedWalletOrNull,
  maybeAuthenticatedUser,
  needsAuthenticatedUser
} from '@/api/auth/auth';
import type { ApiMintingClaimsPhaseTotalItem } from '@/api/generated/models/ApiMintingClaimsPhaseTotalItem';
import type { MintingClaim } from '@/api/generated/models/MintingClaim';
import type { MintingClaimUpdateRequest } from '@/api/generated/models/MintingClaimUpdateRequest';
import type { MintingClaimsPageResponse } from '@/api/generated/models/MintingClaimsPageResponse';
import type { MintingClaimsProofsResponse } from '@/api/generated/models/MintingClaimsProofsResponse';
import type { MintingClaimsRootItem } from '@/api/generated/models/MintingClaimsRootItem';
import {
  doesMintingMerkleRootExistForCard,
  fetchMintingAirdrops,
  fetchMintingAllowlists,
  fetchMintingClaimByClaimId,
  fetchMintingClaimsPage,
  fetchMintingClaimsTotalCount,
  fetchMintingMerkleProofs,
  fetchMintingMerkleRoots,
  type MintingClaimRow,
  updateMintingClaim,
  updateMintingClaimIfNotUploading
} from '@/api/minting-claims/api.minting-claims.db';
import mintingClaimActionsRoutes from '@/api/minting-claims/api.minting-claims.actions.routes';
import {
  ContractCardParamsSchema,
  ContractClaimParamsSchema,
  ContractOnlyParamsSchema,
  ProofsPathParamsSchema,
  type ContractCardParams,
  type ContractClaimParams,
  type ProofsPathParams
} from '@/api/minting-claims/minting-claims.validation';
import { rowToMintingClaim } from '@/api/minting-claims/api.minting-claims.mappers';
import { patchMintingClaim } from '@/api/minting-claims/api.minting-claims.service';
import { enqueueClaimMediaArweaveUpload } from '@/api/minting-claims/claims-media-arweave-upload-publisher';
import { cacheRequest } from '@/api/request-cache';
import { getDistributionAdminWallets } from '@/api/seize-settings';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { DbPoolName } from '@/db-query.options';
import { CustomApiCompliantException, ForbiddenException } from '@/exceptions';
import { Logger } from '@/logging';
import {
  MIN_EDITION_SIZE,
  validateMintingClaimReadyForArweaveUpload
} from '@/minting-claims/claims-media-arweave-upload';
import { isMemesContract } from '@/minting-claims/external-url';
import { numbers } from '@/numbers';
import { equalIgnoreCase } from '@/strings';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { loggedPreparationWrite } from '@/mint-log/mint-log-preparation';
import { findDropForgePolicy } from '@/drop-forge/drop-forge.policy';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { NextFunction, Request, Response } from 'express';
import * as Joi from 'joi';

const router = asyncRouter();
const logger = Logger.get('api.minting-claims.routes');

function isDistributionAdmin(req: Request): boolean {
  const wallet = getAuthenticatedWalletOrNull(req);
  return !!(
    wallet &&
    getDistributionAdminWallets().some((adminWallet) =>
      equalIgnoreCase(adminWallet, wallet)
    )
  );
}

router.get(
  '/:contract/:card_id/roots',
  cacheRequest(),
  async function (
    req: Request<ContractCardParams, any, any, any, any>,
    res: Response<ApiResponse<MintingClaimsRootItem[]>>
  ) {
    const params = getValidatedByJoiOrThrow(
      req.params,
      ContractCardParamsSchema
    );
    const cardId = numbers.parseIntOrNull(params.card_id);
    if (cardId === null || cardId < 0) {
      return res.status(400).json({
        error: 'card_id must be a non-negative integer'
      });
    }

    const rows = await fetchMintingMerkleRoots(cardId, params.contract);
    const response: MintingClaimsRootItem[] = rows.map((row) => ({
      phase: row.phase,
      merkle_root: row.merkle_root,
      addresses_count: row.addresses_count ?? 0,
      total_spots: row.total_spots ?? 0
    }));

    return res.json(response);
  }
);

router.get(
  '/:contract/:card_id/airdrops',
  async function (
    req: Request<ContractCardParams, any, any, any, any>,
    res: Response<ApiResponse<ApiMintingClaimsPhaseTotalItem[]>>
  ) {
    const params = getValidatedByJoiOrThrow(
      req.params,
      ContractCardParamsSchema
    );
    const cardId = numbers.parseIntOrNull(params.card_id);
    if (cardId === null || cardId < 0) {
      return res.status(400).json({
        error: 'card_id must be a non-negative integer'
      });
    }

    const rows = await fetchMintingAirdrops(cardId, params.contract);
    const response: ApiMintingClaimsPhaseTotalItem[] = rows.map((row) => ({
      phase: row.phase,
      addresses: row.addresses ?? 0,
      total: row.total ?? 0
    }));

    return res.json(response);
  }
);

router.get(
  '/:contract/:card_id/allowlists',
  async function (
    req: Request<ContractCardParams, any, any, any, any>,
    res: Response<ApiResponse<ApiMintingClaimsPhaseTotalItem[]>>
  ) {
    const params = getValidatedByJoiOrThrow(
      req.params,
      ContractCardParamsSchema
    );
    const cardId = numbers.parseIntOrNull(params.card_id);
    if (cardId === null || cardId < 0) {
      return res.status(400).json({
        error: 'card_id must be a non-negative integer'
      });
    }

    const rows = await fetchMintingAllowlists(cardId, params.contract);
    const response: ApiMintingClaimsPhaseTotalItem[] = rows.map((row) => ({
      phase: row.phase,
      addresses: row.addresses ?? 0,
      total: row.total ?? 0
    }));

    return res.json(response);
  }
);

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

router.get(
  '/:contract/claims',
  needsAuthenticatedUser(),
  async function (
    req: Request<
      { contract: string },
      any,
      any,
      { page?: string; page_size?: string },
      any
    >,
    res: Response<ApiResponse<MintingClaimsPageResponse>>
  ) {
    if (!isDistributionAdmin(req)) {
      throw new ForbiddenException(
        'Only distribution admins can access minting claims'
      );
    }

    const params = getValidatedByJoiOrThrow(
      req.params,
      ContractOnlyParamsSchema
    );
    const contract = params.contract;

    const query = getValidatedByJoiOrThrow(
      {
        page: req.query.page == null ? undefined : Number(req.query.page),
        page_size:
          req.query.page_size == null ? undefined : Number(req.query.page_size)
      },
      ClaimsListQuerySchema
    );

    const page = query.page ?? 1;
    const pageSize = query.page_size ?? DEFAULT_PAGE_SIZE;
    const offset = (page - 1) * pageSize;
    const policy = findDropForgePolicy();
    // Drop Forge plans are visible for the creator on this deployment's chain.
    const launchChainId =
      policy && equalIgnoreCase(policy.creator, contract)
        ? policy.chainId
        : null;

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

    return res.json(response);
  }
);

router.get(
  '/:contract/claims/:claim_id',
  needsAuthenticatedUser(),
  async function (
    req: Request<ContractClaimParams, any, any, any, any>,
    res: Response<ApiResponse<MintingClaim>>
  ) {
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
      return res.json(rowToMintingClaim(row));
    }

    return res.status(404).json({ error: 'Claim not found' });
  }
);

router.patch(
  '/:contract/claims/:claim_id',
  needsAuthenticatedUser(),
  async function (
    req: Request<ContractClaimParams, any, MintingClaimUpdateRequest, any, any>,
    res: Response<ApiResponse<MintingClaim>>,
    next: NextFunction
  ) {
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
              if (!current || current.edition_size !== edition_size)
                throw error;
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
        return res.status(404).json({ error: 'Claim not found' });
      }

      return res.json(rowToMintingClaim(updated));
    } catch (error) {
      if (error instanceof LaunchSafetyError)
        return next(new CustomApiCompliantException(409, error.message));
      return next(error);
    }
  }
);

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

router.use('/actions', mintingClaimActionsRoutes);

router.post(
  '/:contract/claims/:claim_id/arweave-upload',
  needsAuthenticatedUser(),
  async function (
    req: Request<ContractClaimParams, any, any, any, any>,
    res: Response<ApiResponse<MintingClaim>>
  ) {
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
      return res.status(404).json({ error: 'Claim not found' });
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

    return res.status(202).json(
      rowToMintingClaim({
        ...claim,
        media_uploading: true
      })
    );
  }
);

router.get(
  '/:contract/:card_id/:merkle_root/proofs/:address',
  maybeAuthenticatedUser(),
  cacheRequest({ authDependent: true }),
  async function (
    req: Request<ProofsPathParams, any, any, any, any>,
    res: Response<ApiResponse<MintingClaimsProofsResponse>>
  ) {
    const params = getValidatedByJoiOrThrow(req.params, ProofsPathParamsSchema);
    const cardId = numbers.parseIntOrNull(params.card_id);
    if (cardId === null || cardId < 0) {
      return res.status(400).json({
        error: 'card_id must be a non-negative integer'
      });
    }

    const merkleRoot = params.merkle_root;
    const rootExists = await doesMintingMerkleRootExistForCard(
      cardId,
      params.contract,
      merkleRoot
    );

    if (!rootExists) {
      return res.status(404).json({
        error:
          'No merkle root found for the given contract, card_id and merkle_root'
      });
    }

    const proofs = await fetchMintingMerkleProofs(merkleRoot, params.address);
    const response: MintingClaimsProofsResponse = {
      proofs: (proofs ?? []).map((proof) => ({
        merkle_proof: proof.merkleProof,
        value: proof.value
      }))
    };

    return res.json(response);
  }
);

export default router;
