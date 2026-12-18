import express, { NextFunction, Request, Response } from 'express';
import { AuthenticationContext } from '@/auth-context';
import { askTestApp } from '@/tests/http-test-server';

const mockAuthenticationContext = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getAuthenticationContext: (...args: unknown[]) =>
    mockAuthenticationContext(...args),
  needsAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next()
}));
jest.mock('./push-notifications.db', () => ({
  ...jest.requireActual('./push-notifications.db'),
  deleteDevice: jest.fn()
}));
jest.mock('./push-notification-settings.db', () => ({
  pushNotificationSettingsDb: {
    getPushNotificationSettings: jest.fn(),
    upsertPushNotificationSettings: jest.fn()
  }
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { pushNotificationSettingsDb } from './push-notification-settings.db';
import { deleteDevice } from './push-notifications.db';

function generatedApp() {
  const app = express();
  app.use(express.json());
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

describe('push notification writes on the generated router', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthenticationContext.mockResolvedValue(
      AuthenticationContext.fromProfileId('member')
    );
  });

  it('deletes a device with an empty 204', async () => {
    const [answer] = await askTestApp(generatedApp(), [
      { method: 'DELETE', path: '/push-notifications/devices/device-1' }
    ]);
    expect(answer.status).toBe(204);
    expect(answer.text).toBe('');
    expect(answer.header('content-type')).toEqual([]);
    expect(deleteDevice).toHaveBeenCalledWith('member', 'device-1');
  });

  it('updates settings and answers with what was stored', async () => {
    const stored = { device_id: 'device-1', drop_quoted: true };
    jest
      .mocked(pushNotificationSettingsDb.upsertPushNotificationSettings)
      .mockResolvedValue(stored as any);
    const answers = await askTestApp(generatedApp(), [
      {
        method: 'PUT',
        path: '/push-notifications/settings/device-1',
        body: { drop_quoted: true }
      },
      {
        method: 'PUT',
        path: '/push-notifications/settings/device-1',
        body: { drop_quoted: 'yes please' }
      }
    ]);
    expect(answers.map((a) => [a.status, JSON.parse(a.text)])).toEqual([
      [200, stored],
      [400, { error: '"drop_quoted" must be a boolean' }]
    ]);
    expect(
      pushNotificationSettingsDb.upsertPushNotificationSettings
    ).toHaveBeenCalledTimes(1);
    expect(
      pushNotificationSettingsDb.upsertPushNotificationSettings
    ).toHaveBeenCalledWith('member', 'device-1', { drop_quoted: true });
  });
});
