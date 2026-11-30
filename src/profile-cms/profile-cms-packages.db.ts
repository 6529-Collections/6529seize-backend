import { PROFILES_TABLE, PROFILE_CMS_PACKAGES_TABLE } from '@/constants';
import {
  ProfileCmsPackageEntity,
  ProfileCmsPackageStatus
} from '@/entities/IProfileCmsPackage';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import { NotFoundException } from '@/exceptions';
import { RequestContext } from '@/request.context';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';
import {
  ProfileCmsPrivateLog,
  profileCmsPrivateLog
} from '@/profile-cms/personal-log/profile-cms-private-log';

export type NewProfileCmsPackageEntity = Omit<
  ProfileCmsPackageEntity,
  'validated_at' | 'published_at' | 'failed_at' | 'archived_at'
> & {
  readonly validated_at?: number | null;
  readonly published_at?: number | null;
  readonly failed_at?: number | null;
  readonly archived_at?: number | null;
};

export class ProfileCmsPackagesDb extends LazyDbAccessCompatibleService {
  constructor(
    supplier: () => SqlExecutor = dbSupplier,
    private readonly privateLog: Pick<
      ProfileCmsPrivateLog,
      'logged' | 'loggedWrite'
    > = profileCmsPrivateLog
  ) {
    super(supplier);
  }

  /**
   * Every write of a package row is logged for the rebuild (with the flag
   * on), in the same transaction as the write.
   */
  private async loggedWrite(
    id: string,
    ctx: RequestContext,
    write: (ctx: RequestContext) => Promise<unknown>
  ): Promise<void> {
    await this.privateLog.logged(ctx, [['cms.package', id]], write);
  }

  async getNextVersion(
    profileId: string,
    packageId: string,
    ctx: RequestContext
  ): Promise<number> {
    const row = await this.timedOneOrNull<{ max_version: number | null }>(
      'getNextVersion',
      `select max(version) as max_version
       from ${PROFILE_CMS_PACKAGES_TABLE}
       where profile_id = :profileId and package_id = :packageId`,
      { profileId, packageId },
      ctx
    );
    return (row?.max_version ?? 0) + 1;
  }

