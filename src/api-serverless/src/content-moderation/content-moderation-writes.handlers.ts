import { getRequiredProfileId } from '@/api/content-moderation/content-moderation-request-context';
import { broadcastDropModerationChange } from '@/api/content-moderation/moderation-broadcast';
import { dropsService } from '@/api/drops/drops.api.service';
import { ApiContentModerationReportResponse } from '@/api/generated/models/ApiContentModerationReportResponse';
import { ApiContentModerationReportWithdrawalResponse } from '@/api/generated/models/ApiContentModerationReportWithdrawalResponse';
import {
  BlockProfileRequest,
  BlockProfileResponse,
  HideDropRequest,
  HideDropResponse,
  ReportDropRequest,
  ReportDropResponse,
  UnblockProfileRequest,
  UnblockProfileResponse,
  UnhideDropRequest,
  UnhideDropResponse,
  WithdrawContentModerationReportRequest,
  WithdrawContentModerationReportResponse
} from '@/api/generated/routes/operations';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { assertDropModerationOpen } from '@/content-moderation/chain-drop-moderation';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { contentModerationService } from '@/content-moderation/content-moderation.service';
import {
  ContentReportReason,
  DropModerationStatus
} from '@/entities/IContentModeration';
import * as Joi from 'joi';

// The router-wide `Cache-Control: private, no-store` of the hand-wired
// content moderation routes is these operations' `headers.beforeAuth`.

const ReportSchema = Joi.object({
  reason: Joi.string()
    .valid(...Object.values(ContentReportReason))
    .required(),
  notes: Joi.string().trim().max(1000).allow('', null).default(null),
  hide_drop: Joi.boolean().default(true),
  block_author: Joi.boolean().default(false)
}).required();

export async function handleBlockProfile(
  req: BlockProfileRequest
): Promise<BlockProfileResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  await contentModerationDb.blockProfile(profileId, req.params.profile_id, {
    timer,
    authenticationContext
  });
  return { blocked: true };
}

export async function handleUnblockProfile(
  req: UnblockProfileRequest
): Promise<UnblockProfileResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  await contentModerationDb.unblockProfile(profileId, req.params.profile_id, {
    timer,
    authenticationContext
  });
  return { blocked: false };
}

export async function handleHideDrop(
  req: HideDropRequest
): Promise<HideDropResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  await dropsService.findDropByIdOrThrow(
    { dropId: req.params.drop_id },
    { timer, authenticationContext }
  );
  assertDropModerationOpen(req.params.drop_id);
  await contentModerationDb.hideDrop(profileId, req.params.drop_id, {
    timer,
    authenticationContext
  });
  return { hidden: true };
}

export async function handleUnhideDrop(
  req: UnhideDropRequest
): Promise<UnhideDropResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  // Unhiding writes the drop id to the audit log, which holds 50.
  assertDropModerationOpen(req.params.drop_id);
  await contentModerationDb.unhideDrop(profileId, req.params.drop_id, {
    timer,
    authenticationContext
  });
  return { hidden: false };
}

export async function handleReportDrop(
  req: ReportDropRequest
): Promise<ReportDropResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  await dropsService.findDropByIdOrThrow(
    { dropId: req.params.drop_id },
    { timer, authenticationContext }
  );
  assertDropModerationOpen(req.params.drop_id);
  const body = getValidatedByJoiOrThrow(req.body, ReportSchema);
  const result = await contentModerationService.submitReport(
    {
      dropId: req.params.drop_id,
      reporterProfileId: profileId,
      reason: body.reason,
      notes: body.notes || null,
      hideDrop: true,
      blockAuthor: body.block_author
    },
    { timer, authenticationContext }
  );
  if (result.drop_status !== DropModerationStatus.VISIBLE) {
    await broadcastDropModerationChange(req.params.drop_id, timer);
  }
  return result as unknown as ApiContentModerationReportResponse;
}

export async function handleWithdrawContentModerationReport(
  req: WithdrawContentModerationReportRequest
): Promise<WithdrawContentModerationReportResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  const result = await contentModerationService.withdrawReport(
    profileId,
    req.params.drop_id,
    { timer, authenticationContext }
  );
  await broadcastDropModerationChange(req.params.drop_id, timer);
  return result as unknown as ApiContentModerationReportWithdrawalResponse;
}
