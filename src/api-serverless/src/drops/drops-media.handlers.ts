import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import type {
  GetDropMediaUploadStatusRequest,
  GetDropMediaUploadStatusResponse
} from '@/api/generated/routes/operations';
import {
  isMediaUploadFinished,
  mediaUploadReadyWait,
  toMediaUploadStatusResponse
} from '@/api/media/media-upload-ready-wait';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import { DropMediaUploadEntity } from '@/entities/IDropMediaUpload';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import { Timer } from '@/time';
import * as Joi from 'joi';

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
