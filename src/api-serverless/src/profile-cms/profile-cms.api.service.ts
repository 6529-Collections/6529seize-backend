import { DbPoolName } from '@/db-query.options';
import { beforeCommit } from '@/db/after-commit';
import { isIdentityFreezeConfigured } from '@/identity-freeze/identity-freeze';
import type { ConnectionWrapper } from '@/sql-executor';
import { ProfileCmsChainPort } from '@/profile-cms/chain/profile-cms-chain.port';
import { createProfileCmsChainPort } from '@/profile-cms/chain/profile-cms-chain-port.factory';
import { pinnedEip1271Verifier } from '@/profile-cms/chain/profile-cms-eip1271-pinned';
import {
  checkProfileCmsPublication,
  isRetryablePublicationReason
} from '@/profile-cms/chain/profile-cms-publication-check';
import {
  cmsCidFromBytes,
  cmsCidFromHash
} from '@/profile-cms/chain/profile-cms-cid';
import {
  profileCmsFrozenError,
  ProfileCmsRollout,
  profileCmsRollout
} from '@/profile-cms/profile-cms-identity-freeze';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import {
  ProfileCmsPackageEntity,
  ProfileCmsPackageStatus
} from '@/entities/IProfileCmsPackage';
import {
  ProfileCmsPointerEventEntity,
  ProfileCmsPointerEventType
} from '@/entities/IProfileCmsPointerEvent';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import {
  NewProfileCmsPackageEntity,
  ProfileCmsPackagesDb,
  profileCmsPackagesDb
} from '@/profile-cms/profile-cms-packages.db';
import {
  ProfileCmsAgentPatchValidationResult,
  ValidateProfileCmsAgentPatchRequest,
  validateProfileCmsAgentPatch
} from '@/profile-cms/profile-cms-agent-patch';
import {
  ProfileCmsAgentSchemaBundleResponse,
  ProfileCmsAgentSourcePacketResponse,
  buildProfileCmsAgentSchemaBundle,
  buildProfileCmsAgentSourcePacket
} from '@/profile-cms/profile-cms-agent-source-packet';
import {
  ProfileCmsPointerEventsDb,
  profileCmsPointerEventsDb
} from '@/profile-cms/profile-cms-pointer-events.db';
import {
  ProfileCmsPublishSignaturesDb,
  profileCmsPublishSignaturesDb
} from '@/profile-cms/profile-cms-publish-signatures.db';
import {
  Eip1271SignatureVerifier,
  ProfileCmsPublishSignatureRequest,
  ProfileCmsPublishSignatureVerificationResult,
  verifyProfileCmsPublishSignature
} from '@/profile-cms/profile-cms-signing';
import {
  ProfileCmsStorageReceiptVerifier,
  profileCmsStorageReceiptVerifier
} from '@/profile-cms/profile-cms-storage';
import {
  canonicalizeJson,
  cmsPackageSchema,
  CmsPackageV1,
  CmsSignatureEnvelopeV1,
  CmsStorageReceiptV1,
  CmsValidationResultV1,
  computeCmsPackageHash,
  toPackageHashInput,
  validateCmsPackageV1
} from '@/profile-cms/protocol/v1';
import { RequestContext } from '@/request.context';
import { Time } from '@/time';
import { randomUUID } from 'node:crypto';
import {
  identityFetcher,
  IdentityFetcher
} from '@/api/identities/identity.fetcher';
import { ArweaveFileUploader, arweaveFileUploader } from '@/arweave';
import { ProfileCmsPublicationStorage } from '@/profile-cms/profile-cms-publication-storage';
import { buildProfileCmsPublicationManifest } from '@/profile-cms/profile-cms-publication';
import { assertCmsOwnerJsonBounded } from '@/profile-cms/profile-cms-json-bounds';

export interface SaveProfileCmsPackageDraftRequest {
  readonly profile_id: string;
  readonly cms_package: unknown;
}

export interface ValidateProfileCmsPackageRequest {
  readonly cms_package: unknown;
  readonly allow_fixture_signatures?: boolean;
  readonly allow_fixture_storage?: boolean;
  readonly enforce_hashes?: boolean;
}

export interface PublishProfileCmsPackageRequest {
  readonly expected_current_package_id?: string | null;
  readonly expected_current_package_hash?: string;
  readonly expected_package_hash?: string;
  readonly expected_payload_hash?: string;
  readonly signer_address: string;
  readonly signature: string;
  readonly chain_id: number;
  readonly deadline: number;
  readonly is_safe_signature?: boolean;
  readonly verifying_contract?: string | null;
}

export interface RollbackProfileCmsPackageRequest {
  readonly expected_current_package_id: string | null;
  readonly expected_current_package_hash?: string;
}

export interface ArchiveProfileCmsPackageRequest {
  readonly expected_package_hash?: string;
}

export interface ProfileCmsPackageStorageUploadResponse {
  readonly receipt: CmsStorageReceiptV1;
}

/** The gateway's document store takes uploads up to 2 MiB a file. */
const CHAIN_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;

export interface ProfileCmsPackageResponse {
  readonly is_primary: boolean;
  readonly recovery_receipt?: unknown;
  readonly id: string;
  readonly package: unknown;
  readonly profile_id: string;
  readonly profile_handle: string;
  readonly package_id: string;
  readonly version: number;
  readonly status: string;
  readonly package_hash: string;
  readonly payload_hash: string;
  readonly updated_at: number;
  readonly created_at: number;
  readonly published_at?: number;
  /** The signed publication record's CID, once the package was signed for publishing. */
  readonly publication_cid?: string;
  /**
   * In a publish answer with profile sites on the chain: the two files the
   * person's browser uploads to the gateway's document store before the
   * PROFILE_REPLACE that names them.
   */
  readonly chain_documents?: ProfileCmsChainDocumentsResponse;
}

/** A file by its CID, with its bytes in base64. */
export interface ProfileCmsChainDocumentResponse {
  readonly cid: string;
  readonly bytes_base64: string;
}

export interface ProfileCmsChainDocumentsResponse {
  /** The content core: the package's hash input, named by `cms.primary.package`. */
  readonly content_core: ProfileCmsChainDocumentResponse;
  /** The signed publication record, named by `cms.primary.publication`. */
  readonly publication: ProfileCmsChainDocumentResponse;
}

export interface ProfileCmsPrimaryPackageResponse {
  readonly package: unknown;
  readonly package_id: string;
  readonly version: number;
  readonly package_hash: string;
  readonly payload_hash: string;
  readonly updated_at: number;
  readonly published_at?: number;
}

export interface ProfileCmsPointerEventResponse {
  readonly id: string;
  readonly event_type: string;
  readonly profile_id: string;
  readonly profile_handle: string;
  readonly package_id: string;
  readonly package_db_id: string;
  readonly package_version: number;
  readonly package_hash: string;
  readonly payload_hash: string;
  readonly previous_package_db_id?: string;
  readonly actor_profile_id: string;
  readonly signer_address?: string;
  readonly typed_data_hash?: string;
  readonly signature?: string;
  readonly typed_data?: unknown;
  readonly storage_receipt?: unknown;
  readonly event_sequence: number;
  readonly created_at: number;
}

export interface ProfileCmsPackageExportResponse {
  readonly is_primary: boolean;
  readonly recovery_receipt?: unknown;
  readonly package: unknown;
  readonly package_id: string;
  readonly package_db_id: string;
  readonly version: number;
  readonly status: string;
  readonly profile_id: string;
  readonly profile_handle: string;
  readonly primary_path: string;
  readonly package_hash: string;
  readonly payload_hash: string;
  readonly storage_receipts: unknown;
  readonly pointer_events: ProfileCmsPointerEventResponse[];
  readonly updated_at: number;
  readonly published_at?: number;
}

interface ProfileHandleIdentity {
  readonly id: string;
  readonly handle: string;
  readonly wallets: ReadonlySet<string>;
}

const PROFILE_CMS_PUBLISH_MAX_DEADLINE_MS = 15 * 60 * 1000;

