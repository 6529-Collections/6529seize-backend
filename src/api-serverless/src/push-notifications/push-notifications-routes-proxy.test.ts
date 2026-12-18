jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(),
  needsAuthenticatedUser: () => jest.fn()
}));

jest.mock('./push-notification-settings.db', () => ({
  pushNotificationSettingsDb: {
    getPushNotificationSettings: jest.fn(),
    upsertPushNotificationSettings: jest.fn()
  }
}));

jest.mock('./push-notifications.db', () => ({
  deleteDevice: jest.fn(),
  getDevicesForProfile: jest.fn()
}));

jest.mock('./push-notifications.service', () => ({
  requestInstallationBadgeRefresh: jest.fn()
}));

jest.mock('./push-installation.db', () => ({
  registerInstallationDevice: jest.fn()
}));

import { getAuthenticationContext } from '@/api/auth/auth';
import { AuthenticationContext } from '@/auth-context';
import { ForbiddenException } from '@/exceptions';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { pushNotificationSettingsDb } from './push-notification-settings.db';
import { deleteDevice, getDevicesForProfile } from './push-notifications.db';
import { registerInstallationDevice } from './push-installation.db';
import {
  handleGetDevices,
  handleGetPushNotificationSettings
} from './push-notifications-reads.handlers';
import {
  handleDeleteDevice,
  handleRegisterPushNotificationToken,
  handleUpdatePushNotificationSettings
} from './push-notifications-writes.handlers';

function proxyContext() {
  return new AuthenticationContext({
    authenticatedWallet: '0xproxy',
    authenticatedProfileId: 'proxy-profile',
    roleProfileId: 'grantor-profile',
    activeProxyActions: Object.values(ProfileProxyActionType).map(
      (type, index) => ({
        id: `action-${index}`,
        type,
        credit_amount: null,
        credit_spent: null
      })
    )
  });
}

// Every push notification route is generated since wave 4: each one sends
// its handler's result.
const HANDLERS: Record<string, (req: any) => Promise<unknown>> = {
  'post /register': handleRegisterPushNotificationToken,
  'get /devices': handleGetDevices,
  'delete /devices/:device_id': handleDeleteDevice,
  'get /settings/:device_id': handleGetPushNotificationSettings,
  'put /settings/:device_id': handleUpdatePushNotificationSettings
};

const validRegisterBody = {
  token: 'push-token',
  device_id: 'device-1',
  platform: 'ios',
  installation_secret: 'a'.repeat(64),
  installation_revision: 1
};

describe('push notification routes for proxy sessions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getAuthenticationContext).mockResolvedValue(proxyContext());
  });

  it.each([
    ['post', '/register', { body: validRegisterBody, params: {} }],
    ['get', '/devices', { body: {}, params: {} }],
    ['delete', '/devices/:device_id', { body: {}, params: { device_id: 'd' } }],
    ['get', '/settings/:device_id', { body: {}, params: { device_id: 'd' } }],
    [
      'put',
      '/settings/:device_id',
      { body: { drop_quoted: true }, params: { device_id: 'd' } }
    ]
  ])('rejects a proxy on %s %s', async (method, path, req) => {
    const handler = HANDLERS[`${method} ${path}`];

    await expect(handler(req)).rejects.toThrow(
      new ForbiddenException('Proxies cannot manage push notifications')
    );

    expect(registerInstallationDevice).not.toHaveBeenCalled();
    expect(getDevicesForProfile).not.toHaveBeenCalled();
    expect(deleteDevice).not.toHaveBeenCalled();
    expect(
      pushNotificationSettingsDb.getPushNotificationSettings
    ).not.toHaveBeenCalled();
    expect(
      pushNotificationSettingsDb.upsertPushNotificationSettings
    ).not.toHaveBeenCalled();
  });

  it('still serves direct sessions', async () => {
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId('member'));
    jest.mocked(getDevicesForProfile).mockResolvedValue([]);
    await expect(
      handleGetDevices({ body: {}, params: {} } as any)
    ).resolves.toEqual([]);

    expect(getDevicesForProfile).toHaveBeenCalledWith('member');
  });
});
