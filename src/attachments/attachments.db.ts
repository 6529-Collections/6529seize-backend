import {
  recordWebSocketEvent,
  withWebSocketMutation
} from '@/websocket-outbox/outbox.db';
import { ATTACHMENTS_TABLE, DROP_ATTACHMENTS_TABLE } from '@/constants';
import {
  AttachmentEntity,
  AttachmentStatus,
  DropAttachmentEntity
} from '@/entities/IAttachment';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '@/sql-executor';
import { redactStoredText } from '@/provider-secret-redaction';
import { RequestContext } from '@/request.context';
import { Timer } from '@/time';

const hasOwn = (
  Object as ObjectConstructor & {
    hasOwn(object: object, propertyKey: PropertyKey): boolean;
  }
).hasOwn;

const PATCHABLE_ATTACHMENT_COLUMNS = [
  'detected_mime',
  'status',
  'original_bucket',
  'original_key',
  'size_bytes',
  'sha256',
  'guardduty_status',
  'verdict',
  'ipfs_cid',
  'ipfs_url',
  'error_reason',
  'updated_at'
] as const;

type PatchableAttachmentColumn = (typeof PATCHABLE_ATTACHMENT_COLUMNS)[number];
type AttachmentPatch = Partial<
  Record<PatchableAttachmentColumn, AttachmentEntity[PatchableAttachmentColumn]>
>;

export class AttachmentsDb extends LazyDbAccessCompatibleService {
  async createAttachment(
    attachment: AttachmentEntity,
    {
      connection,
      timer
    }: {
      connection?: ConnectionWrapper<any>;
      timer?: Timer;
    } = {}
  ) {
    return withWebSocketMutation(
      this.db,
      { connection, timer },
      async ({ connection, timer }) => {
        const mutationResult = await (async () => {
          timer?.start(`${this.constructor.name}->createAttachment`);
          try {
            await this.db.execute(
              `insert into ${ATTACHMENTS_TABLE}
          (id, owner_profile_id, original_file_name, kind, declared_mime, detected_mime, status,
           original_bucket, original_key, size_bytes, sha256, guardduty_status, verdict,
           ipfs_cid, ipfs_url, error_reason, created_at, updated_at)
         values
          (:id, :owner_profile_id, :original_file_name, :kind, :declared_mime, :detected_mime, :status,
           :original_bucket, :original_key, :size_bytes, :sha256, :guardduty_status, :verdict,
           :ipfs_cid, :ipfs_url, :error_reason, :created_at, :updated_at)`,
              {
                ...attachment,
                error_reason: redactStoredText(attachment.error_reason)
              },
              connection ? { wrappedConnection: connection } : undefined
            );
          } finally {
            timer?.stop(`${this.constructor.name}->createAttachment`);
          }
        })();
        await recordWebSocketEvent(
          { type: 'attachment', attachmentId: attachment.id },
          { connection, timer },
          this.db
        );
        return mutationResult;
      }
    );
  }

  async updateAttachment(
    {
      id,
      patch
    }: {
      id: string;
      patch: AttachmentPatch;
    },
    {
      connection,
      timer
    }: {
      connection?: ConnectionWrapper<any>;
      timer?: Timer;
    } = {}
  ) {
    return withWebSocketMutation(
      this.db,
      { connection, timer },
      async ({ connection, timer }) => {
        const mutationResult = await (async () => {
          timer?.start(`${this.constructor.name}->updateAttachment`);
          try {
            const allowedPatch = this.getAllowedAttachmentPatch(patch);
            const assignments = Object.keys(allowedPatch)
              .map((key) => `${key} = :${key}`)
              .join(', ');
            if (!assignments) {
              return;
            }
            await this.db.execute(
              `update ${ATTACHMENTS_TABLE} set ${assignments} where id = :id`,
              { id, ...allowedPatch },
              connection ? { wrappedConnection: connection } : undefined
            );
          } finally {
            timer?.stop(`${this.constructor.name}->updateAttachment`);
          }
        })();
        await recordWebSocketEvent(
          { type: 'attachment', attachmentId: id },
          { connection, timer },
          this.db
        );
        return mutationResult;
      }
    );
  }

