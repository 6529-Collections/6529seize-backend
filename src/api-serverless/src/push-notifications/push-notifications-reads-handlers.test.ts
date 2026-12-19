import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';

const mockAuthenticationContext = jest.fn();
const mockProfileIdOfWallet = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: mockAuthenticationContext,
  getAuthenticatedProfileIdOrNull: mockProfileIdOfWallet,
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  // A signed-in wallet passes, with or without a profile.
  needsAuthenticatedUser:
    () => async (_req: Request, res: Response, next: NextFunction) => {
      const auth = await mockAuthenticationContext();
      if (
        auth.authenticatedWallet === null &&
        !auth.isUserFullyAuthenticated()
      ) {
        res.status(401).send({ error: 'Authentication required' });
        return;
      }
      next();
    }
}));
jest.mock('@/api/push-notifications/push-notifications.db', () => ({
  ...jest.requireActual('@/api/push-notifications/push-notifications.db'),
  getDevicesForProfile: jest.fn()
}));
jest.mock('@/api/push-notifications/push-notification-settings.db', () => ({
  pushNotificationSettingsDb: { getPushNotificationSettings: jest.fn() }
}));

import { getDevicesForProfile } from '@/api/push-notifications/push-notifications.db';
import { pushNotificationSettingsDb } from '@/api/push-notifications/push-notification-settings.db';
import type { PushNotificationSettingsData } from '@/entities/IPushNotificationSettings';

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const anonymous = AuthenticationContext.notAuthenticated();
const member = AuthenticationContext.fromProfileId('member');
const proxy = new AuthenticationContext({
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
const noProfile = new AuthenticationContext({
  authenticatedWallet: '0xnoprofile',
  authenticatedProfileId: null,
  roleProfileId: null,
  activeProxyActions: []
});

const validationEnv = {
  OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
  OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
};
beforeAll(() => {
  process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
});
afterAll(() => {
  for (const [name, value] of Object.entries(validationEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(() => {
  jest.clearAllMocks();
  mockAuthenticationContext.mockResolvedValue(member);
});

describe('push notification reads on the generated router', () => {
  it.each(['/push-notifications/devices', '/push-notifications/settings/d1'])(
    'refuses %s without sign-in',
    async (path) => {
      mockAuthenticationContext.mockResolvedValue(anonymous);

      await expect(get(path)).resolves.toEqual({
        status: 401,
        body: { error: 'Authentication required' }
      });
    }
  );

  it.each([
    [
      '/push-notifications/devices',
      'You need to create a profile to view devices'
    ],
    [
      '/push-notifications/settings/d1',
      'You need to create a profile to access push notification settings'
    ]
  ])('refuses %s without a profile', async (path, error) => {
    mockAuthenticationContext.mockResolvedValue(noProfile);

    await expect(get(path)).resolves.toEqual({ status: 403, body: { error } });
  });

  it.each(['/push-notifications/devices', '/push-notifications/settings/d1'])(
    'refuses %s through a proxy',
    async (path) => {
      mockAuthenticationContext.mockResolvedValue(proxy);

      await expect(get(path)).resolves.toEqual({
        status: 403,
        body: { error: 'Proxies cannot manage push notifications' }
      });
      expect(getDevicesForProfile).not.toHaveBeenCalled();
      expect(
        pushNotificationSettingsDb.getPushNotificationSettings
      ).not.toHaveBeenCalled();
    }
  );

  it('lists the caller devices', async () => {
    jest.mocked(getDevicesForProfile).mockResolvedValue([]);

    await expect(get('/push-notifications/devices')).resolves.toEqual({
      status: 200,
      body: []
    });
    expect(getDevicesForProfile).toHaveBeenCalledWith('member');
  });

  it('reads the settings of one device', async () => {
    const settings: PushNotificationSettingsData = {
      identity_subscribed: true,
      identity_mentioned: true,
      identity_rep: false,
      identity_nic: false,
      drop_quoted: true,
      drop_replied: true,
      drop_voted: false,
      drop_reacted: false,
      drop_boosted: true,
      wave_created: false,
      subscription_coverage: true
    };
    jest
      .mocked(pushNotificationSettingsDb.getPushNotificationSettings)
      .mockResolvedValue(settings);

    await expect(get('/push-notifications/settings/d1')).resolves.toEqual({
      status: 200,
      body: settings
    });
    expect(
      pushNotificationSettingsDb.getPushNotificationSettings
    ).toHaveBeenCalledWith('member', 'd1');
  });
});