  async insert(
    entity: NewProfileCmsPackageEntity,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity> {
    await this.loggedWrite(entity.id, ctx, (txCtx) =>
      this.timedExecute(
        'insert',
        `insert into ${PROFILE_CMS_PACKAGES_TABLE} (
        id,
        profile_id,
        profile_handle,
        package_id,
        version,
        status,
        cms_package,
        payload_hash,
        package_hash,
        primary_path,
        is_primary,
        production_valid,
        created_by_profile_id,
        published_by_profile_id,
        created_at,
        updated_at,
        validated_at,
        published_at,
        failed_at,
        archived_at,
        superseded_by_id,
        validation_result,
        validation_error,
        storage_receipts,
        storage_provider,
        storage_uri,
        storage_content_hash,
        storage_provider_content_id,
        storage_recorded_at,
        storage_pinned,
        storage_canonical
      ) values (
        :id,
        :profile_id,
        :profile_handle,
        :package_id,
        :version,
        :status,
        :cms_package,
        :payload_hash,
        :package_hash,
        :primary_path,
        :is_primary,
        :production_valid,
        :created_by_profile_id,
        :published_by_profile_id,
        :created_at,
        :updated_at,
        :validated_at,
        :published_at,
        :failed_at,
        :archived_at,
        :superseded_by_id,
        :validation_result,
        :validation_error,
        :storage_receipts,
        :storage_provider,
        :storage_uri,
        :storage_content_hash,
        :storage_provider_content_id,
        :storage_recorded_at,
        :storage_pinned,
        :storage_canonical
      )`,
        this.toParams(entity),
        txCtx
      )
    );
    return this.findByIdOrThrow(entity.id, ctx);
  }

  async findById(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity | null> {
    return this.hydrate(
      await this.timedOneOrNull<ProfileCmsPackageEntity>(
        'findById',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE} where id = :id`,
        { id },
        ctx,
        DbPoolName.WRITE
      )
    );
  }

  async findByIdOrThrow(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity> {
    const entity = await this.findById(id, ctx);
    if (!entity) {
      throw new Error(`Profile CMS package ${id} was not found`);
    }
    return entity;
  }

  async findByVersion(
    profileId: string,
    packageId: string,
    version: number,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity | null> {
    return this.hydrate(
      await this.timedOneOrNull<ProfileCmsPackageEntity>(
        'findByVersion',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE}
         where profile_id = :profileId and package_id = :packageId and version = :version`,
        { profileId, packageId, version },
        ctx
      )
    );
  }

  async findByHash(
    packageHash: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity[]> {
    return this.hydrateMany(
      await this.timedExecute<ProfileCmsPackageEntity>(
        'findByHash',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE}
         where package_hash = :packageHash
           and status = '${ProfileCmsPackageStatus.PUBLISHED}'
           and production_valid = true
         order by published_at desc, updated_at desc
         limit 50`,
        { packageHash },
        ctx
      )
    );
  }

  async findAllByHash(
    packageHash: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity[]> {
    return this.hydrateMany(
      await this.timedExecute<ProfileCmsPackageEntity>(
        'findAllByHash',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE}
         where package_hash = :packageHash
         order by published_at desc, updated_at desc
         limit 50`,
        { packageHash },
        ctx
      )
    );
  }

  async listByProfile(
    profileId: string,
    includePrivate: boolean,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity[]> {
    const statusFilter = includePrivate
      ? ''
      : `and status = '${ProfileCmsPackageStatus.PUBLISHED}'`;
    return this.hydrateMany(
      await this.timedExecute<ProfileCmsPackageEntity>(
        'listByProfile',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE}
         where profile_id = :profileId ${statusFilter}
         order by version desc, updated_at desc`,
        { profileId },
        ctx,
        includePrivate ? DbPoolName.WRITE : undefined
      )
    );
  }

  async findPrimaryPublishedByProfileId(
    profileId: string,
    ctx: RequestContext,
    forcePool?: DbPoolName
  ): Promise<ProfileCmsPackageEntity | null> {
    return this.hydrate(
      await this.timedOneOrNull<ProfileCmsPackageEntity>(
        'findPrimaryPublishedByProfileId',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE}
         where profile_id = :profileId
           and status = '${ProfileCmsPackageStatus.PUBLISHED}'
           and is_primary = true
           and production_valid = true
         order by published_at desc, updated_at desc
         limit 1`,
        { profileId },
        ctx,
        forcePool
      )
    );
  }

  async findPrimaryPublishedByProfileIdForUpdate(
    profileId: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity | null> {
    return this.hydrate(
      await this.timedOneOrNull<ProfileCmsPackageEntity>(
        'findPrimaryPublishedByProfileIdForUpdate',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE}
         where profile_id = :profileId
           and status = '${ProfileCmsPackageStatus.PUBLISHED}'
           and is_primary = true
           and production_valid = true
         order by published_at desc, updated_at desc
         limit 1
         for update`,
        { profileId },
        ctx
      )
    );
  }

  async findByIdForUpdate(
    id: string,
    ctx: RequestContext
  ): Promise<ProfileCmsPackageEntity | null> {
    return this.hydrate(
      await this.timedOneOrNull<ProfileCmsPackageEntity>(
        'findByIdForUpdate',
        `select * from ${PROFILE_CMS_PACKAGES_TABLE}
         where id = :id
         for update`,
        { id },
        ctx
      )
    );
  }

  async lockProfilePackagesForUpdate(
    profileId: string,
    ctx: RequestContext
  ): Promise<string> {
    const profile = await this.timedOneOrNull<{
      external_id: string;
      handle: string;
    }>(
      'lockProfilePackagesForUpdate',
      `select external_id, handle from ${PROFILES_TABLE}
       where external_id = :profileId
       for update`,
      { profileId },
      ctx
    );
    if (!profile) throw new NotFoundException('CMS identity not found');
    return profile.handle;
  }

  async markValidating(
    id: string,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.updateStatus(
        {
          id,
          status: ProfileCmsPackageStatus.VALIDATING,
          updated_at: now,
          production_valid: false,
          validated_at: null,
          failed_at: null,
          validation_result: null,
          validation_error: null
        },
        txCtx
      )
    );
  }

  async markFailed(
    id: string,
    validationResult: unknown,
    validationError: string,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.updateStatus(
        {
          id,
          status: ProfileCmsPackageStatus.FAILED,
          updated_at: now,
          production_valid: false,
          validated_at: now,
          failed_at: now,
          validation_result: JSON.stringify(validationResult),
          validation_error: validationError
        },
        txCtx
      )
    );
  }

  async supersedePrimaryForProfile(
    profileId: string,
    supersededById: string,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    // The rows it changes are read in its transaction, so each is logged.
    await this.privateLog.loggedWrite(ctx, async (txCtx) => {
      const rows = await this.timedExecute<{ id: string }>(
        'supersedePrimaryForProfileIds',
        `select id from ${PROFILE_CMS_PACKAGES_TABLE}
         where profile_id = :profileId
           and status = '${ProfileCmsPackageStatus.PUBLISHED}'
           and is_primary = true
           and id <> :supersededById
         for update`,
        { profileId, supersededById },
        txCtx
      );
      if (rows.length === 0) {
        return [];
      }
      await this.timedExecute(
        'supersedePrimaryForProfile',
        `update ${PROFILE_CMS_PACKAGES_TABLE}
         set status = :status,
             is_primary = false,
             superseded_by_id = :supersededById,
             updated_at = :now
         where id in (:ids)`,
        {
          ids: rows.map((row) => row.id),
          supersededById,
          now,
          status: ProfileCmsPackageStatus.SUPERSEDED
        },
        txCtx
      );
      return rows.map((row) => ['cms.package', row.id] as const);
    });
  }

  async markPublished(
    id: string,
    publishedByProfileId: string,
    validationResult: unknown,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.timedExecute(
        'markPublished',
        `update ${PROFILE_CMS_PACKAGES_TABLE}
       set status = :status,
           is_primary = true,
           published_by_profile_id = :publishedByProfileId,
           updated_at = :now,
           validated_at = :now,
           published_at = :now,
           production_valid = true,
           failed_at = null,
           validation_result = :validationResult,
           validation_error = null
       where id = :id`,
        {
          id,
          publishedByProfileId,
          now,
          status: ProfileCmsPackageStatus.PUBLISHED,
          validationResult: JSON.stringify(validationResult)
        },
        txCtx
      )
    );
  }

  async markPrimary(
    id: string,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.timedExecute(
        'markPrimary',
        `update ${PROFILE_CMS_PACKAGES_TABLE}
       set status = :status,
           is_primary = true,
           superseded_by_id = null,
           updated_at = :now
       where id = :id`,
        {
          id,
          now,
          status: ProfileCmsPackageStatus.PUBLISHED
        },
        txCtx
      )
    );
  }

  async updateStorageReceipt(
    fields: {
      readonly id: string;
      readonly cms_package: unknown;
      readonly storage_receipts: unknown;
      readonly storage_provider: string | null;
      readonly storage_uri: string | null;
      readonly storage_content_hash: string | null;
      readonly storage_provider_content_id: string | null;
      readonly storage_recorded_at: string | null;
      readonly storage_pinned: boolean | null;
      readonly storage_canonical: boolean | null;
      readonly updated_at: number;
    },
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(fields.id, ctx, (txCtx) =>
      this.timedExecute(
        'updateStorageReceipt',
        `update ${PROFILE_CMS_PACKAGES_TABLE}
       set cms_package = :cms_package,
           storage_receipts = :storage_receipts,
           storage_provider = :storage_provider,
           storage_uri = :storage_uri,
           storage_content_hash = :storage_content_hash,
           storage_provider_content_id = :storage_provider_content_id,
           storage_recorded_at = :storage_recorded_at,
           storage_pinned = :storage_pinned,
           storage_canonical = :storage_canonical,
           updated_at = :updated_at
       where id = :id`,
        {
          id: fields.id,
          cms_package: JSON.stringify(fields.cms_package),
          storage_receipts: JSON.stringify(fields.storage_receipts),
          storage_provider: fields.storage_provider,
          storage_uri: fields.storage_uri,
          storage_content_hash: fields.storage_content_hash,
          storage_provider_content_id: fields.storage_provider_content_id,
          storage_recorded_at: fields.storage_recorded_at,
          storage_pinned: nullableBooleanParam(fields.storage_pinned),
          storage_canonical: nullableBooleanParam(fields.storage_canonical),
          updated_at: fields.updated_at
        },
        txCtx
      )
    );
  }

  async archive(id: string, now: number, ctx: RequestContext): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.timedExecute(
        'archive',
        `update ${PROFILE_CMS_PACKAGES_TABLE}
       set status = :status,
           is_primary = false,
           archived_at = :now,
           updated_at = :now
       where id = :id`,
        {
          id,
          now,
          status: ProfileCmsPackageStatus.ARCHIVED
        },
        txCtx
      )
    );
  }

  /** A draft signed for publishing on the chain: its publication record's CID and receipt. */
  async recordPublication(
    id: string,
    publicationCid: string,
    receipt: unknown,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.timedExecute(
        'recordPublication',
        `update ${PROFILE_CMS_PACKAGES_TABLE}
       set publication_cid = :publicationCid,
           recovery_receipt = :receipt,
           updated_at = :now
       where id = :id`,
        { id, publicationCid, receipt: JSON.stringify(receipt), now },
        txCtx
      )
    );
  }

  async setRecoveryReceipt(
    id: string,
    receipt: unknown,
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.timedExecute(
        'setRecoveryReceipt',
        `update ${PROFILE_CMS_PACKAGES_TABLE} set recovery_receipt = :receipt where id = :id`,
        { id, receipt: JSON.stringify(receipt) },
        txCtx
      )
    );
  }

  async recordDraftFailure(
    id: string,
    result: unknown,
    error: string,
    now: number,
    ctx: RequestContext
  ): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.timedExecute(
        'recordDraftFailure',
        `update ${PROFILE_CMS_PACKAGES_TABLE} set validation_result = :result, validation_error = :error, validated_at = :now, failed_at = :now where id = :id and status = :status`,
        {
          id,
          result: JSON.stringify(result),
          error,
          now,
          status: ProfileCmsPackageStatus.DRAFT
        },
        txCtx
      )
    );
  }

  async unpublish(id: string, now: number, ctx: RequestContext): Promise<void> {
    await this.loggedWrite(id, ctx, (txCtx) =>
      this.timedExecute(
        'unpublish',
        `update ${PROFILE_CMS_PACKAGES_TABLE} set is_primary = false, status = :status, updated_at = :now where id = :id and status = 'PUBLISHED' and is_primary = true`,
        { id, now, status: ProfileCmsPackageStatus.SUPERSEDED },
        txCtx
      )
    );
  }

  private async updateStatus(
    fields: {
      readonly id: string;
      readonly status: ProfileCmsPackageStatus;
      readonly updated_at: number;
      readonly production_valid: boolean;
      readonly validated_at?: number | null;
      readonly failed_at?: number | null;
      readonly validation_result?: string | null;
      readonly validation_error?: string | null;
    },
    ctx: RequestContext
  ): Promise<void> {
    await this.timedExecute(
      'updateStatus',
      `update ${PROFILE_CMS_PACKAGES_TABLE}
       set status = :status,
           updated_at = :updated_at,
           production_valid = :production_valid,
           validated_at = :validated_at,
           failed_at = :failed_at,
           validation_result = :validation_result,
           validation_error = :validation_error
       where id = :id`,
      fields,
      ctx
    );
  }

  private hydrateMany(
    rows: ProfileCmsPackageEntity[]
  ): ProfileCmsPackageEntity[] {
    return rows.map((row) => this.hydrateRow(row));
  }

  private hydrate(
    row: ProfileCmsPackageEntity | null
  ): ProfileCmsPackageEntity | null {
    if (!row) {
      return null;
    }
    return this.hydrateRow(row);
  }

  private hydrateRow(row: ProfileCmsPackageEntity): ProfileCmsPackageEntity {
    return {
      ...row,
      cms_package: parseJsonColumn(row.cms_package),
      validation_result: parseJsonColumn(row.validation_result),
      storage_receipts: parseJsonColumn(row.storage_receipts),
      recovery_receipt: parseJsonColumn(row.recovery_receipt),
      is_primary: !!row.is_primary,
      production_valid: !!row.production_valid,
      storage_pinned: nullableBoolean(row.storage_pinned),
      storage_canonical: nullableBoolean(row.storage_canonical)
    };
  }

  private toParams(
    entity: NewProfileCmsPackageEntity
  ): Record<string, unknown> {
    return {
      ...entity,
      cms_package: JSON.stringify(entity.cms_package),
      validation_result:
        entity.validation_result === null ||
        entity.validation_result === undefined
          ? null
          : JSON.stringify(entity.validation_result),
      storage_receipts: JSON.stringify(entity.storage_receipts),
      is_primary: entity.is_primary ? 1 : 0,
      production_valid: entity.production_valid ? 1 : 0,
      storage_pinned: nullableBooleanParam(entity.storage_pinned),
      storage_canonical: nullableBooleanParam(entity.storage_canonical),
      validated_at: entity.validated_at ?? null,
      published_at: entity.published_at ?? null,
      failed_at: entity.failed_at ?? null,
      archived_at: entity.archived_at ?? null
    };
  }

  private async timedExecute<T = unknown>(
    timerName: string,
    sql: string,
    params: Record<string, unknown>,
    ctx: RequestContext,
    forcePool?: DbPoolName
  ): Promise<T[]> {
    ctx.timer?.start(`${this.constructor.name}->${timerName}`);
    try {
      return await this.db.execute<T>(
        sql,
        params,
        this.options(ctx.connection, forcePool)
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->${timerName}`);
    }
  }

  private async timedOneOrNull<T>(
    timerName: string,
    sql: string,
    params: Record<string, unknown>,
    ctx: RequestContext,
    forcePool?: DbPoolName
  ): Promise<T | null> {
    ctx.timer?.start(`${this.constructor.name}->${timerName}`);
    try {
      return await this.db.oneOrNull<T>(
        sql,
        params,
        this.options(ctx.connection, forcePool)
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->${timerName}`);
    }
  }

  private options(
    connection: ConnectionWrapper<unknown> | undefined,
    forcePool?: DbPoolName
  ): DbQueryOptions {
    return { wrappedConnection: connection, forcePool };
  }
}

function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function nullableBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) {
    return null;
  }
  return !!value;
}

function nullableBooleanParam(
  value: boolean | null | undefined
): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value ? 1 : 0;
}

export const profileCmsPackagesDb = new ProfileCmsPackagesDb(dbSupplier);