export class ProfileCmsApiService {
  constructor(
    private readonly packagesDb: ProfileCmsPackagesDb,
    private readonly identityFetcher: IdentityFetcher,
    private readonly pointerEventsDb: ProfileCmsPointerEventsDb,
    private readonly publishSignaturesDb: ProfileCmsPublishSignaturesDb,
    private readonly storageReceiptVerifier: ProfileCmsStorageReceiptVerifier,
    private readonly publishSignatureVerifier = verifyProfileCmsPublishSignature,
    arweaveUploader: ArweaveFileUploader = arweaveFileUploader,
    private readonly publicationStorage: ProfileCmsPublicationStorage = new ProfileCmsPublicationStorage(
      undefined,
      arweaveUploader
    ),
    private readonly features: ProfileCmsRollout = profileCmsRollout,
    private readonly chainPort: () => ProfileCmsChainPort = () =>
      createProfileCmsChainPort(),
    private readonly safeVerifierAt: (
      timeMs: number
    ) => Eip1271SignatureVerifier = pinnedEip1271Verifier
  ) {}

  /**
   * Publish and archive wait out the identity freeze, while the export reads
   * them at T. Once profile sites follow the chain the freeze is over for
   * them: the chain flag wins, so freeze settings left on can't block
   * publishing on the chain.
   */
  private assertNotFrozen(): void {
    if (
      !this.features.isProfileCmsChainPointerEnabled() &&
      this.features.isIdentityFreezeOn()
    ) {
      throw profileCmsFrozenError(
        "Profile sites can't change while identities move to the 6529 Network."
      );
    }
  }

  /**
   * The same check as the last step of the write's transaction, right before
   * its COMMIT: a publish, rollback, unpublish or archive let in just before
   * the freeze can wait on a lock and commit after it otherwise. With no
   * freeze setting at all it isn't registered.
   */
  private assertNotFrozenAtCommit(connection: ConnectionWrapper<any>): void {
    if (!isIdentityFreezeConfigured()) {
      return;
    }
    beforeCommit(connection, 'profile-cms-freeze', () =>
      this.assertNotFrozen()
    );
  }

  /**
   * The primary pointer moves only on 6529.io's own path. Once profile sites
   * follow the chain, the person's PROFILE_REPLACE moves it and 6529.io
   * indexes the result; before that, it holds still during the identity
   * freeze.
   */
  private assertPointerCanMoveHere(): void {
    if (this.features.isProfileCmsChainPointerEnabled()) {
      throw new CustomApiCompliantException(
        409,
        'Profile sites now change on the 6529 Network. Reload the page to continue.',
        'cms_pointer_on_chain'
      );
    }
    this.assertNotFrozen();
  }

