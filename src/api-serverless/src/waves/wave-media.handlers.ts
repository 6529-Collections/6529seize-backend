import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import type {
  CompleteWaveMultipartUploadRequest,
  CompleteWaveMultipartUploadResponse,
  CreateMultipartWaveMediaUrlRequest,
  CreateMultipartWaveMediaUrlResponse,
  CreateWaveMediaUrlRequest,
  CreateWaveMediaUrlResponse,
  UploadPartOfWaveMultipartUploadRequest,
  UploadPartOfWaveMultipartUploadResponse
} from '@/api/generated/routes/operations';
import {
  ApiCompleteMultipartUploadRequestSchema,
  ApiUploadPartOfMultipartUploadRequestSchema,
  createMediaPrepRequestSchema
} from '@/api/media/media-uplodad.validators';
import { mediaUploadReadyWait } from '@/api/media/media-upload-ready-wait';
import { uploadMediaService } from '@/api/media/upload-media.service';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { ForbiddenException } from '@/exceptions';
import { Timer } from '@/time';

const MediaPrepRequestSchema = createMediaPrepRequestSchema({
  allowedMimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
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

export async function handleCreateWaveMediaUrl(
  req: CreateWaveMediaUrlRequest
): Promise<CreateWaveMediaUrlResponse> {
  const authenticatedProfileId = await getProfileIdOrThrow(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    {
      content_type: req.body.content_type,
      file_name: req.body.file_name,
      // Validated for shared clients; wave media is always chat.
      purpose: req.body.purpose,
      author: authenticatedProfileId
    },
    MediaPrepRequestSchema
  );
  return uploadMediaService.createSingedWaveMediaUploadUrl({
    content_type: validatedRequest.content_type,
    file_name: validatedRequest.file_name,
    author_id: validatedRequest.author
  });
}

export async function handleCreateMultipartWaveMediaUrl(
  req: CreateMultipartWaveMediaUrlRequest
): Promise<CreateMultipartWaveMediaUrlResponse> {
  const authenticatedProfileId = await getProfileIdOrThrow(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    {
      ...req.body,
      author: authenticatedProfileId
    },
    MediaPrepRequestSchema
  );
  return uploadMediaService.getWaveMediaMultipartUploadKeyAndUploadId({
    content_type: validatedRequest.content_type,
    author_id: validatedRequest.author,
    file_name: validatedRequest.file_name
  });
}

export async function handleUploadPartOfWaveMultipartUpload(
  req: UploadPartOfWaveMultipartUploadRequest
): Promise<UploadPartOfWaveMultipartUploadResponse> {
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

export async function handleCompleteWaveMultipartUpload(
  req: CompleteWaveMultipartUploadRequest
): Promise<CompleteWaveMultipartUploadResponse> {
  const authenticatedProfileId = await getProfileIdOrThrow(req);
  const validatedRequest = getValidatedByJoiOrThrow(
    req.body,
    ApiCompleteMultipartUploadRequestSchema
  );
  const response = await uploadMediaService.completeMultipartUpload({
    ...validatedRequest,
    authenticatedProfileId
  });
  // Wave pictures are images: hold for the outcome as drop media does.
  return mediaUploadReadyWait.settleCompletion(
    response,
    Timer.getFromRequest(req)
  );
}
