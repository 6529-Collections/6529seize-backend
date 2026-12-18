import express, { NextFunction, Request, Response } from 'express';
import { AuthenticationContext } from '@/auth-context';
import { askTestApp, HttpTestAnswer } from '@/tests/http-test-server';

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
jest.mock('./push-installation.db', () => ({
  registerInstallationDevice: jest.fn()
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
jest.mock('./push-notifications.service', () => ({
  ...jest.requireActual('./push-notifications.service'),
  requestInstallationBadgeRefresh: jest.fn()
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { pushNotificationSettingsDb } from './push-notification-settings.db';
import { registerInstallationDevice } from './push-installation.db';
import { deleteDevice } from './push-notifications.db';
import { requestInstallationBadgeRefresh } from './push-notifications.service';

function generatedApp() {
  const app = express();
  app.use(express.json());
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

/** The hand-wired route's answer, sent the way it sent it. */
function handWiredRegisterAnswer() {
  const app = express();
  app.post('/push-notifications/register', (_req, res) => {
    res.status(201).send({
      success: true
    });
  });
  return app;
}

/** Every header line but Date, which is the time of sending. */
const linesOf = (answer: HttpTestAnswer) =>
  answer.headerLines.filter(([name]) => name !== 'date');

const REGISTER = {
  method: 'POST',
  path: '/push-notifications/register',
  body: { device_id: 'device-1', token: 'push-token', platform: 'ios' }
};

describe('push notification writes on the generated router', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthenticationContext.mockResolvedValue(
      AuthenticationContext.fromProfileId('member')
    );
  });

  it('answers a registration byte for byte as the hand-wired route did', async () => {
    const [generated] = await askTestApp(generatedApp(), [REGISTER]);
    const [handWired] = await askTestApp(handWiredRegisterAnswer(), [REGISTER]);
    expect(generated.status).toBe(201);
    expect(generated.text).toBe('{"success":true}');
    expect(generated.header('content-type')).toEqual([
      'application/json; charset=utf-8'
    ]);
    expect(generated.header('content-length')).toEqual(['16']);
    expect(generated.status).toBe(handWired.status);
    expect(generated.text).toBe(handWired.text);
    // ETag and Content-Length included: they follow from the same bytes.
    expect(linesOf(generated)).toEqual(linesOf(handWired));
    expect(registerInstallationDevice).toHaveBeenCalledWith(
      {
        device_id: 'device-1',
        token: 'push-token',
        platform: 'ios',
        include_competitions: false,
        profile_id: 'member'
      },
      {
        installation_secret: undefined,
        installation_revision: undefined,
        previous_device_id: undefined
      },
      {}
    );
    expect(requestInstallationBadgeRefresh).not.toHaveBeenCalled();
  });

  it('asks for a badge refresh when the app replaces an earlier device', async () => {
    const [answer] = await askTestApp(generatedApp(), [
      {
        ...REGISTER,
        body: {
          ...REGISTER.body,
          previous_device_id: 'device-0',
          installation_secret: 'a'.repeat(64),
          installation_revision: 1
        }
      }
    ]);
    expect(answer.status).toBe(201);
    expect(requestInstallationBadgeRefresh).toHaveBeenCalledWith('device-1');
  });

  it('refuses another profile id with 401, and a missing token with 400', async () => {
    const answers = await askTestApp(generatedApp(), [
      { ...REGISTER, body: { ...REGISTER.body, profile_id: 'someone-else' } },
      { ...REGISTER, body: { device_id: 'device-1' } }
    ]);
    expect(answers.map((a) => [a.status, JSON.parse(a.text).error])).toEqual([
      [401, 'Profile ID does not match authenticated acting profile'],
      [400, '"token" is required']
    ]);
    expect(registerInstallationDevice).not.toHaveBeenCalled();
  });

  it('refuses an identity with no profile with 403', async () => {
    mockAuthenticationContext.mockResolvedValue(
      AuthenticationContext.notAuthenticated()
    );
    const [answer] = await askTestApp(generatedApp(), [REGISTER]);
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.text).error).toBe(
      'You need to create a profile to register for push notifications'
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
