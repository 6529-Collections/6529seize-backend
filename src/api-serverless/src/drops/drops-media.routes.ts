import { asyncRouter } from '../async.router';
import { Request, Response } from 'express';
import * as Joi from 'joi';
import { ApiResponse } from '../api-response';
import {
  getAuthenticatedProfileIdOrNull,
  needsAuthenticatedUser
} from '../auth/auth';
import { ForbiddenException } from '../../../exceptions';
import { NotFoundException } from '@/exceptions';
import { uploadMediaService } from '../media/upload-media.service';
import { multipartCompletionClientError } from '../media/multipart-completion-errors';
import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import { getValidatedByJoiOrThrow } from '../validation';
import { ApiCreateMediaUrlResponse } from '../generated/models/ApiCreateMediaUrlResponse';
import { ApiCreateMediaUploadUrlRequest } from '../generated/models/ApiCreateMediaUploadUrlRequest';
import { ApiStartMultipartMediaUploadResponse } from '../generated/models/ApiStartMultipartMediaUploadResponse';
import { ApiUploadPartOfMultipartUploadRequest } from '../generated/models/ApiUploadPartOfMultipartUploadRequest';
import { ApiUploadPartOfMultipartUploadResponse } from '../generated/models/ApiUploadPartOfMultipartUploadResponse';
import { ApiCompleteMultipartUploadRequest } from '../generated/models/ApiCompleteMultipartUploadRequest';
import { ApiCompleteMultipartUploadResponse } from '../generated/models/ApiCompleteMultipartUploadResponse';
import {
  ApiCompleteMultipartUploadRequestSchema,
  ApiUploadPartOfMultipartUploadRequestSchema,
  createMediaPrepRequestSchema
} from '../media/media-uplodad.validators';
import {
  DROP_MEDIA_ALLOWED_EXTENSIONS_BY_MIME_TYPE,
  DROP_MEDIA_ALLOWED_MIME_TYPES
} from '@/api/media/media-mime-types';
import {
  isMediaUploadFinished,
  mediaUploadReadyWait,
  toMediaUploadStatusResponse
} from '@/api/media/media-upload-ready-wait';
import { DropMediaUploadEntity } from '@/entities/IDropMediaUpload';
import { Timer } from '@/time';

const router = asyncRouter();

const GetDropMediaUploadStatusParamsSchema = Joi.object({
  media_upload_id: Joi.string().uuid().required()
});

router.get(
  '/uploads/:media_upload_id',
  needsAuthenticatedUser(),
  async (
    req: Request<{ media_upload_id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiCompleteMultipartUploadResponse>>
  ) => {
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
    res.send(toMediaUploadStatusResponse(settled));
  }
);

router.post(
  '/prep',
  needsAuthenticatedUser(),
  async (
    req: Request<any, any, ApiCreateMediaUploadUrlRequest, any, any>,
    res: Response<ApiResponse<ApiCreateMediaUrlResponse>>
  ) => {
    const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    const validatedRequest = getValidatedByJoiOrThrow(
      {
        content_type: req.body.content_type,
        file_name: req.body.file_name,
        purpose: req.body.purpose,
        author: authenticatedProfileId
      },
      MediaPrepRequestSchema
    );
    const response = await uploadMediaService.createSingedDropMediaUploadUrl({
      content_type: validatedRequest.content_type,
      author_id: validatedRequest.author,
      file_name: validatedRequest.file_name,
      purpose: validatedRequest.purpose
    });
    res.send(response);
  }
);

router.post(
  '/multipart-upload',
  needsAuthenticatedUser(),
  async (
    req: Request<any, any, ApiCreateMediaUploadUrlRequest, any, any>,
    res: Response<ApiResponse<ApiStartMultipartMediaUploadResponse>>
  ) => {
    const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    const validatedRequest = getValidatedByJoiOrThrow(
      {
        ...req.body,
        author: authenticatedProfileId
      },
      MediaPrepRequestSchema
    );

    const response =
      await uploadMediaService.getDropMediaMultipartUploadKeyAndUploadId({
        content_type: validatedRequest.content_type,
        author_id: validatedRequest.author,
        file_name: validatedRequest.file_name,
        purpose: validatedRequest.purpose
      });

    res.send(response);
  }
);

router.post(
  '/multipart-upload/part',
  needsAuthenticatedUser(),
  async (
    req: Request<any, any, ApiUploadPartOfMultipartUploadRequest, any, any>,
    res: Response<ApiResponse<ApiUploadPartOfMultipartUploadResponse>>
  ) => {
    const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    const validatedRequest = getValidatedByJoiOrThrow(
      req.body,
      ApiUploadPartOfMultipartUploadRequestSchema
    );

    const url = await uploadMediaService.getSignedUrlForPartOfMultipartUpload({
      ...validatedRequest,
      authenticatedProfileId
    });

    res.send({
      upload_url: url
    });
  }
);

router.post(
  '/multipart-upload/completion',
  needsAuthenticatedUser(),
  async (
    req: Request<any, any, ApiCompleteMultipartUploadRequest, any, any>,
    res: Response<ApiResponse<ApiCompleteMultipartUploadResponse>>
  ) => {
    const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    const validatedRequest = getValidatedByJoiOrThrow(
      req.body,
      ApiCompleteMultipartUploadRequestSchema
    );
    let response: ApiCompleteMultipartUploadResponse;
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
    res.send(
      await mediaUploadReadyWait.settleCompletion(
        response,
        Timer.getFromRequest(req)
      )
    );
  }
);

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

const MediaPrepRequestSchema = createMediaPrepRequestSchema({
  allowedMimeTypes: [...DROP_MEDIA_ALLOWED_MIME_TYPES],
  allowedExtensionsByMimeType: DROP_MEDIA_ALLOWED_EXTENSIONS_BY_MIME_TYPE
});

export default router;
