import { randomUUID } from 'node:crypto';
import * as Joi from 'joi';
import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import { mapAttachmentToApiAttachment } from '@/api/attachments/attachments.mappers';
import { uploadAttachmentsService } from '@/api/attachments/upload-attachments.service';
import { ApiAttachmentStatus } from '@/api/generated/models/ApiAttachmentStatus';
import { ApiCompleteAttachmentMultipartUploadRequest } from '@/api/generated/models/ApiCompleteAttachmentMultipartUploadRequest';
import {
  CompleteAttachmentMultipartUploadRequest,
  CompleteAttachmentMultipartUploadResponse,
  CreateAttachmentMultipartUploadRequest,
  CreateAttachmentMultipartUploadResponse,
  UploadPartOfAttachmentMultipartUploadRequest,
  UploadPartOfAttachmentMultipartUploadResponse
} from '@/api/generated/routes/operations';
import { mediaUploadBudgetService } from '@/api/media/media-upload-budget.service';
import {
  ATTACHMENT_ALLOWED_EXTENSIONS_BY_MIME_TYPE,
  ATTACHMENT_ALLOWED_MIME_TYPES
} from '@/api/media/media-mime-types';
import { multipartCompletionClientError } from '@/api/media/multipart-completion-errors';
import {
  ApiCompleteMultipartUploadRequestPartSchema,
  ApiUploadPartOfMultipartUploadRequestSchema,
  createMediaPrepRequestSchema
} from '@/api/media/media-uplodad.validators';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { attachmentsStatusNotifier } from '@/attachments/attachments-status-notifier';
import { attachmentsDb } from '@/attachments/attachments.db';
import {
  AttachmentEntity,
  AttachmentKind,
  AttachmentStatus
} from '@/entities/IAttachment';
import { MediaUploadBudgetSource } from '@/entities/IMediaUploadBudget';
import {
  ApiCompliantException,
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { Time, Timer } from '@/time';

const AttachmentMultipartUploadRequestSchema = createMediaPrepRequestSchema({
  allowedMimeTypes: [...ATTACHMENT_ALLOWED_MIME_TYPES],
  allowedExtensionsByMimeType: ATTACHMENT_ALLOWED_EXTENSIONS_BY_MIME_TYPE
});

const AttachmentMultipartCompletionRequestSchema: Joi.ObjectSchema<ApiCompleteAttachmentMultipartUploadRequest> =
  Joi.object({
    attachment_id: Joi.string().required(),
    upload_id: Joi.string().required(),
    key: Joi.string().required(),
    parts: Joi.array()
      .required()
      .min(1)
      .items(ApiCompleteMultipartUploadRequestPartSchema)
  });

const ATTACHMENT_KIND_BY_MIME_TYPE: Record<string, AttachmentKind> = {
  'application/pdf': AttachmentKind.PDF,
  'text/csv': AttachmentKind.CSV
};

function getAttachmentKind(contentType: string): AttachmentKind {
  const kind = ATTACHMENT_KIND_BY_MIME_TYPE[contentType];
  if (!kind) {
    throw new BadRequestException(
      `Unsupported attachment content type ${contentType}`
    );
  }
  return kind;
}

function mapMultipartCompletionError(error: unknown): ApiCompliantException {
  if (error instanceof ApiCompliantException) {
    return error;
  }
  const clientError = multipartCompletionClientError(error);
  if (clientError) {
    return clientError;
  }
  return new CustomApiCompliantException(
    500,
    'Attachment multipart upload completion failed'
  );
}

export async function handleCreateAttachmentMultipartUpload(
  req: CreateAttachmentMultipartUploadRequest
): Promise<CreateAttachmentMultipartUploadResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }

  const validated = getValidatedByJoiOrThrow(
    {
      ...req.body,
      author: authenticatedProfileId
    },
    AttachmentMultipartUploadRequestSchema
  );

  const attachmentId = randomUUID();
  const now = Time.currentMillis();
  const keyInput = {
    attachmentId,
    authorId: authenticatedProfileId,
    fileName: validated.file_name
  };
  // Counted like drop media: pending at its key until its size is known,
  // so the size is still read if the completion call never arrives.
  await mediaUploadBudgetService.reserve({
    id: attachmentId,
    profileId: authenticatedProfileId,
    source: MediaUploadBudgetSource.ATTACHMENT,
    objectKey: uploadAttachmentsService.attachmentKey(keyInput),
    contentType: validated.content_type
  });
  let started: { key: string; upload_id: string };
  try {
    started = await uploadAttachmentsService.createMultipartUpload({
      ...keyInput,
      contentType: validated.content_type
    });
    await attachmentsDb.createAttachment(
      newAttachment({
        attachmentId,
        authenticatedProfileId,
        validated,
        key: started.key,
        now
      }),
      { timer }
    );
  } catch (error) {
    await mediaUploadBudgetService.release(
      attachmentId,
      authenticatedProfileId
    );
    throw error;
  }
  return {
    attachment_id: attachmentId,
    upload_id: started.upload_id,
    key: started.key,
    status: ApiAttachmentStatus.Uploading
  };
}

