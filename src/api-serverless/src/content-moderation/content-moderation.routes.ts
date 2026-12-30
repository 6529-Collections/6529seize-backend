import { asyncRouter } from '@/api/async.router';
import { needsAuthenticatedUser } from '@/api/auth/auth';
import { CustomApiCompliantException } from '@/exceptions';
import { Request, Response } from 'express';
import { ApiContentModerationDropDecisionResponse } from '@/api/generated/models/ApiContentModerationDropDecisionResponse';
import { ApiContentModerationProfileStatusResponse } from '@/api/generated/models/ApiContentModerationProfileStatusResponse';
import { assertModerationDeveloper } from '@/content-moderation/moderation-developer-access';
import { getRequiredProfileId } from '@/api/content-moderation/content-moderation-request-context';

// Only the two retired moderator writes are left here: since September they
// never succeed (403 outside the 6529 Dev Team, otherwise 409), and the spec
// documents no 2xx for them, so the route generator cannot serve them.
//
// This router runs for every /content-moderation request, the generated
// routes' included, so its Cache-Control stays: every answer under the
// prefix (404s too) keeps the header it has always had. The generated
// content moderation routes set the same header themselves
// (`headers.beforeAuth`), so they don't depend on it.
const router = asyncRouter();
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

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
