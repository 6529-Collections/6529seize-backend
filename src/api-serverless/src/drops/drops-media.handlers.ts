import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import type {
  CompleteDropMultipartUploadRequest,
  CompleteDropMultipartUploadResponse,
  CreateDropMediaUrlRequest,
  CreateDropMediaUrlResponse,
  CreateMultipartDropMediaUrlRequest,
  CreateMultipartDropMediaUrlResponse,
  GetDropMediaUploadStatusRequest,
  GetDropMediaUploadStatusResponse,
  UploadPartOfDropMultipartUploadRequest,
  UploadPartOfDropMultipartUploadResponse
} from '@/api/generated/routes/operations';
import {
  DROP_MEDIA_ALLOWED_EXTENSIONS_BY_MIME_TYPE,
  DROP_MEDIA_ALLOWED_MIME_TYPES
} from '@/api/media/media-mime-types';
import {
  ApiCompleteMultipartUploadRequestSchema,
  ApiUploadPartOfMultipartUploadRequestSchema,
  createMediaPrepRequestSchema
} from '@/api/media/media-uplodad.validators';
import {
  isMediaUploadFinished,
  mediaUploadReadyWait,
  toMediaUploadStatusResponse
} from '@/api/media/media-upload-ready-wait';
import { multipartCompletionClientError } from '@/api/media/multipart-completion-errors';
import { uploadMediaService } from '@/api/media/upload-media.service';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import { DropMediaUploadEntity } from '@/entities/IDropMediaUpload';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import { Timer } from '@/time';
import * as Joi from 'joi';

const MediaPrepRequestSchema = createMediaPrepRequestSchema({
  allowedMimeTypes: [...DROP_MEDIA_ALLOWED_MIME_TYPES],
  allowedExtensionsByMimeType: DROP_MEDIA_ALLOWED_EXTENSIONS_BY_MIME_TYPE
});

async function getProfileIdOrThrow(
  req: Parameters<typeof getAuthenticatedProfileIdOrNull>[0]
): Promise<string> {
  const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  return authenticatedProfileId;
}

export async function handleCreateDropMediaUrl(
  req: CreateDropMediaUrlRequest
): Promise<CreateDropMediaUrlResponse> {
  const authenticatedProfileId = await getProfileIdOrThrow(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    {
      content_type: req.body.content_type,
      file_name: req.body.file_name,
      purpose: req.body.purpose,
      author: authenticatedProfileId
    },
    MediaPrepRequestSchema
  );
  return uploadMediaService.createSingedDropMediaUploadUrl({
    content_type: validatedRequest.content_type,
    author_id: validatedRequest.author,
    file_name: validatedRequest.file_name,
    purpose: validatedRequest.purpose
  });
}

export async function handleCreateMultipartDropMediaUrl(
  req: CreateMultipartDropMediaUrlRequest
): Promise<CreateMultipartDropMediaUrlResponse> {
  const authenticatedProfileId = await getProfileIdOrThrow(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    {
      ...req.body,
      author: authenticatedProfileId
    },
    MediaPrepRequestSchema
  );
  return uploadMediaService.getDropMediaMultipartUploadKeyAndUploadId({
    content_type: validatedRequest.content_type,
    author_id: validatedRequest.author,
    file_name: validatedRequest.file_name,
    purpose: validatedRequest.purpose
  });
}

export async function handleUploadPartOfDropMultipartUpload(
  req: UploadPartOfDropMultipartUploadRequest
): Promise<UploadPartOfDropMultipartUploadResponse> {
  const authenticatedProfileId = await getProfileIdOrThrow(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    ApiUploadPartOfMultipartUploadRequestSchema
  );
  const url = await uploadMediaService.getSignedUrlForPartOfMultipartUpload({
    ...validatedRequest,
    authenticatedProfileId
  });
  return { upload_url: url };
}

export async function handleCompleteDropMultipartUpload(
  req: CompleteDropMultipartUploadRequest
): Promise<CompleteDropMultipartUploadResponse> {
  const authenticatedProfileId = await getProfileIdOrThrow(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    ApiCompleteMultipartUploadRequestSchema
  );
  let response: CompleteDropMultipartUploadResponse;
  try {
    response = await uploadMediaService.completeMultipartUpload({
      ...validatedRequest,
      authenticatedProfileId
    });
  } catch (error) {
    // An upload that no longer exists or parts that do not match it are
    // the client's error (400), as on the attachments route.
    throw multipartCompletionClientError(error) ?? error;
  }
  return mediaUploadReadyWait.settleCompletion(
    response,
    Timer.getFromRequest(req)
  );
}

const GetDropMediaUploadStatusParamsSchema = Joi.object<{
  media_upload_id: string;
}>({
  media_upload_id: Joi.string().uuid().required()
});

export async function handleGetDropMediaUploadStatus(
  req: GetDropMediaUploadStatusRequest
): Promise<GetDropMediaUploadStatusResponse> {
  const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  const { media_upload_id } = getValidatedByJoiOrThrow(
    req.params,
    GetDropMediaUploadStatusParamsSchema
  );
  const upload = await findUploadForStatusRead(media_upload_id);
  if (!upload) {
    throw new NotFoundException('Media upload not found');
  }
  if (upload.profile_id !== authenticatedProfileId) {
    throw new ForbiddenException('Cannot read this media upload');
  }
  // A completed image is held until it is ready or failed, up to
  // MEDIA_READY_WAIT, so a polling client learns it at once.
  const settled = await mediaUploadReadyWait.untilSettled(
    upload,
    Timer.getFromRequest(req)
  );
  return toMediaUploadStatusResponse(settled);
}

/**
 * A ready or failed upload never changes again, so the replica may answer
 * it. A missing or unfinished row may only be replica lag (an upload just
 * started or completed), so it is read again on the primary.
 */
async function findUploadForStatusRead(
  id: string
): Promise<DropMediaUploadEntity | null> {
  const replicaRow = await dropMediaUploadsDb.findById(id);
  if (replicaRow && isMediaUploadFinished(replicaRow.status)) {
    return replicaRow;
  }
  return await dropMediaUploadsDb.findByIdOnPrimary(id);
}
