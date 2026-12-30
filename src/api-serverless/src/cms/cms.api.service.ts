import {
  profileCmsFrozenError,
  ProfileCmsRollout,
  profileCmsRollout
} from '@/profile-cms/profile-cms-identity-freeze';
import { AuthenticationContext } from '@/auth-context';
import { isIdentityFreezeConfigured } from '@/identity-freeze/identity-freeze';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { ids } from '@/ids';
import { Time } from '@/time';
import { ApiCmsCreateSiteRequest } from '@/api/generated/models/ApiCmsCreateSiteRequest';
import { ApiCmsPublishedPackage } from '@/api/generated/models/ApiCmsPublishedPackage';
import { ApiCmsPublishedSite } from '@/api/generated/models/ApiCmsPublishedSite';
import { ApiCmsPublishPackageRequest } from '@/api/generated/models/ApiCmsPublishPackageRequest';
import { ApiCmsSite } from '@/api/generated/models/ApiCmsSite';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { RequestContext } from '@/request.context';
import {
  cmsDb,
  CmsPublishedPackageRow,
  CmsPublishedSiteRow,
  CmsSiteRow
} from './cms.db';
import { getCmsPackageHash, hashCmsJson } from './cms.hashing';
import {
  assertLegacyCmsJsonBounded,
  LEGACY_CMS_MAX_PACKAGE_JSON_BYTES,
  LEGACY_CMS_MAX_PUBLISHED_PACKAGES_PER_PROFILE,
  LEGACY_CMS_MAX_SIGNATURE_JSON_BYTES,
  LEGACY_CMS_MAX_SITES_PER_PROFILE
} from './cms-package-bounds';

type CmsServiceContext = RequestContext & {
  readonly authenticationContext: AuthenticationContext;
};

const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;

function requireAuthenticatedProfileId(ctx: CmsServiceContext): string {
  const profileId = ctx.authenticationContext.authenticatedProfileId;
  if (!profileId) {
    throw new ForbiddenException('Please create a profile first.');
  }
  return profileId;
}

function requireAuthenticatedWallet(ctx: CmsServiceContext): string {
  const wallet = ctx.authenticationContext.authenticatedWallet;
  if (!wallet) {
    throw new ForbiddenException('Authentication wallet not found.');
  }
  return wallet;
}

function assertHash(value: string, fieldName: string): void {
  if (!HASH_PATTERN.test(value)) {
    throw new BadRequestException(`${fieldName} must be a sha256 hash.`);
  }
}

function normalizeSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getPackageJson(
  request: ApiCmsPublishPackageRequest
): Record<string, unknown> {
  if (!isObjectRecord(request.package_json)) {
    throw new BadRequestException('package_json must be an object.');
  }
  return request.package_json;
}

function assertPackageField(
  packageJson: Record<string, unknown>,
  fieldName: string,
  expectedValue: unknown
): void {
  if (packageJson[fieldName] !== expectedValue) {
    throw new BadRequestException(
      `package_json.${fieldName} must match ${fieldName}.`
    );
  }
}

function assertCanonicalJsonMatches(
  packageJson: Record<string, unknown>,
  fieldName: string,
  expectedValue: unknown
): void {
  try {
    if (hashCmsJson(packageJson[fieldName]) !== hashCmsJson(expectedValue)) {
      throw new BadRequestException(
        `package_json.${fieldName} must match ${fieldName}.`
      );
    }
  } catch (error) {
    if (error instanceof BadRequestException) {
      throw error;
    }
    throw new BadRequestException(
      `package_json.${fieldName} must be canonical JSON.`
    );
  }
}