  /**
   * Changes the status only while the row still has `fromStatus` and, when
   * `updatedBefore` is given, was last updated before it, so that only one
   * of several concurrent callers wins.
   */
  async transitionAttachmentStatus(
    {
      id,
      fromStatus,
      toStatus,
      updatedAt,
      updatedBefore,
      patch = {}
    }: {
      id: string;
      fromStatus: AttachmentStatus;
      toStatus: AttachmentStatus;
      updatedAt: number;
      updatedBefore?: number;
      patch?: Omit<AttachmentPatch, 'status' | 'updated_at'>;
    },
    {
      connection,
      timer
    }: {
      connection?: ConnectionWrapper<any>;
      timer?: Timer;
    } = {}
  ): Promise<boolean> {
    return withWebSocketMutation(
      this.db,
      { connection, timer },
      async ({ connection, timer }) => {
        const mutationResult = await (async () => {
          timer?.start(`${this.constructor.name}->transitionAttachmentStatus`);
          try {
            const allowedPatch = this.getAllowedAttachmentPatch({
              ...patch,
              status: toStatus,
              updated_at: updatedAt
            });
            const assignments = Object.keys(allowedPatch)
              .map((key) => `${key} = :${key}`)
              .join(', ');
            const result = await this.db.execute(
              `update ${ATTACHMENTS_TABLE}
         set ${assignments}
         where id = :id and status = :fromStatus
         ${updatedBefore === undefined ? '' : 'and updated_at < :updatedBefore'}`,
              {
                id,
                fromStatus,
                ...allowedPatch,
                ...(updatedBefore === undefined ? {} : { updatedBefore })
              },
              connection ? { wrappedConnection: connection } : undefined
            );
            return this.db.getAffectedRows(result) === 1;
          } finally {
            timer?.stop(`${this.constructor.name}->transitionAttachmentStatus`);
          }
        })();
        if (mutationResult)
          await recordWebSocketEvent(
            { type: 'attachment', attachmentId: id },
            { connection, timer },
            this.db
          );
        return mutationResult;
      }
    );
  }