function newAttachment({
  attachmentId,
  authenticatedProfileId,
  validated,
  key,
  now
}: {
  attachmentId: string;
  authenticatedProfileId: string;
  validated: { content_type: string; file_name: string };
  key: string;
  now: number;
}): AttachmentEntity {
  return {
    id: attachmentId,
    owner_profile_id: authenticatedProfileId,
    original_file_name: validated.file_name,
    kind: getAttachmentKind(validated.content_type),
    declared_mime: validated.content_type,
    detected_mime: null,
    status: AttachmentStatus.UPLOADING,
    original_bucket: process.env.ATTACHMENTS_INGEST_S3_BUCKET ?? null,
    original_key: key,
    size_bytes: null,
    sha256: null,
    guardduty_status: null,
    verdict: null,
    ipfs_cid: null,
    ipfs_url: null,
    error_reason: null,
    created_at: now,
    updated_at: now
  };
}

export async function handleUploadPartOfAttachmentMultipartUpload(
  req: UploadPartOfAttachmentMultipartUploadRequest
): Promise<UploadPartOfAttachmentMultipartUploadResponse> {
  const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    ApiUploadPartOfMultipartUploadRequestSchema
  );
  const attachment = await attachmentsDb.findAttachmentByOriginalLocation({
    originalBucket: process.env.ATTACHMENTS_INGEST_S3_BUCKET ?? '',
    originalKey: validatedRequest.key
  });
  if (attachment?.owner_profile_id !== authenticatedProfileId) {
    throw new NotFoundException(`Attachment upload not found`);
  }
  const upload_url =
    await uploadAttachmentsService.getSignedUrlForPartOfMultipartUpload(
      validatedRequest
    );
  return { upload_url };
}

export async function handleCompleteAttachmentMultipartUpload(
  req: CompleteAttachmentMultipartUploadRequest
): Promise<CompleteAttachmentMultipartUploadResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    AttachmentMultipartCompletionRequestSchema
  );
  const attachment = await attachmentsDb.findAttachmentById(
    validatedRequest.attachment_id
  );
  if (attachment?.owner_profile_id !== authenticatedProfileId) {
    throw new NotFoundException(
      `Attachment ${validatedRequest.attachment_id} not found`
    );
  }
  if (validatedRequest.key !== attachment.original_key) {
    throw new BadRequestException(
      `Attachment ${validatedRequest.attachment_id} key does not match`
    );
  }
  try {
    await uploadAttachmentsService.completeMultipartUpload(validatedRequest);
  } catch (error) {
    throw mapMultipartCompletionError(error);
  }
  // The key matched the request's above. Counts the stored bytes against
  // the uploader's rolling upload budget; never fails the completion. If
  // completion failed above, or the size cannot be read here, the budget
  // entry stays pending and a later preparation reads the size.
  try {
    const read = await uploadAttachmentsService.readObjectSize(
      validatedRequest.key
    );
    if (read.exists) {
      await mediaUploadBudgetService.recordSize(
        attachment.id,
        authenticatedProfileId,
        read.bytes
      );
    }
  } catch {
    // Inconclusive read: left pending.
  }
  const completedAt = Time.currentMillis();
  await attachmentsDb.updateAttachment(
    {
      id: attachment.id,
      patch: {
        status: AttachmentStatus.VERIFYING,
        updated_at: completedAt
      }
    },
    { timer }
  );
  const refreshedAttachment = await attachmentsDb.findAttachmentById(
    attachment.id
  );
  const finalAttachment = refreshedAttachment ?? {
    ...attachment,
    status: AttachmentStatus.VERIFYING,
    updated_at: completedAt
  };
  await attachmentsStatusNotifier.notifyStatusTransition(finalAttachment, {
    timer
  });
  return mapAttachmentToApiAttachment(finalAttachment);
}
