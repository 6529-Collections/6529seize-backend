import * as Joi from 'joi';
import { getAuthenticationContext } from '@/api/auth/auth';
import { ApiPushNotificationSettings } from '@/api/generated/models/ApiPushNotificationSettings';
import {
  DeleteDeviceRequest,
  DeleteDeviceResponse,
  UpdatePushNotificationSettingsRequest,
  UpdatePushNotificationSettingsResponse
} from '@/api/generated/routes/operations';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { pushNotificationSettingsDb } from '@/api/push-notifications/push-notification-settings.db';
import { PROXY_PUSH_NOTIFICATIONS_MESSAGE } from '@/api/push-notifications/push-notifications-proxy';
import { deleteDevice } from '@/api/push-notifications/push-notifications.db';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { PushNotificationSettingsData } from '@/entities/IPushNotificationSettings';
import { ForbiddenException } from '@/exceptions';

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
