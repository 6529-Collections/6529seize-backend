import {
  recordWebSocketEvent,
  withWebSocketMutation
} from '@/websocket-outbox/outbox.db';
import { DROP_MEDIA_UPLOADS_TABLE, DROP_MEDIA_TABLE } from '@/constants';
import {
  DropMediaUploadEntity,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '@/sql-executor';
import { RequestContext } from '@/request.context';
import { Time, Timer } from '@/time';
import { DbPoolName } from '@/db-query.options';
import { redactStoredText } from '@/provider-secret-redaction';

const hasOwn = (
  Object as ObjectConstructor & {
    hasOwn(object: object, propertyKey: PropertyKey): boolean;
  }
).hasOwn;

const PATCHABLE_COLUMNS = [
  'status',
  'error_reason',
  'drop_id',
  'wave_id',
  'updated_at',
  'completed_at',
  'width',
  'height',
  'thumbhash'
] as const;

type PatchableColumn = (typeof PATCHABLE_COLUMNS)[number];
type Writable<T> = { -readonly [P in keyof T]: T[P] };
type DropMediaUploadPatch = Partial<
  Writable<Pick<DropMediaUploadEntity, PatchableColumn>>
>;

export class DropMediaUploadsDb extends LazyDbAccessCompatibleService {
  async createUpload(
    upload: DropMediaUploadEntity,
    {
      connection,
      timer
    }: {
      connection?: ConnectionWrapper<any>;
      timer?: Timer;
    } = {}
  ): Promise<void> {
    timer?.start(`${this.constructor.name}->createUpload`);
    try {
      await this.db.execute(
        `insert into ${DROP_MEDIA_UPLOADS_TABLE}
          (id, profile_id, source, public_key, public_url, ingest_bucket, ingest_key,
           s3_upload_id, declared_mime_type, status, error_reason, drop_id, wave_id,
           created_at, updated_at, completed_at, purpose)
         values
          (:id, :profile_id, :source, :public_key, :public_url, :ingest_bucket, :ingest_key,
           :s3_upload_id, :declared_mime_type, :status, :error_reason, :drop_id, :wave_id,
           :created_at, :updated_at, :completed_at, :purpose)`,
        {
          ...upload,
          error_reason: redactStoredText(upload.error_reason),
          purpose: upload.purpose ?? null
        },
        connection ? { wrappedConnection: connection } : undefined
      );
    } finally {
      timer?.stop(`${this.constructor.name}->createUpload`);
    }
  }

  async findById(
    id: string,
    connection?: ConnectionWrapper<any>
  ): Promise<DropMediaUploadEntity | null> {
    const rows = await this.db.execute<DropMediaUploadEntity>(
      `select * from ${DROP_MEDIA_UPLOADS_TABLE} where id = :id`,
      { id },
      connection ? { wrappedConnection: connection } : undefined
    );
    return rows[0] ?? null;
  }

  /**
   * findById on the primary: for status reads that must see the latest
   * write (the sanitizer's ready or failed) without read-replica lag. A
   * primary-key lookup.
   */
  async findByIdOnPrimary(id: string): Promise<DropMediaUploadEntity | null> {
    const rows = await this.db.execute<DropMediaUploadEntity>(
      `select * from ${DROP_MEDIA_UPLOADS_TABLE} where id = :id`,
      { id },
      { forcePool: DbPoolName.WRITE }
    );
    return rows[0] ?? null;
  }

  async findByPublicKeyAndS3UploadId({
    publicKey,
    s3UploadId
  }: {
    publicKey: string;
    s3UploadId: string;
  }): Promise<DropMediaUploadEntity | null> {
    const rows = await this.db.execute<DropMediaUploadEntity>(
      `select *
       from ${DROP_MEDIA_UPLOADS_TABLE}
       where public_key = :publicKey
         and s3_upload_id = :s3UploadId
       order by created_at desc
       limit 1`,
      { publicKey, s3UploadId }
    );
    return rows[0] ?? null;
  }

  async findByPublicUrl(
    publicUrl: string
  ): Promise<DropMediaUploadEntity | null> {
    const rows = await this.db.execute<DropMediaUploadEntity>(
      `select *
       from ${DROP_MEDIA_UPLOADS_TABLE}
       where public_url = :publicUrl
       order by created_at desc
       limit 1`,
      { publicUrl }
    );
    return rows[0] ?? null;
  }

  async updateUpload(
    {
      id,
      patch
    }: {
      id: string;
      patch: DropMediaUploadPatch;
    },
    {
      connection,
      timer
    }: {
      connection?: ConnectionWrapper<any>;
      timer?: Timer;
    } = {}
  ): Promise<void> {
    return withWebSocketMutation(
      this.db,
      { connection, timer },
      async ({ connection, timer }) => {
        const mutationResult = await (async () => {
          timer?.start(`${this.constructor.name}->updateUpload`);
          try {
            const allowedPatch = this.getAllowedPatch(patch);
            const assignments = Object.keys(allowedPatch)
              .map((key) => `${key} = :${key}`)
              .join(', ');
            if (!assignments) {
              return;
            }
            await this.db.execute(
              `update ${DROP_MEDIA_UPLOADS_TABLE} set ${assignments} where id = :id`,
              { id, ...allowedPatch },
              connection ? { wrappedConnection: connection } : undefined
            );
          } finally {
            timer?.stop(`${this.constructor.name}->updateUpload`);
          }
        })();
        await recordWebSocketEvent(
          { type: 'media', uploadId: id },
          { connection, timer },
          this.db
        );
        return mutationResult;
      }
    );
  }

  async transitionStatus(
    {
      id,
      fromStatuses,
      toStatus,
      updatedBefore,
      patch = {}
    }: {
      id: string;
      fromStatuses: DropMediaUploadStatus[];
      toStatus: DropMediaUploadStatus;
      updatedBefore?: number;
      patch?: Omit<DropMediaUploadPatch, 'status' | 'updated_at'>;
    },
    ctx: RequestContext = {}
  ): Promise<boolean> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        const allowedPatch = this.getAllowedPatch({
          ...patch,
          status: toStatus,
          updated_at: Time.currentMillis()
        });
        const assignments = Object.keys(allowedPatch)
          .map((key) => `${key} = :${key}`)
          .join(', ');
        const params = {
          id,
          fromStatuses,
          ...allowedPatch,
          ...(updatedBefore === undefined ? {} : { updatedBefore })
        };
        const result = await this.db.execute(
          `update ${DROP_MEDIA_UPLOADS_TABLE}
       set ${assignments}
       where id = :id
         and status in (:fromStatuses)
         ${updatedBefore === undefined ? '' : 'and updated_at < :updatedBefore'}`,
          params,
          ctx.connection ? { wrappedConnection: ctx.connection } : undefined
        );
        return this.db.getAffectedRows(result) === 1;
      })();
      if (mutationResult)
        await recordWebSocketEvent(
          { type: 'media', uploadId: id },
          ctx,
          this.db
        );
      return mutationResult;
    });
  }

  /**
   * Claims the sanitizer message of a processing upload: the first claim,
   * or again once the previous claim is older than `reclaimBefore` while the
   * sanitizer has still not taken the upload (it stays processing until the
   * sanitizer starts). False when it is not processing or a recent claim
   * exists.
   */
  async claimSanitizerEnqueue({
    id,
    claimedAt,
    reclaimBefore
  }: {
    id: string;
    claimedAt: number;
    reclaimBefore: number;
  }): Promise<boolean> {
    const result = await this.db.execute(
      `update ${DROP_MEDIA_UPLOADS_TABLE}
       set sanitizer_enqueued_at = :claimedAt
       where id = :id
         and status = :processing
         and (sanitizer_enqueued_at is null or sanitizer_enqueued_at < :reclaimBefore)`,
      {
        id,
        claimedAt,
        reclaimBefore,
        processing: DropMediaUploadStatus.PROCESSING
      }
    );
    return this.db.getAffectedRows(result) === 1;
  }

  /** Gives back a claim whose message could not be sent. */
  async releaseSanitizerEnqueue({
    id,
    claimedAt
  }: {
    id: string;
    claimedAt: number;
  }): Promise<void> {
    await this.db.execute(
      `update ${DROP_MEDIA_UPLOADS_TABLE}
       set sanitizer_enqueued_at = null
       where id = :id and sanitizer_enqueued_at = :claimedAt`,
      { id, claimedAt }
    );
  }

  async attachUploadsToDrop({
    mediaUploadIds,
    dropId,
    waveId,
    connection,
    timer
  }: {
    mediaUploadIds: string[];
    dropId: string;
    waveId: string;
    connection: ConnectionWrapper<any>;
    timer?: Timer;
  }): Promise<void> {
    const uniqueUploadIds = Array.from(new Set(mediaUploadIds.filter(Boolean)));
    if (!uniqueUploadIds.length) {
      return;
    }
    timer?.start(`${this.constructor.name}->attachUploadsToDrop`);
    try {
      const result = await this.db.execute(
        `update ${DROP_MEDIA_UPLOADS_TABLE}
         set drop_id = :dropId,
             wave_id = :waveId,
             updated_at = :updatedAt
         where id in (:mediaUploadIds)
           and (drop_id is null or drop_id = :dropId)
           and (wave_id is null or wave_id = :waveId)`,
        {
          mediaUploadIds: uniqueUploadIds,
          dropId,
          waveId,
          updatedAt: Time.currentMillis()
        },
        { wrappedConnection: connection }
      );
      if (this.db.getAffectedRows(result) !== uniqueUploadIds.length) {
        throw new Error('One or more media uploads could not be attached');
      }
    } finally {
      timer?.stop(`${this.constructor.name}->attachUploadsToDrop`);
    }
  }

  async findDropIdsByUploadId(uploadId: string): Promise<string[]> {
    const rows = await this.db.execute<{ drop_id: string }>(
      `select distinct drop_id
       from ${DROP_MEDIA_TABLE}
       where media_upload_id = :uploadId
         and drop_id is not null`,
      { uploadId }
    );
    return rows.map((row) => row.drop_id);
  }

  /**
   * The columns an update may write. A failed upload's reason can be a
   * provider's or an unclassified error's own message, so it is stored
   * without credentials; createUpload does the same for the insert, which
   * covers every write of the column.
   */
  private getAllowedPatch(patch: DropMediaUploadPatch): DropMediaUploadPatch {
    const allowedPatch: DropMediaUploadPatch = {};
    for (const column of PATCHABLE_COLUMNS) {
      if (hasOwn(patch, column)) {
        allowedPatch[column] = patch[column] as never;
      }
    }
    if (hasOwn(allowedPatch, 'error_reason')) {
      allowedPatch.error_reason = redactStoredText(allowedPatch.error_reason);
    }
    return allowedPatch;
  }
}

export const dropMediaUploadsDb = new DropMediaUploadsDb(dbSupplier);
