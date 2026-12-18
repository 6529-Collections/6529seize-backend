import { Request, Response } from 'express';
import { PushNotificationDevice } from '../../../entities/IPushNotification';
import { ForbiddenException, UnauthorisedException } from '../../../exceptions';
import { ApiResponse } from '../api-response';
import { asyncRouter } from '../async.router';
import { getAuthenticationContext, needsAuthenticatedUser } from '../auth/auth';
import { ApiRegisterPushNotificationTokenRequest } from '../generated/models/ApiRegisterPushNotificationTokenRequest';
import { getValidatedByJoiOrThrow } from '../validation';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { PROXY_PUSH_NOTIFICATIONS_MESSAGE } from '@/api/push-notifications/push-notifications-proxy';

import { requestInstallationBadgeRefresh } from './push-notifications.service';
import { registerInstallationDevice } from './push-installation.db';

import { registerPushNotificationTokenRequestSchema } from './register-push-notification.schema';

const router = asyncRouter();

router.post(
  `/register`,
  needsAuthenticatedUser(),
  async function (
    req: Request<any, any, ApiRegisterPushNotificationTokenRequest, any, any>,
    res: Response<
      ApiResponse<{
        success: boolean;
      }>
    >
  ) {
    const validatedRequest = getValidatedByJoiOrThrow(
      req.body,
      registerPushNotificationTokenRequestSchema
    );

    const { token, device_id, profile_id, platform } = validatedRequest;
    const authenticationContext = await getAuthenticationContext(req);
    const actingAsProfileId = authenticationContext.getActingAsId();

    if (!actingAsProfileId) {
      throw new ForbiddenException(
        'You need to create a profile to register for push notifications'
      );
    }
    rejectProxySession(authenticationContext, PROXY_PUSH_NOTIFICATIONS_MESSAGE);

    const resolvedProfileId = profile_id ?? actingAsProfileId;

    if (resolvedProfileId !== actingAsProfileId) {
      throw new UnauthorisedException(
        'Profile ID does not match authenticated acting profile'
      );
    }

    const pushNotificationDevice: PushNotificationDevice = {
      device_id,
      token,
      platform,
      include_competitions: validatedRequest.include_competitions === true,
      profile_id: resolvedProfileId
    };

    await registerInstallationDevice(
      pushNotificationDevice,
      {
        installation_secret: validatedRequest.installation_secret,
        installation_revision: validatedRequest.installation_revision,
        previous_device_id: validatedRequest.previous_device_id
      },
      {}
    );

    if (validatedRequest.previous_device_id)
      await requestInstallationBadgeRefresh(device_id);
    res.status(201).send({
      success: true
    });
  }
);

export default router;
