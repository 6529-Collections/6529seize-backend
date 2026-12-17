import * as Joi from 'joi';
import { mapAttachmentToApiAttachment } from '@/api/attachments/attachments.mappers';
import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import {
  GetAttachmentRequest,
  GetAttachmentResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { attachmentsDb } from '@/attachments/attachments.db';
import { NotFoundException } from '@/exceptions';

const AttachmentParamsSchema: Joi.ObjectSchema<{ attachment_id: string }> =
  Joi.object({
    attachment_id: Joi.string().required()
  });

export async function handleGetAttachment(
  req: GetAttachmentRequest
): Promise<GetAttachmentResponse> {
  const params = getValidatedByJoiOrThrow(req.params, AttachmentParamsSchema);
  const authenticatedProfileId = await getAuthenticatedProfileIdOrNull(req);
  if (!authenticatedProfileId) {
    throw new NotFoundException(`Attachment ${params.attachment_id} not found`);
  }
  const attachment = await attachmentsDb.findAttachmentById(
    params.attachment_id
  );
  if (attachment?.owner_profile_id !== authenticatedProfileId) {
    throw new NotFoundException(`Attachment ${params.attachment_id} not found`);
  }
  return mapAttachmentToApiAttachment(attachment);
}