  /**
   * PROCESSING rows last updated before `updatedBefore`, oldest first. The
   * status index narrows the scan to claims in flight, normally a handful.
   */
  async findProcessingAttachmentsUpdatedBefore(
    { updatedBefore, limit }: { updatedBefore: number; limit: number },
    connection?: ConnectionWrapper<any>
  ): Promise<AttachmentEntity[]> {
    return this.db.execute<AttachmentEntity>(
      `select * from ${ATTACHMENTS_TABLE}
       where status = :status and updated_at < :updatedBefore
       order by updated_at
       limit :limit`,
      { status: AttachmentStatus.PROCESSING, updatedBefore, limit },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  async findAttachmentById(
    id: string,
    connection?: ConnectionWrapper<any>
  ): Promise<AttachmentEntity | null> {
    const rows = await this.db.execute<AttachmentEntity>(
      `select * from ${ATTACHMENTS_TABLE} where id = :id`,
      { id },
      connection ? { wrappedConnection: connection } : undefined
    );
    return rows[0] ?? null;
  }

  async findAttachmentByOriginalLocation(
    {
      originalBucket,
      originalKey
    }: {
      originalBucket: string;
      originalKey: string;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<AttachmentEntity | null> {
    const rows = await this.db.execute<AttachmentEntity>(
      `select * from ${ATTACHMENTS_TABLE}
       where original_bucket = :originalBucket
         and original_key = :originalKey
       order by created_at desc
       limit 1`,
      { originalBucket, originalKey },
      connection ? { wrappedConnection: connection } : undefined
    );
    return rows[0] ?? null;
  }

  async findAttachmentsByIds(
    ids: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, AttachmentEntity>> {
    if (!ids.length) {
      return {};
    }
    const rows = await this.db.execute<AttachmentEntity>(
      `select * from ${ATTACHMENTS_TABLE} where id in (:ids)`,
      { ids },
      connection ? { wrappedConnection: connection } : undefined
    );
    return rows.reduce(
      (acc, row) => {
        acc[row.id] = row;
        return acc;
      },
      {} as Record<string, AttachmentEntity>
    );
  }

  async findByOwnerAndStatuses({
    ownerProfileId,
    statuses
  }: {
    ownerProfileId: string;
    statuses: AttachmentStatus[];
  }): Promise<AttachmentEntity[]> {
    return this.db.execute<AttachmentEntity>(
      `select * from ${ATTACHMENTS_TABLE}
       where owner_profile_id = :ownerProfileId
         and status in (:statuses)
       order by created_at desc`,
      { ownerProfileId, statuses }
    );
  }

  async insertDropAttachments(
    attachments: DropAttachmentEntity[],
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start(`${this.constructor.name}->insertDropAttachments`);
    try {
      if (!attachments.length) {
        return;
      }
      const params: Record<string, string | number | null> = {};
      const values = attachments.map((attachment, index) => {
        params[`drop_id_${index}`] = attachment.drop_id;
        params[`drop_part_id_${index}`] = attachment.drop_part_id;
        params[`attachment_id_${index}`] = attachment.attachment_id;
        params[`wave_id_${index}`] = attachment.wave_id;
        return `(:drop_id_${index}, :drop_part_id_${index}, :attachment_id_${index}, :wave_id_${index})`;
      });
      await this.db.execute(
        `insert into ${DROP_ATTACHMENTS_TABLE}
          (drop_id, drop_part_id, attachment_id, wave_id)
         values ${values.join(', ')}`,
        params,
        { wrappedConnection: connection }
      );
    } finally {
      timer?.stop(`${this.constructor.name}->insertDropAttachments`);
    }
  }

  async deleteDropAttachments(dropId: string, ctx: RequestContext) {
    ctx.timer?.start(`${this.constructor.name}->deleteDropAttachments`);
    try {
      await this.db.execute(
        `delete from ${DROP_ATTACHMENTS_TABLE} where drop_id = :dropId`,
        { dropId },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->deleteDropAttachments`);
    }
  }

  async findAttachmentWaveIds(
    attachmentId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<string[]> {
    const rows = await this.db.execute<{ wave_id: string | null }>(
      `select distinct wave_id from ${DROP_ATTACHMENTS_TABLE}
       where attachment_id = :attachmentId and wave_id is not null`,
      { attachmentId },
      connection ? { wrappedConnection: connection } : undefined
    );
    return rows
      .map((row) => row.wave_id)
      .filter((waveId): waveId is string => !!waveId);
  }

  async findAttachmentDropIds(
    attachmentId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<string[]> {
    const rows = await this.db.execute<{ drop_id: string }>(
      `select distinct drop_id from ${DROP_ATTACHMENTS_TABLE}
       where attachment_id = :attachmentId`,
      { attachmentId },
      connection ? { wrappedConnection: connection } : undefined
    );
    return rows.map((row) => row.drop_id);
  }

  async getDropAttachments(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, DropAttachmentEntity[]>> {
    if (!dropIds.length) {
      return {};
    }
    const rows = await this.db.execute<DropAttachmentEntity>(
      `select * from ${DROP_ATTACHMENTS_TABLE} where drop_id in (:dropIds)`,
      { dropIds },
      connection ? { wrappedConnection: connection } : undefined
    );
    return dropIds.reduce(
      (acc, dropId) => {
        acc[dropId] = rows.filter((row) => row.drop_id === dropId);
        return acc;
      },
      {} as Record<string, DropAttachmentEntity[]>
    );
  }

  async getDropPartOneAttachments(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, DropAttachmentEntity[]>> {
    if (!dropIds.length) {
      return {};
    }
    ctx.timer?.start(`${this.constructor.name}->getDropPartOneAttachments`);
    try {
      const rows = await this.db.execute<DropAttachmentEntity>(
        `
        select *
        from ${DROP_ATTACHMENTS_TABLE}
        where drop_id in (:dropIds)
          and drop_part_id = 1
      `,
        { dropIds },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
      return rows.reduce(
        (acc, row) => {
          const attachments = acc[row.drop_id] ?? [];
          attachments.push(row);
          acc[row.drop_id] = attachments;
          return acc;
        },
        {} as Record<string, DropAttachmentEntity[]>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getDropPartOneAttachments`);
    }
  }

  async getDropPartAttachments(
    dropId: string,
    partNo: number,
    ctx: RequestContext
  ): Promise<DropAttachmentEntity[]> {
    const timerKey = `${this.constructor.name}->getDropPartAttachments`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropAttachmentEntity>(
        `
        select *
        from ${DROP_ATTACHMENTS_TABLE}
        where drop_id = :dropId
          and drop_part_id = :partNo
      `,
        { dropId, partNo },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async assertOwnedByProfile({
    attachmentIds,
    ownerProfileId,
    connection
  }: {
    attachmentIds: string[];
    ownerProfileId: string;
    connection?: ConnectionWrapper<any>;
  }): Promise<void> {
    const uniqueAttachmentIds = Array.from(new Set(attachmentIds));
    if (!uniqueAttachmentIds.length) {
      return;
    }
    const rows = await this.db.execute<{ id: string }>(
      `select id from ${ATTACHMENTS_TABLE}
       where id in (:attachmentIds)
         and owner_profile_id = :ownerProfileId`,
      { attachmentIds: uniqueAttachmentIds, ownerProfileId },
      connection ? { wrappedConnection: connection } : undefined
    );
    if (rows.length !== uniqueAttachmentIds.length) {
      throw new Error(`One or more attachments do not belong to the uploader`);
    }
  }

  /**
   * The columns an update may write. A failed attachment's reason can be an
   * error's own message, so it is stored without credentials; createAttachment
   * does the same for the insert, which covers every write of the column.
   */
  private getAllowedAttachmentPatch(patch: AttachmentPatch): AttachmentPatch {
    const allowedPatch = PATCHABLE_ATTACHMENT_COLUMNS.reduce((acc, column) => {
      if (hasOwn(patch, column)) {
        acc[column] = patch[column];
      }
      return acc;
    }, {} as AttachmentPatch);
    if (hasOwn(allowedPatch, 'error_reason')) {
      allowedPatch.error_reason = redactStoredText(
        allowedPatch.error_reason as AttachmentEntity['error_reason']
      );
    }
    return allowedPatch;
  }
}

export const attachmentsDb = new AttachmentsDb(dbSupplier);
