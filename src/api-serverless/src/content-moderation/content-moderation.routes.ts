import { asyncRouter } from '@/api/async.router';
import { needsAuthenticatedUser } from '@/api/auth/auth';
import { contentModerationService } from '@/content-moderation/content-moderation.service';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import {
  ContentReportReason,
  DropModerationStatus
} from '@/entities/IContentModeration';
import { CustomApiCompliantException } from '@/exceptions';
import { Request, Response } from 'express';
import * as Joi from 'joi';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { dropsService } from '@/api/drops/drops.api.service';
import { broadcastDropModerationChange } from './moderation-broadcast';
import { ApiProfileBlockState } from '@/api/generated/models/ApiProfileBlockState';
import { ApiDropHiddenState } from '@/api/generated/models/ApiDropHiddenState';
import { ApiContentModerationReportResponse } from '@/api/generated/models/ApiContentModerationReportResponse';
import { ApiContentModerationDropDecisionResponse } from '@/api/generated/models/ApiContentModerationDropDecisionResponse';
import { ApiContentModerationProfileStatusResponse } from '@/api/generated/models/ApiContentModerationProfileStatusResponse';
import { ApiContentModerationReportWithdrawalResponse } from '@/api/generated/models/ApiContentModerationReportWithdrawalResponse';
import { assertModerationDeveloper } from '@/content-moderation/moderation-developer-access';
import { assertDropModerationOpen } from '@/content-moderation/chain-drop-moderation';
import { getRequiredProfileId } from '@/api/content-moderation/content-moderation-request-context';

const router = asyncRouter();
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

const ReportSchema = Joi.object({
  reason: Joi.string()
    .valid(...Object.values(ContentReportReason))
    .required(),
  notes: Joi.string().trim().max(1000).allow('', null).default(null),
  hide_drop: Joi.boolean().default(true),
  block_author: Joi.boolean().default(false)
}).required();

router.put(
  '/profiles/:profile_id/block',
  needsAuthenticatedUser(),
  async (
    req: Request<{ profile_id: string }>,
    res: Response<ApiProfileBlockState>
  ) => {
    const { profileId, timer, authenticationContext } =
      await getRequiredProfileId(req);
    await contentModerationDb.blockProfile(profileId, req.params.profile_id, {
      timer,
      authenticationContext
    });
    res.send({ blocked: true });
  }
);

router.delete(
  '/profiles/:profile_id/block',
  needsAuthenticatedUser(),
  async (
    req: Request<{ profile_id: string }>,
    res: Response<ApiProfileBlockState>
  ) => {
    const { profileId, timer, authenticationContext } =
      await getRequiredProfileId(req);
    await contentModerationDb.unblockProfile(profileId, req.params.profile_id, {
      timer,
      authenticationContext
    });
    res.send({ blocked: false });
  }
);

router.put(
  '/drops/:drop_id/hide',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }>,
    res: Response<ApiDropHiddenState>
  ) => {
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
    res.send({ hidden: true });
  }
);

router.delete(
  '/drops/:drop_id/hide',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }>,
    res: Response<ApiDropHiddenState>
  ) => {
    const { profileId, timer, authenticationContext } =
      await getRequiredProfileId(req);
    // Unhiding writes the drop id to the audit log, which holds 50.
    assertDropModerationOpen(req.params.drop_id);
    await contentModerationDb.unhideDrop(profileId, req.params.drop_id, {
      timer,
      authenticationContext
    });
    res.send({ hidden: false });
  }
);

router.post(
  '/drops/:drop_id/reports',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }>,
    res: Response<ApiContentModerationReportResponse>
  ) => {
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
    res
      .status(201)
      .send(result as unknown as ApiContentModerationReportResponse);
  }
);

router.delete(
  '/drops/:drop_id/reports/mine',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }>,
    res: Response<ApiContentModerationReportWithdrawalResponse>
  ) => {
    const { profileId, timer, authenticationContext } =
      await getRequiredProfileId(req);
    const result = await contentModerationService.withdrawReport(
      profileId,
      req.params.drop_id,
      { timer, authenticationContext }
    );
    await broadcastDropModerationChange(req.params.drop_id, timer);
    res.send(result as unknown as ApiContentModerationReportWithdrawalResponse);
  }
);

router.post(
  '/drops/:drop_id/decision',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }>,
    _res: Response<ApiContentModerationDropDecisionResponse>
  ) => {
    const { timer, authenticationContext } = await getRequiredProfileId(req);
    await assertModerationDeveloper({ timer, authenticationContext });
    throw new CustomApiCompliantException(
      409,
      'Open the moderation check and review its latest revision before acting.',
      'MODERATION_REVIEW_REQUIRED'
    );
  }
);

router.post(
  '/profiles/:profile_id/status',
  needsAuthenticatedUser(),
  async (
    req: Request<{ profile_id: string }>,
    _res: Response<ApiContentModerationProfileStatusResponse>
  ) => {
    const { timer, authenticationContext } = await getRequiredProfileId(req);
    await assertModerationDeveloper({ timer, authenticationContext });
    throw new CustomApiCompliantException(
      409,
      'Open the moderation profile check and review its latest revision before acting.',
      'MODERATION_REVIEW_REQUIRED'
    );
  }
);

export default router;