function assertPackageHashes(request: ApiCmsPublishPackageRequest): void {
  const packageJson = getPackageJson(request);
  const payload = packageJson.payload;
  if (payload === undefined) {
    throw new BadRequestException('package_json.payload is required.');
  }

  assertPackageField(packageJson, 'schema', request.schema);
  assertPackageField(packageJson, 'payload_hash', request.payload_hash);
  assertPackageField(packageJson, 'package_hash', request.package_hash);
  assertCanonicalJsonMatches(packageJson, 'storage', request.storage);
  assertCanonicalJsonMatches(packageJson, 'signature', request.signature);

  try {
    const actualPayloadHash = hashCmsJson(payload);
    if (actualPayloadHash !== request.payload_hash) {
      throw new BadRequestException(
        'payload_hash must match package_json.payload.'
      );
    }

    const actualPackageHash = getCmsPackageHash(packageJson);
    if (actualPackageHash !== request.package_hash) {
      throw new BadRequestException('package_hash must match package_json.');
    }
  } catch (error) {
    if (error instanceof BadRequestException) {
      throw error;
    }
    throw new BadRequestException('package_json must be canonical JSON.');
  }
}

function mapSite(row: CmsSiteRow): ApiCmsSite {
  return {
    id: row.id,
    owner_profile_id: row.owner_profile_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    primary_package_hash: row.primary_package_hash,
    primary_static_path: row.primary_static_path,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function mapPublishedPackage(
  row: CmsPublishedPackageRow
): ApiCmsPublishedPackage {
  return {
    package_hash: row.package_hash,
    payload_hash: row.payload_hash,
    schema: row.schema,
    site_id: row.site_id,
    owner_profile_id: row.owner_profile_id,
    title: row.title,
    description: row.description,
    static_path: row.static_path,
    canonical_url: row.canonical_url,
    // The mysql driver returns these JSON columns as their JSON text (the
    // profile CMS export parses the same columns with parseJson), and the
    // spec describes that text. CmsPublishedPackageRow also types publish
    // input, so it keeps the parsed shapes; these casts change no value.
    package_json: row.package_json as unknown as string,
    storage: row.storage_json as string,
    signature: row.signature_json as string,
    published_at: row.published_at,
    published_by_wallet: row.published_by_wallet
  };
}

function mapPublishedSite(row: CmsPublishedSiteRow): ApiCmsPublishedSite {
  return {
    site: mapSite(row.site),
    published_package: mapPublishedPackage(row.published_package)
  };
}

export class CmsApiService {
  constructor(
    private readonly features: ProfileCmsRollout = profileCmsRollout
  ) {}

  /**
   * Legacy CMS sites froze at the identity freeze and were carried into each
   * owner's ProfileDoc archive; from the switch they are read-only.
   */
  private assertLegacyWritesOpen(): void {
    if (this.features.isProfileCmsChainPointerEnabled()) {
      throw new CustomApiCompliantException(
        410,
        'Legacy CMS sites are read-only. Publish from your profile site instead.',
        'cms_legacy_retired'
      );
    }
    if (this.features.isIdentityFreezeOn()) {
      throw profileCmsFrozenError(
        "Legacy CMS sites can't change while profiles move to the 6529 Network."
      );
    }
  }

  public async createSite(
    request: ApiCmsCreateSiteRequest,
    ctx: CmsServiceContext
  ): Promise<ApiCmsSite> {
    this.assertLegacyWritesOpen();
    const ownerProfileId = requireAuthenticatedProfileId(ctx);
    const wallet = requireAuthenticatedWallet(ctx);
    const slug = normalizeSlug(request.slug);
    const existing = await cmsDb.findSiteByOwnerAndSlug(ownerProfileId, slug);
    if (existing) {
      throw new BadRequestException('CMS site slug already exists.');
    }
    if (
      (await cmsDb.countSitesByOwner(ownerProfileId)) >=
      LEGACY_CMS_MAX_SITES_PER_PROFILE
    ) {
      throw new BadRequestException(
        `A profile can have at most ${LEGACY_CMS_MAX_SITES_PER_PROFILE} CMS sites.`
      );
    }
    const now = Time.currentMillis();
    const site = {
      id: ids.uniqueShortId(),
      owner_profile_id: ownerProfileId,
      slug,
      title: request.title.trim(),
      description: request.description ?? null,
      created_at: now,
      updated_at: now,
      created_by_wallet: wallet
    };
    await cmsDb.createSite(site);
    return mapSite({
      ...site,
      primary_package_hash: null,
      primary_static_path: null,
      updated_by_wallet: null
    });
  }

  public async listMySites(ctx: CmsServiceContext): Promise<ApiCmsSite[]> {
    const ownerProfileId = requireAuthenticatedProfileId(ctx);
    return cmsDb
      .findSitesByOwner(ownerProfileId)
      .then((sites) => sites.map((site) => mapSite(site)));
  }

  public async getPrimarySiteByIdentity(
    identity: string,
    ctx: RequestContext
  ): Promise<ApiCmsPublishedSite> {
    const ownerProfileId =
      await identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey: identity },
        ctx
      );
    const site =
      await cmsDb.findPrimaryPublishedSiteByOwnerProfileId(ownerProfileId);
    if (!site) {
      throw new NotFoundException('CMS site not found.');
    }
    return mapPublishedSite(site);
  }

  public async getPackageByHash(
    packageHash: string
  ): Promise<ApiCmsPublishedPackage> {
    assertHash(packageHash, 'package_hash');
    const cmsPackage = await cmsDb.findPublishedPackageByHash(packageHash);
    if (!cmsPackage) {
      throw new NotFoundException('CMS package not found.');
    }
    return mapPublishedPackage(cmsPackage);
  }

  public async publishPackage(
    siteId: string,
    request: ApiCmsPublishPackageRequest,
    ctx: CmsServiceContext
  ): Promise<ApiCmsPublishedSite> {
    this.assertLegacyWritesOpen();
    assertHash(request.package_hash, 'package_hash');
    assertHash(request.payload_hash, 'payload_hash');
    assertLegacyCmsJsonBounded(
      request.package_json,
      'package_json',
      LEGACY_CMS_MAX_PACKAGE_JSON_BYTES
    );
    assertLegacyCmsJsonBounded(
      request.signature,
      'signature',
      LEGACY_CMS_MAX_SIGNATURE_JSON_BYTES
    );
    const ownerProfileId = requireAuthenticatedProfileId(ctx);
    const wallet = requireAuthenticatedWallet(ctx);
    const site = await cmsDb.findSiteById(siteId);
    if (!site) {
      throw new NotFoundException('CMS site not found.');
    }
    if (site.owner_profile_id !== ownerProfileId) {
      throw new ForbiddenException('You can only publish your own CMS sites.');
    }
    assertPackageHashes(request);
    const existingPackage = await cmsDb.findPublishedPackageByHash(
      request.package_hash
    );
    if (existingPackage && existingPackage.site_id !== siteId) {
      throw new BadRequestException(
        'CMS package hash already belongs to a different site.'
      );
    }
    if (
      !existingPackage &&
      (await cmsDb.countPublishedPackagesByOwner(ownerProfileId)) >=
        LEGACY_CMS_MAX_PUBLISHED_PACKAGES_PER_PROFILE
    ) {
      throw new BadRequestException(
        `A profile can publish at most ${LEGACY_CMS_MAX_PUBLISHED_PACKAGES_PER_PROFILE} CMS packages.`
      );
    }
    const publishedAt = Time.currentMillis();
    await cmsDb.publishPackage(
      {
        package_hash: request.package_hash,
        payload_hash: request.payload_hash,
        schema: request.schema,
        site_id: siteId,
        owner_profile_id: ownerProfileId,
        title: request.title.trim(),
        description: request.description ?? null,
        static_path: request.static_path,
        canonical_url: request.canonical_url ?? null,
        package_json: request.package_json,
        storage_json: request.storage,
        signature_json: request.signature,
        published_at: publishedAt,
        published_by_wallet: wallet
      },
      request.set_primary ?? true,
      // The same check again right before COMMIT: a publish let in just
      // before the freeze can wait on a lock and commit after it, with a
      // published_at from before it.
      isIdentityFreezeConfigured()
        ? () => this.assertLegacyWritesOpen()
        : undefined
    );
    const primarySite =
      await cmsDb.findPrimaryPublishedSiteByOwnerProfileId(ownerProfileId);
    if (!primarySite) {
      throw new NotFoundException('CMS site not found.');
    }
    return mapPublishedSite(primarySite);
  }
}

export const cmsApiService = new CmsApiService();
