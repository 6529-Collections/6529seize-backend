import { Server } from 'node:http';
import { NextFunction, Request, Response } from 'express';

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

import { getAuthenticationContext } from '@/api/auth/auth';
import { membershipEligibilityUnavailable } from '@/api/community-members/eligibility-unavailable';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { notificationsApiService } from '@/api/notifications/notifications.api.service';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import express from 'express';

const member = AuthenticationContext.fromProfileId('member');
const noProfile = AuthenticationContext.notAuthenticated();

function proxyContext() {
  return new AuthenticationContext({
    authenticatedWallet: '0xproxy',
    authenticatedProfileId: 'proxy-profile',
    roleProfileId: 'grantor-profile',
    activeProxyActions: [
      {
        id: 'action-1',
        type: ProfileProxyActionType.READ_WAVE,
        credit_amount: null,
        credit_spent: null
      }
    ]
  });
}

function createTestApp() {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  return app;
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const app = createTestApp();
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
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

const page = { notifications: [], unread_count: 3 };

describe('notification reads on the generated router', () => {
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
    jest.mocked(getAuthenticationContext).mockResolvedValue(member);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('GET /notifications', () => {
    // The shapes real callers send (production, 15 December).
    it.each([
      ['', { limit: 10 }],
      ['?limit=5', { limit: 5 }],
      ['?limit=1', { limit: 1 }],
      ['?limit=50', { limit: 50 }],
      ['?id_less_than=120&limit=5', { limit: 5, id_less_than: 120 }],
      [
        '?cause=DROP_QUOTED,%20IDENTITY_MENTIONED&cause_exclude=IDENTITY_REP&unread_only=true',
        {
          cause: 'DROP_QUOTED, IDENTITY_MENTIONED',
          cause_exclude: 'IDENTITY_REP',
          unread_only: true
        }
      ]
    ])('reads %s', async (query, expected) => {
      const read = jest
        .spyOn(notificationsApiService, 'getNotifications')
        .mockResolvedValue(page);

      await expect(get(`/notifications${query}`)).resolves.toEqual({
        status: 200,
        body: page
      });
      expect(read).toHaveBeenCalledWith(
        {
          id_less_than: null,
          limit: 10,
          cause: null,
          cause_exclude: null,
          unread_only: false,
          ...expected
        },
        member
      );
    });

    it.each([
      [
        noProfile,
        'You need to create a profile before you can access notifications'
      ],
      [proxyContext(), 'Proxies cannot access notifications']
    ])('refuses with 403 before reading the query', async (context, error) => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(context);
      const read = jest.spyOn(notificationsApiService, 'getNotifications');

      await expect(get('/notifications?limit=0')).resolves.toEqual({
        status: 403,
        body: { error }
      });
      expect(read).not.toHaveBeenCalled();
    });

    it.each([
      'limit=0',
      'limit=101',
      'limit=abc',
      'limit=1.5',
      'id_less_than=abc',
      'cause=NOT_A_CAUSE',
      'cause_exclude=DROP_QUOTED,NOPE',
      'unread_only=maybe',
      'page=2'
    ])('refuses %s with 400', async (query) => {
      const read = jest.spyOn(notificationsApiService, 'getNotifications');

      await expect(get(`/notifications?${query}`)).resolves.toMatchObject({
        status: 400
      });
      expect(read).not.toHaveBeenCalled();
    });

    it('passes the eligibility 503', async () => {
      jest
        .spyOn(notificationsApiService, 'getNotifications')
        .mockRejectedValue(membershipEligibilityUnavailable('test'));

      await expect(get('/notifications')).resolves.toMatchObject({
        status: 503
      });
    });
  });

  describe('GET /notifications/wave-subscription/{wave_id}', () => {
    it("returns the caller's preferences for the wave", async () => {
      const preferences = {
        subscribed: true,
        enabled_group_notifications: []
      };
      const read = jest
        .spyOn(notificationsApiService, 'getWaveSubscription')
        .mockResolvedValue(preferences);

      await expect(
        get('/notifications/wave-subscription/wave-1')
      ).resolves.toEqual({ status: 200, body: preferences });
      expect(read).toHaveBeenCalledWith('member', 'wave-1');
    });

    it.each([
      [
        noProfile,
        'You need to create a profile before you can access notifications'
      ],
      [proxyContext(), 'Proxies cannot manage wave notification subscriptions']
    ])('refuses with 403', async (context, error) => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(context);
      const read = jest.spyOn(notificationsApiService, 'getWaveSubscription');

      await expect(
        get('/notifications/wave-subscription/wave-1')
      ).resolves.toEqual({ status: 403, body: { error } });
      expect(read).not.toHaveBeenCalled();
    });
  });
});