  async saveDraft(
    request: SaveProfileCmsPackageDraftRequest,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    this.assertCanManageProfile(request.profile_id, ctx.authenticationContext);
    assertCmsOwnerJsonBounded(request.cms_package, 'cms_package');
    const inputPackage = this.parsePackageOrThrow(request.cms_package);
    const cmsPackage = this.toDraftPackage(inputPackage);
    const profile = await this.getProfileIdentityOrThrow(
      request.profile_id,
      ctx
    );
    this.assertPackageProfileMatches(cmsPackage, profile);
    this.assertPackageWalletsMatch(inputPackage, profile);
    const createdByProfileId = this.getLoggedInProfileId(
      ctx.authenticationContext
    );

    return this.packagesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const txCtx = { ...ctx, connection };
        await this.packagesDb.lockProfilePackagesForUpdate(profile.id, txCtx);
        const now = Time.currentMillis();
        const version = await this.packagesDb.getNextVersion(
          profile.id,
          cmsPackage.package_id,
          txCtx
        );
        const receipt = this.getIndexedStorageReceipt(cmsPackage);
        const entity: NewProfileCmsPackageEntity = {
          id: randomUUID(),
          profile_id: profile.id,
          profile_handle: profile.handle,
          package_id: cmsPackage.package_id,
          version,
          status: ProfileCmsPackageStatus.DRAFT,
          cms_package: cmsPackage,
          payload_hash: cmsPackage.integrity.payload_hash,
          package_hash: cmsPackage.integrity.package_hash,
          primary_path: `/${profile.handle}/index.html`,
          is_primary: false,
          production_valid: false,
          created_by_profile_id: createdByProfileId,
          published_by_profile_id: null,
          created_at: now,
          updated_at: now,
          validated_at: null,
          published_at: null,
          failed_at: null,
          archived_at: null,
          superseded_by_id: null,
          validation_result: null,
          validation_error: null,
          storage_receipts: cmsPackage.storage,
          storage_provider: receipt?.provider ?? null,
          storage_uri: receipt?.uri ?? null,
          storage_content_hash: receipt?.content_hash ?? null,
          storage_provider_content_id: receipt?.provider_content_id ?? null,
          storage_recorded_at: receipt?.recorded_at ?? null,
          storage_pinned: receipt?.pinned ?? null,
          storage_canonical: receipt?.canonical ?? null
        };

        return this.toPackageResponse(
          await this.packagesDb.insert(entity, txCtx)
        );
      }
    );
  }

  validatePackage(
    request: ValidateProfileCmsPackageRequest
  ): CmsValidationResultV1 {
    assertCmsOwnerJsonBounded(request.cms_package, 'cms_package');
    return validateCmsPackageV1(request.cms_package, {
      allowFixtureSignatures: request.allow_fixture_signatures,
      allowFixtureStorage: request.allow_fixture_storage,
      enforceHashes: request.enforce_hashes
    });
  }

  getAgentSchemaBundle(): ProfileCmsAgentSchemaBundleResponse {
    return buildProfileCmsAgentSchemaBundle(this.getCurrentIsoDate());
  }

  async getAgentSourcePacket(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsAgentSourcePacketResponse> {
    const entity = await this.getReadablePackageEntityOrThrow(id, ctx);
    const cmsPackage = this.parsePackageOrThrow(entity.cms_package);
    const checkedAt = this.getCurrentIsoDate();
    const liveValidation = validateCmsPackageV1(cmsPackage, {
      allowFixtureSignatures: false,
      allowFixtureStorage: false,
      checkedAt,
      enforceHashes: true
    });

    return buildProfileCmsAgentSourcePacket({
      entity,
      cmsPackage,
      liveValidation,
      generatedAt: checkedAt,
      visibility: this.isPublicPackage(entity)
        ? 'public_published'
        : 'private_authority_required'
    });
  }

  async validateAgentPatch(
    id: string,
    request: ValidateProfileCmsAgentPatchRequest,
    ctx: RequestContext
  ): Promise<ProfileCmsAgentPatchValidationResult> {
    const entity = await this.getPackageEntityOrThrow(id, ctx);
    this.assertCanManageProfile(entity.profile_id, ctx.authenticationContext);
    assertCmsOwnerJsonBounded(request.agent_patch, 'agent_patch');
    return validateProfileCmsAgentPatch({
      cmsPackage: this.parsePackageOrThrow(entity.cms_package),
      packageDbId: entity.id,
      packageId: entity.package_id,
      version: entity.version,
      packageHash: entity.package_hash,
      status: entity.status,
      request,
      checkedAt: this.getCurrentIsoDate()
    });
  }

  async publish(
    id: string,
    request: PublishProfileCmsPackageRequest,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    this.assertNotFrozen();
    const entity = await this.getPackageEntityOrThrow(id, ctx);
    this.assertCanManageProfile(entity.profile_id, ctx.authenticationContext);
    if (this.isCompletedPublishRetry(entity, request)) {
      return this.toPackageResponse(entity);
    }
    if (this.isRecordedChainPublication(entity, request)) {
      // Signed for the chain already (a second click, or a retry after the
      // upload or the PROFILE_REPLACE failed): the stored record stands,
      // nothing is signed again, and the browser gets the files once more.
      return {
        ...this.toPackageResponse(entity),
        chain_documents: await this.chainDocuments(entity)
      };
    }
    this.assertDraftCanBePublished(entity);
    this.assertExpectedHashes(entity, request);
    this.assertPublishSignatureRequest(request);
    this.assertPublishDeadline(request.deadline);
    this.assertExpectedCurrentPrimary(
      await this.packagesDb.findPrimaryPublishedByProfileId(
        entity.profile_id,
        ctx,
        DbPoolName.WRITE
      ),
      {
        expected_current_package_id:
          request.expected_current_package_id ?? null,
        expected_current_package_hash: request.expected_current_package_hash
      }
    );

    // Verify the EIP-712 request signature FIRST. It derives everything from
    // the entity + request (via the client-signed canonical storage receipt)
    // and does not depend on the validity of the stored package's fixture
    // placeholders.
    const storedPackage = this.parsePackageOrThrow(entity.cms_package);
    const signedCanonicalReceipt =
      this.getSignedCanonicalReceiptOrThrow(storedPackage);

    const profile = await this.getProfileIdentityOrThrow(
      entity.profile_id,
      ctx
    );
    this.assertCurrentProfileBinding(entity, profile.handle);
    const signatureVerification = await this.publishSignatureVerifier({
      request,
      message: {
        action: 'publish',
        profileId: entity.profile_id,
        handle: profile.handle,
        packageId: entity.package_id,
        version: entity.version,
        draftId: entity.id,
        payloadHash: entity.payload_hash,
        packageHash: entity.package_hash,
        primaryPath: entity.primary_path,
        storageProvider: signedCanonicalReceipt.provider,
        storageUri: signedCanonicalReceipt.uri,
        storageContentHash: signedCanonicalReceipt.content_hash,
        deadline: request.deadline
      }
    });
    this.assertPublishSignatureVerified(signatureVerification);
    this.assertSignerWalletMatchesProfile(
      signatureVerification.signer_address,
      profile
    );

    // Rebuild the package the server will serve: discard client-provided
    // fixture signatures/storage and replace them with the real, server-
    // verified signature envelope and the real decentralized storage
    // receipt(s). The hash preimage (toPackageHashInput) strips signatures and
    // storage, so package_hash MUST remain unchanged.
    const rebuiltPackage = this.buildRebuiltPublishPackage(
      storedPackage,
      signatureVerification,
      request
    );
    if (computeCmsPackageHash(rebuiltPackage) !== entity.package_hash) {
      await this.markPublishFailed(
        entity.id,
        this.buildPublishFailureValidation(entity),
        'rebuilt_package_hash_mismatch',
        ctx
      );
      throw new BadRequestException(
        'Rebuilt CMS package hash does not match the stored draft'
      );
    }

    // Run production validation against the REBUILT package (never the stored
    // draft that still carries fixture placeholders).
    const validationResult = validateCmsPackageV1(rebuiltPackage, {
      allowFixtureSignatures: false,
      allowFixtureStorage: false,
      enforceHashes: true
    });
    if (!validationResult.valid) {
      await this.markPublishFailed(
        entity.id,
        validationResult,
        this.getValidationErrorMessage(validationResult),
        ctx
      );
      throw new BadRequestException('CMS package is not valid for publish');
    }

    const rebuiltStorageValidation =
      this.storageReceiptVerifier.validateForPublish(rebuiltPackage);
    if (
      !rebuiltStorageValidation.valid ||
      !rebuiltStorageValidation.canonical_receipt
    ) {
      await this.markPublishFailed(
        entity.id,
        validationResult,
        rebuiltStorageValidation.reason ?? 'storage_receipt_invalid',
        ctx
      );
      throw new BadRequestException(
        `CMS package storage receipt is not valid for publish: ${
          rebuiltStorageValidation.reason ?? 'unknown'
        }`
      );
    }
    const rebuiltCanonicalReceipt = rebuiltStorageValidation.canonical_receipt;
    await this.publicationStorage.verify(rebuiltCanonicalReceipt);
    const manifest = buildProfileCmsPublicationManifest({
      entity,
      cmsPackage: rebuiltPackage,
      request,
      verification: signatureVerification,
      publishedAt: Time.currentMillis()
    });
    const manifestUploadBytes = Buffer.from(canonicalizeJson(manifest), 'utf8');
    if (this.features.isProfileCmsChainPointerEnabled()) {
      // Before anything is stored: the browser uploads both files, and the
      // gateway's store takes each up to its size limit.
      this.assertChainUploadable([
        this.contentCore(entity).bytes,
        manifestUploadBytes
      ]);
    }
    const recoveryReceipt = await this.publicationStorage.upload(
      {
        operationKey: `${entity.id}:publication:${signatureVerification.typed_data_hash}:${signatureVerification.signer_address}:${request.signature}`,
        profileId: entity.profile_id,
        packageDbId: entity.id,
        bytes: manifestUploadBytes
      },
      ctx
    );
    const manifestBytes = await this.publicationStorage.verify(recoveryReceipt);
    if (this.features.isProfileCmsChainPointerEnabled()) {
      return this.recordChainPublication(
        entity,
        manifestBytes,
        recoveryReceipt,
        ctx
      );
    }

    const publishedAt = Time.currentMillis();
    const publishedByProfileId = this.getLoggedInProfileId(
      ctx.authenticationContext
    );
    await this.packagesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        this.assertNotFrozenAtCommit(connection);
        const txCtx: RequestContext = { ...ctx, connection };
        const lockedHandle = await this.packagesDb.lockProfilePackagesForUpdate(
          entity.profile_id,
          txCtx
        );
        const lockedEntity = await this.packagesDb.findByIdForUpdate(
          entity.id,
          txCtx
        );
        if (!lockedEntity) {
          throw new NotFoundException(
            `Profile CMS package ${entity.id} was not found`
          );
        }
        if (this.isCompletedPublishRetry(lockedEntity, request)) return;
        this.assertCurrentProfileBinding(lockedEntity, lockedHandle);
        this.assertDraftCanBePublished(lockedEntity);
        this.assertExpectedHashes(lockedEntity, request);
        this.assertPublishDeadline(request.deadline);
        const currentReceipt = this.getSignedCanonicalReceiptOrThrow(
          this.parsePackageOrThrow(lockedEntity.cms_package)
        );
        if (
          currentReceipt.uri !== signedCanonicalReceipt.uri ||
          currentReceipt.content_hash !== signedCanonicalReceipt.content_hash
        ) {
          throw new CustomApiCompliantException(
            409,
            'CMS storage changed while signing; refresh the draft'
          );
        }
        await this.packagesDb.setRecoveryReceipt(
          lockedEntity.id,
          recoveryReceipt,
          txCtx
        );
        await this.consumePublishSignatureOrThrow(
          lockedEntity,
          request,
          signatureVerification,
          txCtx
        );
        const previousPrimary =
          await this.packagesDb.findPrimaryPublishedByProfileIdForUpdate(
            lockedEntity.profile_id,
            txCtx
          );
        this.assertExpectedCurrentPrimary(previousPrimary, {
          expected_current_package_id:
            request.expected_current_package_id ?? null,
          expected_current_package_hash: request.expected_current_package_hash
        });
        await this.packagesDb.markValidating(
          lockedEntity.id,
          publishedAt,
          txCtx
        );
        // Persist the rebuilt package (real signature envelope + real storage)
        // so the served primary package carries decentralized verifiability.
        await this.persistRebuiltPublishPackage(
          lockedEntity.id,
          rebuiltPackage,
          rebuiltCanonicalReceipt,
          publishedAt,
          txCtx
        );
        await this.packagesDb.supersedePrimaryForProfile(
          lockedEntity.profile_id,
          lockedEntity.id,
          publishedAt,
          txCtx
        );
        await this.packagesDb.markPublished(
          lockedEntity.id,
          publishedByProfileId,
          validationResult,
          publishedAt,
          txCtx
        );
        await this.recordPointerEvents(
          [
            this.toPointerEvent({
              eventType: ProfileCmsPointerEventType.PUBLISH,
              entity: lockedEntity,
              previousPackageDbId: previousPrimary?.id ?? null,
              actorProfileId: publishedByProfileId,
              signatureVerification,
              signatureRequest: request,
              storageReceipt: rebuiltCanonicalReceipt,
              createdAt: publishedAt
            }),
            ...(previousPrimary
              ? [
                  this.toPointerEvent({
                    eventType: ProfileCmsPointerEventType.SUPERSEDE,
                    entity: previousPrimary,
                    previousPackageDbId: lockedEntity.id,
                    actorProfileId: publishedByProfileId,
                    signatureVerification,
                    signatureRequest: request,
                    storageReceipt: rebuiltCanonicalReceipt,
                    createdAt: publishedAt
                  })
                ]
              : []),
            this.toPointerEvent({
              eventType: ProfileCmsPointerEventType.SET_PRIMARY,
              entity: lockedEntity,
              previousPackageDbId: previousPrimary?.id ?? null,
              actorProfileId: publishedByProfileId,
              signatureVerification,
              signatureRequest: request,
              storageReceipt: rebuiltCanonicalReceipt,
              createdAt: publishedAt
            })
          ],
          txCtx
        );
      }
    );

    return this.toPackageResponse(
      await this.getPackageEntityOrThrow(entity.id, ctx)
    );
  }

  /**
   * With profile sites on the chain, publish stops before the pointer: the
   * draft keeps the signed publication record's CID, and the answer carries
   * the content core and the record. The person's browser uploads both to
   * the gateway's document store (by its public name, with each CID, so a
   * mismatch is refused), then signs the PROFILE_REPLACE that names them.
   * The follower then marks the package published and writes its events
   * and signature row.
   */
  private async recordChainPublication(
    entity: ProfileCmsPackageEntity,
    manifestBytes: Buffer,
    recoveryReceipt: CmsStorageReceiptV1,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    const publicationCid = cmsCidFromBytes(manifestBytes);
    await this.packagesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const txCtx: RequestContext = { ...ctx, connection };
        const locked = await this.packagesDb.findByIdForUpdate(
          entity.id,
          txCtx
        );
        if (!locked) {
          throw new NotFoundException(
            `Profile CMS package ${entity.id} was not found`
          );
        }
        if (locked.publication_cid) {
          // A concurrent click recorded its publication first; keep it.
          return;
        }
        this.assertDraftCanBePublished(locked);
        this.assertExpectedHashes(locked, {
          expected_package_hash: entity.package_hash,
          expected_payload_hash: entity.payload_hash
        } as PublishProfileCmsPackageRequest);
        await this.packagesDb.recordPublication(
          locked.id,
          publicationCid,
          recoveryReceipt,
          Time.currentMillis(),
          txCtx
        );
      }
    );
    const recorded = await this.getPackageEntityOrThrow(entity.id, ctx);
    return {
      ...this.toPackageResponse(recorded),
      chain_documents: await this.chainDocuments(recorded, {
        cid: publicationCid,
        bytes: manifestBytes
      })
    };
  }

  /**
   * The two files a chain publish names, each checked against its CID: the
   * content core, rebuilt from the stored package (its CID is the package
   * hash's), and the signed publication record (`publication_cid`), from
   * this request or else from the storage it was recorded in.
   */
  private async chainDocuments(
    entity: ProfileCmsPackageEntity,
    justSigned?: { readonly cid: string; readonly bytes: Buffer }
  ): Promise<ProfileCmsChainDocumentsResponse> {
    const core = this.contentCore(entity);
    const publicationCid = entity.publication_cid;
    if (!publicationCid) {
      throw new CustomApiCompliantException(
        500,
        'The package holds no publication record',
        'cms_publication_missing'
      );
    }
    const publicationBytes =
      justSigned?.cid === publicationCid
        ? justSigned.bytes
        : await this.storedPublicationRecord(entity, publicationCid);
    return {
      content_core: {
        cid: core.cid,
        bytes_base64: core.bytes.toString('base64')
      },
      publication: {
        cid: publicationCid,
        bytes_base64: publicationBytes.toString('base64')
      }
    };
  }

  /** Refuses a file the gateway's document store won't take (413). */
  private assertChainUploadable(files: readonly Buffer[]): void {
    if (files.some((bytes) => bytes.length > CHAIN_DOCUMENT_MAX_BYTES)) {
      throw new CustomApiCompliantException(
        413,
        `The site is too large for the 6529 chain's document store (${CHAIN_DOCUMENT_MAX_BYTES} bytes a file)`,
        'cms_chain_document_too_large'
      );
    }
  }

  /** The content core, rebuilt from the stored package; its CID is the package hash's. */
  private contentCore(entity: ProfileCmsPackageEntity): {
    readonly cid: string;
    readonly bytes: Buffer;
  } {
    const bytes = Buffer.from(
      canonicalizeJson(
        toPackageHashInput(this.parsePackageOrThrow(entity.cms_package))
      ),
      'utf8'
    );
    const cid = cmsCidFromHash(entity.package_hash);
    if (cmsCidFromBytes(bytes) !== cid) {
      throw new CustomApiCompliantException(
        500,
        'The content core does not match the package hash',
        'cms_core_mismatch'
      );
    }
    return { cid, bytes };
  }

  /** The publication record from the storage its recovery receipt names. */
  private async storedPublicationRecord(
    entity: ProfileCmsPackageEntity,
    publicationCid: string
  ): Promise<Buffer> {
    const receipt = entity.recovery_receipt as CmsStorageReceiptV1 | null;
    if (!receipt) {
      throw new CustomApiCompliantException(
        500,
        'The package holds no publication record receipt',
        'cms_publication_missing'
      );
    }
    let bytes: Buffer;
    try {
      bytes = await this.publicationStorage.verify(receipt);
    } catch (error) {
      if (
        error instanceof CustomApiCompliantException &&
        error.code === 'cms_storage_hash_mismatch'
      ) {
        throw new CustomApiCompliantException(
          502,
          'The stored publication record does not match its receipt',
          'cms_publication_mismatch'
        );
      }
      throw new CustomApiCompliantException(
        503,
        "The publication record can't be read from storage now; publish again shortly",
        'cms_check_unavailable'
      );
    }
    if (cmsCidFromBytes(bytes) !== publicationCid) {
      throw new CustomApiCompliantException(
        502,
        'The stored publication record does not match its CID',
        'cms_publication_mismatch'
      );
    }
    return bytes;
  }

  /**
   * With profile sites on the chain the person rolls back with
   * PROFILE_REPLACE. Before they sign, the target gets the check the index
   * will run on it, since a version the index refuses would take the site
   * offline, and the handle check public reads run, since a version
   * published under a former handle isn't served. Answers 409
   * cms_pointer_on_chain when the target passes (move it on the chain), 409
   * cms_profile_changed for a former handle, 422
   * cms_rollback_target_refused when the index would refuse it, and 503
   * cms_check_unavailable when its files or a Safe can't be read now.
   */
  private async refuseRollbackOnChain(
    id: string,
    ctx: RequestContext
  ): Promise<never> {
    const target = await this.getPackageEntityOrThrow(id, ctx);
    this.assertCanManageProfile(target.profile_id, ctx.authenticationContext);
    this.assertPackageCanBecomePrimary(target);
    const profile = await this.getProfileIdentityOrThrow(
      target.profile_id,
      ctx
    );
    this.assertCurrentProfileBinding(target, profile.handle);
    if (!target.publication_cid) {
      throw new CustomApiCompliantException(
        422,
        "This version has no signed publication record, so it can't be the site on the 6529 Network.",
        'cms_rollback_target_refused'
      );
    }
    const port = this.chainPort();
    const pkg = cmsCidFromHash(target.package_hash);
    const [publicationBytes, packageBytes] = await Promise.all([
      port.getDocBytes(target.publication_cid),
      port.getDocBytes(pkg)
    ]);
    const now = Time.currentMillis();
    const check = await checkProfileCmsPublication(
      {
        primary: { publication: target.publication_cid, package: pkg },
        publicationBytes,
        packageBytes,
        profileId: target.profile_id,
        wallets: [],
        // A version published before: the index accepts its signer, as here.
        signerAccepted: true,
        checkedAtMs: now
      },
      this.safeVerifierAt(now)
    );
    if (!check.ok && isRetryablePublicationReason(check.reason)) {
      throw new CustomApiCompliantException(
        503,
        "This version's files can't be checked right now. Try again shortly.",
        'cms_check_unavailable'
      );
    }
    if (!check.ok) {
      throw new CustomApiCompliantException(
        422,
        `This version can't be the site on the 6529 Network (${check.reason}).`,
        'cms_rollback_target_refused'
      );
    }
    throw new CustomApiCompliantException(
      409,
      'Profile sites now change on the 6529 Network. Reload the page to continue.',
      'cms_pointer_on_chain'
    );
  }

  async rollbackPrimary(
    id: string,
    request: RollbackProfileCmsPackageRequest,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    if (this.features.isProfileCmsChainPointerEnabled()) {
      return this.refuseRollbackOnChain(id, ctx);
    }
    this.assertPointerCanMoveHere();
    const target = await this.getPackageEntityOrThrow(id, ctx);
    this.assertCanManageProfile(target.profile_id, ctx.authenticationContext);
    this.assertPackageCanBecomePrimary(target);
    const profile = await this.getProfileIdentityOrThrow(
      target.profile_id,
      ctx
    );
    this.assertCurrentProfileBinding(target, profile.handle);
    const actorProfileId = this.getLoggedInProfileId(ctx.authenticationContext);
    const now = Time.currentMillis();

    await this.packagesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        this.assertNotFrozenAtCommit(connection);
        const txCtx: RequestContext = { ...ctx, connection };
        const lockedHandle = await this.packagesDb.lockProfilePackagesForUpdate(
          target.profile_id,
          txCtx
        );
        const lockedTarget = await this.packagesDb.findByIdForUpdate(
          target.id,
          txCtx
        );
        if (!lockedTarget) {
          throw new NotFoundException(
            `Profile CMS package ${target.id} was not found`
          );
        }
        this.assertCurrentProfileBinding(lockedTarget, lockedHandle);
        this.assertPackageCanBecomePrimary(lockedTarget);
        const currentPrimary =
          await this.packagesDb.findPrimaryPublishedByProfileIdForUpdate(
            lockedTarget.profile_id,
            txCtx
          );
        this.assertExpectedCurrentPrimary(currentPrimary, request);
        if (currentPrimary?.id === lockedTarget.id) {
          throw new BadRequestException(
            'Target CMS package is already primary'
          );
        }
        await this.packagesDb.supersedePrimaryForProfile(
          lockedTarget.profile_id,
          lockedTarget.id,
          now,
          txCtx
        );
        await this.packagesDb.markPrimary(lockedTarget.id, now, txCtx);
        await this.recordPointerEvents(
          [
            this.toPointerEvent({
              eventType: ProfileCmsPointerEventType.ROLLBACK,
              entity: lockedTarget,
              previousPackageDbId: currentPrimary?.id ?? null,
              actorProfileId,
              createdAt: now
            }),
            ...(currentPrimary
              ? [
                  this.toPointerEvent({
                    eventType: ProfileCmsPointerEventType.SUPERSEDE,
                    entity: currentPrimary,
                    previousPackageDbId: lockedTarget.id,
                    actorProfileId,
                    createdAt: now
                  })
                ]
              : []),
            this.toPointerEvent({
              eventType: ProfileCmsPointerEventType.SET_PRIMARY,
              entity: lockedTarget,
              previousPackageDbId: currentPrimary?.id ?? null,
              actorProfileId,
              createdAt: now
            })
          ],
          txCtx
        );
      }
    );

    return this.toPackageResponse(
      await this.getPackageEntityOrThrow(target.id, ctx)
    );
  }

  async unpublishPackage(
    id: string,
    request: RollbackProfileCmsPackageRequest,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    this.assertPointerCanMoveHere();
    const entity = await this.getPackageEntityOrThrow(id, ctx);
    this.assertCanManageProfile(entity.profile_id, ctx.authenticationContext);
    if (
      request.expected_current_package_id !== id ||
      request.expected_current_package_hash !== entity.package_hash
    ) {
      throw new CustomApiCompliantException(
        409,
        'Expected current package does not match'
      );
    }
    await this.packagesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        this.assertNotFrozenAtCommit(connection);
        const txCtx = { ...ctx, connection };
        await this.packagesDb.lockProfilePackagesForUpdate(
          entity.profile_id,
          txCtx
        );
        const target = await this.packagesDb.findByIdForUpdate(id, txCtx);
        if (!target) throw new NotFoundException('CMS package not found');
        const current =
          await this.packagesDb.findPrimaryPublishedByProfileIdForUpdate(
            entity.profile_id,
            txCtx
          );
        if (
          !current &&
          target.status === ProfileCmsPackageStatus.SUPERSEDED &&
          target.production_valid
        ) {
          const events = await this.pointerEventsDb.listByPackageId(
            target.id,
            txCtx
          );
          if (
            events.at(-1)?.event_type === ProfileCmsPointerEventType.UNPUBLISH
          )
            return;
        }
        this.assertExpectedCurrentPrimary(current, request);
        await this.packagesDb.unpublish(id, Time.currentMillis(), txCtx);
        await this.recordPointerEvents(
          [
            this.toPointerEvent({
              eventType: ProfileCmsPointerEventType.UNPUBLISH,
              entity: target,
              previousPackageDbId: target.id,
              actorProfileId: this.getLoggedInProfileId(
                ctx.authenticationContext
              ),
              createdAt: Time.currentMillis()
            })
          ],
          txCtx
        );
      }
    );
    return this.toPackageResponse(await this.getPackageEntityOrThrow(id, ctx));
  }

  async archivePackage(
    id: string,
    request: ArchiveProfileCmsPackageRequest,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    this.assertNotFrozen();
    const entity = await this.getPackageEntityOrThrow(id, ctx);
    this.assertCanManageProfile(entity.profile_id, ctx.authenticationContext);
    this.assertExpectedPackageHash(entity, request.expected_package_hash);
    if (entity.is_primary) {
      throw new BadRequestException(
        'Primary CMS package must be rolled back before archive'
      );
    }
    if (entity.status === ProfileCmsPackageStatus.ARCHIVED) {
      throw new BadRequestException('CMS package is already archived');
    }
    const archivedAt = Time.currentMillis();
    const actorProfileId = this.getLoggedInProfileId(ctx.authenticationContext);
    await this.packagesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        this.assertNotFrozenAtCommit(connection);
        const txCtx: RequestContext = { ...ctx, connection };
        const lockedEntity = await this.packagesDb.findByIdForUpdate(
          entity.id,
          txCtx
        );
        if (!lockedEntity) {
          throw new NotFoundException(
            `Profile CMS package ${entity.id} was not found`
          );
        }
        this.assertExpectedPackageHash(
          lockedEntity,
          request.expected_package_hash
        );
        if (lockedEntity.is_primary) {
          throw new BadRequestException(
            'Primary CMS package must be rolled back before archive'
          );
        }
        await this.packagesDb.archive(lockedEntity.id, archivedAt, txCtx);
        await this.recordPointerEvents(
          [
            this.toPointerEvent({
              eventType: ProfileCmsPointerEventType.ARCHIVE,
              entity: lockedEntity,
              previousPackageDbId: null,
              actorProfileId,
              createdAt: archivedAt
            })
          ],
          txCtx
        );
      }
    );
    return this.toPackageResponse(await this.getPackageEntityOrThrow(id, ctx));
  }

  async uploadToStorage(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageStorageUploadResponse> {
    const entity = await this.getPackageEntityOrThrow(id, ctx);
    this.assertCanManageProfile(entity.profile_id, ctx.authenticationContext);
    this.assertDraftCanBePublished(entity);

    const cmsPackage = this.parsePackageOrThrow(entity.cms_package);
    this.assertStoredPackageHashMatches(cmsPackage, entity);

    const existingReceipt = this.findCanonicalArweaveReceipt(
      cmsPackage,
      entity.package_hash
    );
    if (existingReceipt) {
      return { receipt: existingReceipt };
    }

    const canonicalBytes = Buffer.from(
      canonicalizeJson(toPackageHashInput(cmsPackage)),
      'utf8'
    );
    const receipt = await this.publicationStorage.upload(
      {
        operationKey: `${entity.id}:core:${entity.package_hash}`,
        profileId: entity.profile_id,
        packageDbId: entity.id,
        bytes: canonicalBytes
      },
      ctx
    );

    return this.packagesDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const txCtx: RequestContext = { ...ctx, connection };
        const lockedEntity = await this.packagesDb.findByIdForUpdate(
          entity.id,
          txCtx
        );
        if (!lockedEntity) {
          throw new NotFoundException(
            `Profile CMS package ${entity.id} was not found`
          );
        }
        this.assertDraftCanBePublished(lockedEntity);
        const lockedPackage = this.parsePackageOrThrow(
          lockedEntity.cms_package
        );
        this.assertStoredPackageHashMatches(lockedPackage, lockedEntity);
        if (lockedEntity.package_hash !== entity.package_hash) {
          throw new BadRequestException(
            'CMS package hash does not match the stored draft; refusing to upload'
          );
        }
        const concurrentReceipt = this.findCanonicalArweaveReceipt(
          lockedPackage,
          lockedEntity.package_hash
        );
        if (concurrentReceipt) {
          return { receipt: concurrentReceipt };
        }
        await this.persistStorageReceipt(
          lockedEntity,
          lockedPackage,
          receipt,
          txCtx
        );
        return { receipt };
      }
    );
  }

  private assertStoredPackageHashMatches(
    cmsPackage: CmsPackageV1,
    entity: ProfileCmsPackageEntity
  ): void {
    if (computeCmsPackageHash(cmsPackage) !== entity.package_hash) {
      throw new BadRequestException(
        'CMS package hash does not match the stored draft; refusing to upload'
      );
    }
  }

  private findCanonicalArweaveReceipt(
    cmsPackage: CmsPackageV1,
    packageHash: string
  ): CmsStorageReceiptV1 | undefined {
    return cmsPackage.storage.find(
      (receipt) =>
        receipt.provider === 'arweave' &&
        receipt.canonical &&
        receipt.content_hash === packageHash
    );
  }

  private async persistStorageReceipt(
    entity: ProfileCmsPackageEntity,
    cmsPackage: CmsPackageV1,
    receipt: CmsStorageReceiptV1,
    ctx: RequestContext
  ): Promise<void> {
    const otherReceipts = cmsPackage.storage.filter(
      (existing) => existing.provider !== 'fixture' && !existing.canonical
    );
    const updatedPackage: CmsPackageV1 = {
      ...cmsPackage,
      storage: [...otherReceipts, receipt]
    };
    await this.packagesDb.updateStorageReceipt(
      {
        id: entity.id,
        cms_package: updatedPackage,
        storage_receipts: updatedPackage.storage,
        storage_provider: receipt.provider,
        storage_uri: receipt.uri,
        storage_content_hash: receipt.content_hash,
        storage_provider_content_id: receipt.provider_content_id ?? null,
        storage_recorded_at: receipt.recorded_at,
        storage_pinned: receipt.pinned ?? null,
        storage_canonical: receipt.canonical ?? null,
        updated_at: Time.currentMillis()
      },
      ctx
    );
  }

  async exportPackage(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageExportResponse> {
    const entity = await this.getReadablePackageEntityOrThrow(id, ctx);
    const pointerEvents = await this.pointerEventsDb.listByPackageId(
      entity.id,
      ctx
    );
    return this.toExportResponse(entity, pointerEvents);
  }

  async listForProfile(
    profileId: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse[]> {
    const includePrivate = this.canManageProfile(
      profileId,
      ctx.authenticationContext
    );
    const packages = await this.packagesDb.listByProfile(
      profileId,
      includePrivate,
      ctx
    );
    return packages
      .filter((entity) => includePrivate || this.isPublicPackage(entity))
      .map((entity) => this.toPackageResponse(entity));
  }

  async getPrimaryByHandle(
    handle: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPrimaryPackageResponse> {
    const profile = await this.getProfileIdentityOrThrow(handle, ctx);
    const entity = await this.packagesDb.findPrimaryPublishedByProfileId(
      profile.id,
      ctx
    );
    if (
      !entity ||
      !this.isPublicPackage(entity) ||
      entity.profile_handle.toLowerCase() !== profile.handle.toLowerCase()
    ) {
      throw new NotFoundException(
        `Identity ${handle} has no primary published CMS package`
      );
    }
    return this.toPrimaryPackageResponse(entity);
  }

  async getById(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    return this.toReadablePackageResponse(
      await this.getPackageEntityOrThrow(id, ctx),
      ctx
    );
  }

  async getByVersion(
    profileId: string,
    packageId: string,
    version: number,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    const entity = await this.packagesDb.findByVersion(
      profileId,
      packageId,
      version,
      ctx
    );
    if (!entity) {
      throw new NotFoundException(
        `Profile CMS package ${packageId} v${version} was not found`
      );
    }
    return this.toReadablePackageResponse(entity, ctx);
  }

  async getByHash(
    packageHash: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageResponse> {
    const entities = await this.packagesDb.findByHash(packageHash, ctx);
    const publicEntity = entities.find((entity) =>
      this.isPublicPackage(entity)
    );
    if (publicEntity) {
      return this.toPackageResponse(publicEntity);
    }
    const privateEntity = (
      await this.packagesDb.findAllByHash(packageHash, ctx)
    ).find((entity) =>
      this.canManageProfile(entity.profile_id, ctx.authenticationContext)
    );
    if (privateEntity) {
      return this.toPackageResponse(privateEntity);
    }
    throw new NotFoundException(
      `Profile CMS package ${packageHash} was not found`
    );
  }

  private toReadablePackageResponse(
    entity: ProfileCmsPackageEntity,
    ctx: RequestContext
  ): ProfileCmsPackageResponse {
    return this.toPackageResponse(
      this.getReadablePackageEntityOrThrowFromEntity(entity, ctx)
    );
  }

  private getReadablePackageEntityOrThrowFromEntity(
    entity: ProfileCmsPackageEntity,
    ctx: RequestContext
  ): ProfileCmsPackageEntity {
    if (
      entity.status === ProfileCmsPackageStatus.PUBLISHED &&
      this.isPublicPackage(entity)
    ) {
      return entity;
    }

    if (!this.canManageProfile(entity.profile_id, ctx.authenticationContext)) {
      throw new NotFoundException(
        `Profile CMS package ${entity.id} was not found`
      );
    }
    return entity;
  }

  private async getReadablePackageEntityOrThrow(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity> {
    return this.getReadablePackageEntityOrThrowFromEntity(
      await this.getPackageEntityOrThrow(id, ctx),
      ctx
    );
  }

  private async getPackageEntityOrThrow(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity> {
    const entity = await this.packagesDb.findById(id, ctx);
    if (!entity) {
      throw new NotFoundException(`Profile CMS package ${id} was not found`);
    }
    return entity;
  }

  private async markPublishFailed(
    id: string,
    validationResult: CmsValidationResultV1,
    validationError: string,
    ctx: RequestContext
  ): Promise<void> {
    await this.packagesDb.recordDraftFailure(
      id,
      validationResult,
      validationError,
      Time.currentMillis(),
      ctx
    );
  }

  private buildPublishFailureValidation(
    entity: ProfileCmsPackageEntity
  ): CmsValidationResultV1 {
    return validateCmsPackageV1(entity.cms_package, {
      allowFixtureSignatures: false,
      allowFixtureStorage: false,
      enforceHashes: true
    });
  }

  private getSignedCanonicalReceiptOrThrow(
    storedPackage: CmsPackageV1
  ): CmsStorageReceiptV1 {
    const canonicalReceipts = storedPackage.storage.filter(
      (receipt) => receipt.canonical
    );
    if (canonicalReceipts.length !== 1) {
      throw new BadRequestException(
        'CMS package must have exactly one canonical storage receipt to publish'
      );
    }
    return canonicalReceipts[0];
  }

  private buildRebuiltPublishPackage(
    storedPackage: CmsPackageV1,
    signatureVerification: ProfileCmsPublishSignatureVerificationResult,
    signatureRequest: ProfileCmsPublishSignatureRequest
  ): CmsPackageV1 {
    if (!signatureVerification.signer_address) {
      throw new BadRequestException('CMS publish signature signer is missing');
    }
    return {
      ...storedPackage,
      signatures: [
        this.buildPublishSignatureEnvelope(
          signatureVerification,
          signatureRequest
        )
      ],
      // Drop every fixture-provider receipt; keep the real receipts (including
      // the real canonical one the storage validator will re-check).
      storage: storedPackage.storage.filter(
        (receipt) => receipt.provider !== 'fixture'
      )
    };
  }

  private buildPublishSignatureEnvelope(
    signatureVerification: ProfileCmsPublishSignatureVerificationResult,
    signatureRequest: ProfileCmsPublishSignatureRequest
  ): CmsSignatureEnvelopeV1 {
    return {
      type: 'eip712',
      signer: signatureVerification.signer_address as string,
      signature: signatureRequest.signature,
      signed_at: this.getCurrentIsoDate(),
      domain: {
        ...signatureVerification.typed_data.domain,
        typed_data_hash: signatureVerification.typed_data_hash
      }
    };
  }

  private async persistRebuiltPublishPackage(
    id: string,
    rebuiltPackage: CmsPackageV1,
    canonicalReceipt: CmsStorageReceiptV1,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    await this.packagesDb.updateStorageReceipt(
      {
        id,
        cms_package: rebuiltPackage,
        storage_receipts: rebuiltPackage.storage,
        storage_provider: canonicalReceipt.provider,
        storage_uri: canonicalReceipt.uri,
        storage_content_hash: canonicalReceipt.content_hash,
        storage_provider_content_id:
          canonicalReceipt.provider_content_id ?? null,
        storage_recorded_at: canonicalReceipt.recorded_at,
        storage_pinned: canonicalReceipt.pinned ?? null,
        storage_canonical: canonicalReceipt.canonical ?? null,
        updated_at: now
      },
      ctx
    );
  }

  private toDraftPackage(cmsPackage: CmsPackageV1): CmsPackageV1 {
    const recordedAt = this.getCurrentIsoDate();
    return {
      ...cmsPackage,
      signatures: [
        {
          type: 'fixture',
          signer: 'fixture',
          signature: 'fixture',
          signed_at: recordedAt
        }
      ],
      storage: [
        {
          provider: 'fixture',
          uri: 'https://6529.io/profile-cms/draft',
          content_hash: cmsPackage.integrity.package_hash,
          canonical: false,
          recorded_at: recordedAt
        }
      ]
    };
  }

  private parsePackageOrThrow(input: unknown): CmsPackageV1 {
    const parsed = cmsPackageSchema.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException('CMS package does not match V1 schema');
    }
    return parsed.data;
  }

  private async getProfileIdentityOrThrow(
    profileId: string,
    ctx: RequestContext
  ): Promise<ProfileHandleIdentity> {
    const identity =
      await this.identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: profileId },
        ctx
      );
    if (!identity?.handle || !identity.id || !identity.primary_wallet) {
      throw new NotFoundException(`Identity ${profileId} not found`);
    }
    const wallets = new Set(
      [
        identity.primary_wallet,
        ...(identity.wallets ?? []).map((it) => it.wallet)
      ]
        .map((wallet) => normalizeWallet(wallet))
        .filter((wallet): wallet is string => !!wallet)
    );
    return {
      id: identity.id,
      handle: identity.handle,
      wallets
    };
  }

  private assertCurrentProfileBinding(
    entity: ProfileCmsPackageEntity,
    handle: string
  ): void {
    const cmsPackage = this.parsePackageOrThrow(entity.cms_package);
    if (
      entity.profile_handle.toLowerCase() !== handle.toLowerCase() ||
      entity.primary_path !== `/${handle}/index.html` ||
      cmsPackage.profile.handle.toLowerCase() !== handle.toLowerCase() ||
      (cmsPackage.profile.profile_id &&
        cmsPackage.profile.profile_id !== entity.profile_id)
    ) {
      throw new CustomApiCompliantException(
        409,
        'Identity handle changed; save a new draft before publishing',
        'cms_profile_changed'
      );
    }
  }

  private assertPackageProfileMatches(
    cmsPackage: CmsPackageV1,
    profile: ProfileHandleIdentity
  ): void {
    if (
      cmsPackage.profile.profile_id &&
      cmsPackage.profile.profile_id !== profile.id
    ) {
      throw new BadRequestException(
        'CMS package profile_id does not match request'
      );
    }
    if (
      cmsPackage.profile.handle.toLowerCase() !== profile.handle.toLowerCase()
    ) {
      throw new BadRequestException(
        'CMS package handle does not match identity'
      );
    }
  }

  private assertPackageWalletsMatch(
    cmsPackage: CmsPackageV1,
    profile: ProfileHandleIdentity
  ): void {
    const packagePrimaryWallet = normalizeWallet(
      cmsPackage.profile.primary_wallet
    );
    if (!packagePrimaryWallet || !profile.wallets.has(packagePrimaryWallet)) {
      throw new BadRequestException(
        'CMS package primary_wallet does not belong to the identity'
      );
    }
    cmsPackage.signatures
      .filter((signature) => signature.type === 'eip712')
      .forEach((signature) => {
        const signer = normalizeWallet(signature.signer);
        if (!signer || !profile.wallets.has(signer)) {
          throw new BadRequestException(
            'CMS package eip712 signer does not belong to the identity'
          );
        }
      });
  }

  private assertSignerWalletMatchesProfile(
    signerAddress: string | null,
    profile: ProfileHandleIdentity
  ): void {
    if (!signerAddress || !profile.wallets.has(signerAddress)) {
      throw new BadRequestException(
        'CMS publish signature signer does not belong to the identity'
      );
    }
  }

  private assertCanManageProfile(
    profileId: string,
    authenticationContext: AuthenticationContext | undefined
  ): void {
    if (!this.canManageProfile(profileId, authenticationContext)) {
      throw new ForbiddenException(
        'You cannot manage CMS packages for this identity'
      );
    }
  }

  private getLoggedInProfileId(
    authenticationContext: AuthenticationContext | undefined
  ): string {
    const loggedInProfileId =
      authenticationContext?.getLoggedInUsersProfileId();
    if (!loggedInProfileId) {
      throw new ForbiddenException(
        'You cannot manage CMS packages for this identity'
      );
    }
    return loggedInProfileId;
  }

  private canManageProfile(
    profileId: string,
    authenticationContext: AuthenticationContext | undefined
  ): boolean {
    return (
      authenticationContext?.getActingAsId() === profileId &&
      authenticationContext.hasRightsTo(ProfileProxyActionType.PUBLISH_CMS)
    );
  }

  private assertExpectedHashes(
    entity: ProfileCmsPackageEntity,
    request: PublishProfileCmsPackageRequest
  ): void {
    if (
      request.expected_package_hash &&
      request.expected_package_hash !== entity.package_hash
    ) {
      throw new BadRequestException(
        'Expected package hash does not match draft'
      );
    }
    if (
      request.expected_payload_hash &&
      request.expected_payload_hash !== entity.payload_hash
    ) {
      throw new BadRequestException(
        'Expected payload hash does not match draft'
      );
    }
  }

  private assertExpectedPackageHash(
    entity: ProfileCmsPackageEntity,
    expectedPackageHash: string | undefined
  ): void {
    if (expectedPackageHash && expectedPackageHash !== entity.package_hash) {
      throw new BadRequestException(
        'Expected package hash does not match CMS package'
      );
    }
  }

  private assertExpectedCurrentPrimary(
    currentPrimary: ProfileCmsPackageEntity | null,
    request: RollbackProfileCmsPackageRequest
  ): void {
    if (!currentPrimary && request.expected_current_package_id === null) return;
    if (!currentPrimary) {
      throw new CustomApiCompliantException(
        409,
        'Identity has no current primary package'
      );
    }
    if (currentPrimary.id !== request.expected_current_package_id) {
      throw new CustomApiCompliantException(
        409,
        'Expected current package id mismatch',
        'cms_primary_changed'
      );
    }
    if (
      request.expected_current_package_hash &&
      currentPrimary.package_hash !== request.expected_current_package_hash
    ) {
      throw new CustomApiCompliantException(
        409,
        'Expected current package hash mismatch',
        'cms_primary_changed'
      );
    }
  }

  private isCompletedPublishRetry(
    entity: ProfileCmsPackageEntity,
    request: PublishProfileCmsPackageRequest
  ): boolean {
    if (
      !entity.production_valid ||
      !entity.published_at ||
      ![
        ProfileCmsPackageStatus.PUBLISHED,
        ProfileCmsPackageStatus.SUPERSEDED
      ].includes(entity.status)
    )
      return false;
    this.assertExpectedHashes(entity, request);
    return this.parsePackageOrThrow(entity.cms_package).signatures.some(
      (envelope) => envelope.signature === request.signature
    );
  }

  /**
   * With profile sites on the chain: a draft that already holds a signed
   * publication record for these hashes, waiting for the person's
   * PROFILE_REPLACE. Only a draft: the archive import fills
   * `publication_cid` on packages published before the switch, and
   * publishing one of those again must not act as a rollback.
   */
  private isRecordedChainPublication(
    entity: ProfileCmsPackageEntity,
    request: PublishProfileCmsPackageRequest
  ): boolean {
    if (
      !this.features.isProfileCmsChainPointerEnabled() ||
      entity.status !== ProfileCmsPackageStatus.DRAFT ||
      !entity.publication_cid
    ) {
      return false;
    }
    this.assertExpectedHashes(entity, request);
    return true;
  }

  private assertDraftCanBePublished(entity: ProfileCmsPackageEntity): void {
    if (entity.status !== ProfileCmsPackageStatus.DRAFT) {
      throw new BadRequestException('Only draft CMS packages can be published');
    }
  }

  private assertPackageCanBecomePrimary(entity: ProfileCmsPackageEntity): void {
    if (
      entity.status !== ProfileCmsPackageStatus.PUBLISHED &&
      entity.status !== ProfileCmsPackageStatus.SUPERSEDED
    ) {
      throw new BadRequestException(
        'Only published or superseded CMS packages can become primary'
      );
    }
    if (
      !entity.production_valid ||
      !this.isProductionSafePackage(entity.cms_package)
    ) {
      throw new BadRequestException(
        'Only production-valid CMS packages can become primary'
      );
    }
  }

  private assertPublishSignatureRequest(
    request: PublishProfileCmsPackageRequest
  ): asserts request is PublishProfileCmsPackageRequest &
    ProfileCmsPublishSignatureRequest {
    if (!request.signer_address || !request.signature) {
      throw new BadRequestException('CMS publish signature is required');
    }
    if (!Number.isInteger(request.chain_id) || request.chain_id < 1) {
      throw new BadRequestException('CMS publish chain_id is invalid');
    }
  }

  private assertPublishDeadline(deadline: number): void {
    const now = Time.currentMillis();
    if (!Number.isInteger(deadline) || deadline < now) {
      throw new BadRequestException('CMS publish signature is expired');
    }
    if (deadline > now + PROFILE_CMS_PUBLISH_MAX_DEADLINE_MS) {
      throw new BadRequestException(
        'CMS publish signature deadline is too far in the future'
      );
    }
  }

  private assertPublishSignatureVerified(
    result: ProfileCmsPublishSignatureVerificationResult
  ): void {
    if (!result.valid) {
      throw new BadRequestException(
        `CMS publish signature is invalid: ${result.reason ?? 'unknown'}`
      );
    }
  }

  private getValidationErrorMessage(result: CmsValidationResultV1): string {
    return result.issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => issue.code)
      .sort((left, right) => left.localeCompare(right))
      .join(', ');
  }

  private isPublicPackage(entity: ProfileCmsPackageEntity): boolean {
    return (
      entity.status === ProfileCmsPackageStatus.PUBLISHED &&
      entity.production_valid &&
      this.isProductionSafePackage(entity.cms_package)
    );
  }

  private isProductionSafePackage(input: unknown): boolean {
    if (!isRecord(input)) {
      return false;
    }
    const signatures = input.signatures;
    const storage = input.storage;
    return (
      Array.isArray(signatures) &&
      signatures.every(
        (signature) => isRecord(signature) && signature.type !== 'fixture'
      ) &&
      Array.isArray(storage) &&
      storage.every(
        (receipt) => isRecord(receipt) && receipt.provider !== 'fixture'
      )
    );
  }

  private getIndexedStorageReceipt(
    cmsPackage: CmsPackageV1
  ): CmsPackageV1['storage'][number] | undefined {
    return (
      cmsPackage.storage.find((receipt) => receipt.canonical) ??
      cmsPackage.storage.find(
        (receipt) =>
          receipt.provider === 'ipfs' || receipt.provider === 'arweave'
      ) ??
      cmsPackage.storage[0]
    );
  }

  private async recordPointerEvents(
    events: ProfileCmsPointerEventEntity[],
    ctx: RequestContext
  ): Promise<void> {
    for (let index = 0; index < events.length; index++) {
      const event = events[index];
      await this.pointerEventsDb.insert(
        {
          ...event,
          event_sequence: index
        },
        ctx
      );
    }
  }

  private async consumePublishSignatureOrThrow(
    entity: ProfileCmsPackageEntity,
    request: ProfileCmsPublishSignatureRequest,
    signatureVerification: ProfileCmsPublishSignatureVerificationResult,
    ctx: RequestContext
  ): Promise<void> {
    if (!signatureVerification.signer_address) {
      throw new BadRequestException('CMS publish signature signer is missing');
    }
    const consumed = await this.publishSignaturesDb.insertConsumed(
      {
        id: randomUUID(),
        typed_data_hash: signatureVerification.typed_data_hash,
        profile_id: entity.profile_id,
        package_db_id: entity.id,
        package_id: entity.package_id,
        package_version: entity.version,
        package_hash: entity.package_hash,
        signer_address: signatureVerification.signer_address,
        deadline: request.deadline,
        created_at: Time.currentMillis()
      },
      ctx
    );
    if (!consumed) {
      throw new BadRequestException(
        'CMS publish signature has already been consumed'
      );
    }
  }

  private toPointerEvent({
    eventType,
    entity,
    previousPackageDbId,
    actorProfileId,
    signatureVerification,
    signatureRequest,
    storageReceipt,
    createdAt
  }: {
    readonly eventType: ProfileCmsPointerEventType;
    readonly entity: ProfileCmsPackageEntity;
    readonly previousPackageDbId: string | null;
    readonly actorProfileId: string;
    readonly signatureVerification?: ProfileCmsPublishSignatureVerificationResult;
    readonly signatureRequest?: ProfileCmsPublishSignatureRequest;
    readonly storageReceipt?: CmsPackageV1['storage'][number];
    readonly createdAt: number;
  }): ProfileCmsPointerEventEntity {
    return {
      id: randomUUID(),
      event_type: eventType,
      profile_id: entity.profile_id,
      profile_handle: entity.profile_handle,
      package_db_id: entity.id,
      package_id: entity.package_id,
      package_version: entity.version,
      package_hash: entity.package_hash,
      payload_hash: entity.payload_hash,
      previous_package_db_id: previousPackageDbId,
      actor_profile_id: actorProfileId,
      signer_address: signatureVerification?.signer_address ?? null,
      signature: signatureRequest?.signature ?? null,
      typed_data: signatureVerification?.typed_data ?? null,
      typed_data_hash: signatureVerification?.typed_data_hash ?? null,
      storage_receipt: storageReceipt ?? null,
      event_sequence: 0,
      created_at: createdAt
    };
  }

  private toPackageResponse(
    entity: ProfileCmsPackageEntity
  ): ProfileCmsPackageResponse {
    return {
      id: entity.id,
      is_primary: entity.is_primary,
      ...(entity.recovery_receipt
        ? { recovery_receipt: entity.recovery_receipt }
        : {}),
      package: entity.cms_package,
      profile_id: entity.profile_id,
      profile_handle: entity.profile_handle,
      package_id: entity.package_id,
      version: entity.version,
      status: entity.status.toLowerCase(),
      package_hash: entity.package_hash,
      payload_hash: entity.payload_hash,
      updated_at: entity.updated_at,
      created_at: entity.created_at,
      ...(entity.published_at ? { published_at: entity.published_at } : {}),
      ...(entity.publication_cid
        ? { publication_cid: entity.publication_cid }
        : {})
    };
  }

  private toPrimaryPackageResponse(
    entity: ProfileCmsPackageEntity
  ): ProfileCmsPrimaryPackageResponse {
    return {
      package: entity.cms_package,
      package_id: entity.package_id,
      version: entity.version,
      package_hash: entity.package_hash,
      payload_hash: entity.payload_hash,
      updated_at: entity.updated_at,
      ...(entity.published_at ? { published_at: entity.published_at } : {})
    };
  }

  private toExportResponse(
    entity: ProfileCmsPackageEntity,
    pointerEvents: ProfileCmsPointerEventEntity[]
  ): ProfileCmsPackageExportResponse {
    return {
      package: entity.cms_package,
      package_id: entity.package_id,
      package_db_id: entity.id,
      is_primary: entity.is_primary,
      ...(entity.recovery_receipt
        ? { recovery_receipt: entity.recovery_receipt }
        : {}),
      version: entity.version,
      status: entity.status.toLowerCase(),
      profile_id: entity.profile_id,
      profile_handle: entity.profile_handle,
      primary_path: entity.primary_path,
      package_hash: entity.package_hash,
      payload_hash: entity.payload_hash,
      storage_receipts: entity.storage_receipts,
      pointer_events: pointerEvents.map((event) =>
        this.toPointerEventResponse(event)
      ),
      updated_at: entity.updated_at,
      ...(entity.published_at ? { published_at: entity.published_at } : {})
    };
  }

  private toPointerEventResponse(
    entity: ProfileCmsPointerEventEntity
  ): ProfileCmsPointerEventResponse {
    return {
      id: entity.id,
      event_type: entity.event_type.toLowerCase(),
      profile_id: entity.profile_id,
      profile_handle: entity.profile_handle,
      package_id: entity.package_id,
      package_db_id: entity.package_db_id,
      package_version: entity.package_version,
      package_hash: entity.package_hash,
      payload_hash: entity.payload_hash,
      ...(entity.previous_package_db_id
        ? { previous_package_db_id: entity.previous_package_db_id }
        : {}),
      actor_profile_id: entity.actor_profile_id,
      ...(entity.signer_address
        ? { signer_address: entity.signer_address }
        : {}),
      ...(entity.typed_data_hash
        ? { typed_data_hash: entity.typed_data_hash }
        : {}),
      ...(entity.storage_receipt
        ? { storage_receipt: entity.storage_receipt }
        : {}),
      ...(entity.signature ? { signature: entity.signature } : {}),
      ...(entity.typed_data ? { typed_data: entity.typed_data } : {}),
      event_sequence: entity.event_sequence,
      created_at: entity.created_at
    };
  }

  private getCurrentIsoDate(): string {
    return new Date(Time.currentMillis()).toISOString();
  }
}

export const profileCmsApiService = new ProfileCmsApiService(
  profileCmsPackagesDb,
  identityFetcher,
  profileCmsPointerEventsDb,
  profileCmsPublishSignaturesDb,
  profileCmsStorageReceiptVerifier
);

function normalizeWallet(wallet: string | null | undefined): string | null {
  return typeof wallet === 'string' ? wallet.toLowerCase() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
