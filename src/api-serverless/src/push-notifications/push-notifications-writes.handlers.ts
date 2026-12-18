import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiPushNotificationSettings } from '@/api/generated/models/ApiPushNotificationSettings';
import {
  DeleteDeviceRequest,
  DeleteDeviceResponse,
  RegisterPushNotificationTokenRequest,
  RegisterPushNotificationTokenResponse,
  UpdatePushNotificationSettingsRequest,
  UpdatePushNotificationSettingsResponse
} from '@/api/generated/routes/operations';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { pushNotificationSettingsDb } from '@/api/push-notifications/push-notification-settings.db';
import { registerInstallationDevice } from '@/api/push-notifications/push-installation.db';
import { PROXY_PUSH_NOTIFICATIONS_MESSAGE } from '@/api/push-notifications/push-notifications-proxy';
import { deleteDevice } from '@/api/push-notifications/push-notifications.db';
import { requestInstallationBadgeRefresh } from '@/api/push-notifications/push-notifications.service';
import { registerPushNotificationTokenRequestSchema } from '@/api/push-notifications/register-push-notification.schema';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { PushNotificationDevice } from '@/entities/IPushNotification';
import { PushNotificationSettingsData } from '@/entities/IPushNotificationSettings';
import { ForbiddenException, UnauthorisedException } from '@/exceptions';

const settingsSchema: Joi.ObjectSchema<Partial<PushNotificationSettingsData>> =
  Joi.object({
    identity_subscribed: Joi.boolean().optional(),
    identity_mentioned: Joi.boolean().optional(),
    identity_rep: Joi.boolean().optional(),
    identity_nic: Joi.boolean().optional(),
    drop_quoted: Joi.boolean().optional(),
    drop_replied: Joi.boolean().optional(),
    drop_voted: Joi.boolean().optional(),
    drop_reacted: Joi.boolean().optional(),
    drop_boosted: Joi.boolean().optional(),
    wave_created: Joi.boolean().optional(),
    subscription_coverage: Joi.boolean().optional()
  });

/**
 * Installed apps that never update call this: its 201 `{"success": true}`
 * must stay exactly as it is.
 */
export async function handleRegisterPushNotificationToken(
  req: RegisterPushNotificationTokenRequest
): Promise<RegisterPushNotificationTokenResponse> {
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
  return {
    success: true
  };
}

export async function handleDeleteDevice(
  req: DeleteDeviceRequest
): Promise<DeleteDeviceResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const profileId = authenticationContext.getActingAsId();
  if (!profileId) {
    throw new ForbiddenException(
      'You need to create a profile to delete devices'
    );
  }
  rejectProxySession(authenticationContext, PROXY_PUSH_NOTIFICATIONS_MESSAGE);

  const deviceId = req.params.device_id;
  await deleteDevice(profileId, deviceId);
}

export async function handleUpdatePushNotificationSettings(
  req: UpdatePushNotificationSettingsRequest
): Promise<UpdatePushNotificationSettingsResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const profileId = authenticationContext.getActingAsId();
  if (!profileId) {
    throw new ForbiddenException(
      'You need to create a profile to update push notification settings'
    );
  }
  rejectProxySession(authenticationContext, PROXY_PUSH_NOTIFICATIONS_MESSAGE);

  const deviceId = req.params.device_id;
  const validatedSettings = getValidatedByJoiOrThrow(
    req.body as Partial<PushNotificationSettingsData>,
    settingsSchema
  );

  const updatedSettings =
    await pushNotificationSettingsDb.upsertPushNotificationSettings(
      profileId,
      deviceId,
      validatedSettings
    );

  return updatedSettings as unknown as ApiPushNotificationSettings;
}
