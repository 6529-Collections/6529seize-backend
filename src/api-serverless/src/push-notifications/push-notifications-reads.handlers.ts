import { getAuthenticationContext } from '@/api/auth/auth';
import {
  GetDevicesRequest,
  GetDevicesResponse,
  GetPushNotificationSettingsRequest,
  GetPushNotificationSettingsResponse
} from '@/api/generated/routes/operations';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { pushNotificationSettingsDb } from '@/api/push-notifications/push-notification-settings.db';
import { PROXY_PUSH_NOTIFICATIONS_MESSAGE } from '@/api/push-notifications/push-notifications-proxy';
import { getDevicesForProfile } from '@/api/push-notifications/push-notifications.db';
import { ForbiddenException } from '@/exceptions';

export async function handleGetDevices(
  req: GetDevicesRequest
): Promise<GetDevicesResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const profileId = authenticationContext.getActingAsId();
  if (!profileId) {
    throw new ForbiddenException(
      'You need to create a profile to view devices'
    );
  }
  rejectProxySession(authenticationContext, PROXY_PUSH_NOTIFICATIONS_MESSAGE);

  const devices = await getDevicesForProfile(profileId);
  return devices;
}

export async function handleGetPushNotificationSettings(
  req: GetPushNotificationSettingsRequest
): Promise<GetPushNotificationSettingsResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const profileId = authenticationContext.getActingAsId();
  if (!profileId) {
    throw new ForbiddenException(
      'You need to create a profile to access push notification settings'
    );
  }
  rejectProxySession(authenticationContext, PROXY_PUSH_NOTIFICATIONS_MESSAGE);

  const deviceId = req.params.device_id;
  const settings = await pushNotificationSettingsDb.getPushNotificationSettings(
    profileId,
    deviceId
  );

  return settings;
}
