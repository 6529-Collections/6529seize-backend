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

jest.mock('@/api/api-helpers', () => ({
  ...jest.requireActual('@/api/api-helpers'),
  giveReadReplicaTimeToCatchUp: jest.fn().mockResolvedValue(undefined)
}));

import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { getAuthenticationContext } from '@/api/auth/auth';
import { membershipEligibilityUnavailable } from '@/api/community-members/eligibility-unavailable';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { notificationsApiService } from '@/api/notifications/notifications.api.service';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  NotFoundException
} from '@/exceptions';
import express from 'express';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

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
  app.use(express.json());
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
  return send('GET', path);
}

async function send(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: unknown }> {
  const app = createTestApp();
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const page = { notifications: [], unread_count: 3 };

describe('notification routes on the generated router', () => {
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

  // Every notification write refuses a caller without a profile or a proxy.
  describe.each([
    ['POST', '/notifications/read', 'Proxies cannot access notifications'],
    ['POST', '/notifications/1/read', 'Proxies cannot access notifications'],
    [
      'POST',
      '/notifications/wave/wave-1/read',
      'Proxies cannot access notifications'
    ],
    [
      'POST',
      '/notifications/wave-subscription/wave-1',
      'Proxies cannot manage wave notification subscriptions'
    ],
    [
      'DELETE',
      '/notifications/wave-subscription/wave-1',
      'Proxies cannot manage wave notification subscriptions'
    ]
  ])('%s %s', (method, path, proxyError) => {
    it.each([
      [
        noProfile,
        'You need to create a profile before you can access notifications'
      ],
      [proxyContext(), proxyError]
    ])('refuses with 403 before writing', async (context, error) => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(context);
      const writes = [
        jest.spyOn(notificationsApiService, 'markAllNotificationsAsRead'),
        jest.spyOn(notificationsApiService, 'markNotificationAsRead'),
        jest.spyOn(notificationsApiService, 'markWaveNotificationsAsRead'),
        jest.spyOn(notificationsApiService, 'updateWaveSubscription'),
        jest.spyOn(notificationsApiService, 'clearWaveSubscription')
      ];

      await expect(send(method, path, {})).resolves.toEqual({
        status: 403,
        body: { error }
      });
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    });
  });

  describe('POST /notifications/read', () => {
    it("marks all the caller's notifications read and sends {}", async () => {
      const write = jest
        .spyOn(notificationsApiService, 'markAllNotificationsAsRead')
        .mockResolvedValue(undefined);

      await expect(send('POST', '/notifications/read')).resolves.toEqual({
        status: 200,
        body: {}
      });
      expect(write).toHaveBeenCalledWith('member', { timer: undefined });
    });
  });

  describe('POST /notifications/{id}/read', () => {
    it('marks the one notification read and sends {}', async () => {
      const write = jest
        .spyOn(notificationsApiService, 'markNotificationAsRead')
        .mockResolvedValue(undefined);

      await expect(send('POST', '/notifications/42/read')).resolves.toEqual({
        status: 200,
        body: {}
      });
      expect(write).toHaveBeenCalledWith({ id: 42, identity_id: 'member' });
    });

    it.each(['all', 'abc', '1.5'])('refuses the id %s with 400', async (id) => {
      const write = jest.spyOn(
        notificationsApiService,
        'markNotificationAsRead'
      );

      await expect(send('POST', `/notifications/${id}/read`)).resolves.toEqual({
        status: 400,
        body: { error: `Invalid notification id: ${id}.` }
      });
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('POST /notifications/wave/{wave_id}/read', () => {
    it.each([
      [undefined, undefined, false],
      [{}, undefined, false],
      [{ read_through_serial_no: 7 }, 7, false],
      [{ read_through_serial_no: 0, request_dm_unread_state: true }, 0, true]
    ])('marks the wave read for body %j', async (body, serialNo, dmState) => {
      const write = jest
        .spyOn(notificationsApiService, 'markWaveNotificationsAsRead')
        .mockResolvedValue(null);

      await expect(
        send('POST', '/notifications/wave/wave-1/read', body)
      ).resolves.toEqual({ status: 200, body: { dm_unread_state: null } });
      expect(write).toHaveBeenCalledWith(
        'wave-1',
        'member',
        { timer: undefined },
        serialNo,
        dmState
      );
    });

    it.each([
      { read_through_serial_no: -1 },
      { read_through_serial_no: 1.5 },
      { read_through_serial_no: 'x' },
      { request_dm_unread_state: 'maybe' },
      { other: true }
    ])('refuses %j with 400 before writing', async (body) => {
      const write = jest.spyOn(
        notificationsApiService,
        'markWaveNotificationsAsRead'
      );

      await expect(
        send('POST', '/notifications/wave/wave-1/read', body)
      ).resolves.toMatchObject({ status: 400 });
      expect(write).not.toHaveBeenCalled();
    });

    it.each([
      [404, new NotFoundException('Wave wave-1 not found')],
      [503, membershipEligibilityUnavailable('test')]
    ])('passes the %s the service sends', async (status, error) => {
      jest
        .spyOn(notificationsApiService, 'markWaveNotificationsAsRead')
        .mockRejectedValue(error);

      await expect(
        send('POST', '/notifications/wave/wave-1/read', {})
      ).resolves.toMatchObject({ status });
    });
  });

  describe('POST and DELETE /notifications/wave-subscription/{wave_id}', () => {
    const preferences = {
      subscribed: false,
      enabled_group_notifications: []
    };
    beforeEach(() => jest.mocked(giveReadReplicaTimeToCatchUp).mockClear());

    it.each([
      [undefined, {}],
      [{}, {}],
      [
        { subscribed: true, enabled_group_notifications: ['ALL'] },
        { subscribed: true, enabled_group_notifications: ['ALL'] }
      ]
    ])(
      'updates the preferences for body %j and waits for the replica',
      async (body, passed) => {
        const write = jest
          .spyOn(notificationsApiService, 'updateWaveSubscription')
          .mockResolvedValue(preferences);

        await expect(
          send('POST', '/notifications/wave-subscription/wave-1', body)
        ).resolves.toEqual({ status: 200, body: preferences });
        expect(write).toHaveBeenCalledWith('member', 'wave-1', passed);
        expect(giveReadReplicaTimeToCatchUp).toHaveBeenCalled();
      }
    );

    it.each([
      { subscribed: 'maybe' },
      { enabled_group_notifications: ['NOT_A_GROUP'] },
      { other: true }
    ])('refuses %j with 400 before writing', async (body) => {
      const write = jest.spyOn(
        notificationsApiService,
        'updateWaveSubscription'
      );

      await expect(
        send('POST', '/notifications/wave-subscription/wave-1', body)
      ).resolves.toMatchObject({ status: 400 });
      expect(write).not.toHaveBeenCalled();
    });

    // Before batch C, POST /notifications/:id/read answered this path.
    it.each([
      [
        noProfile,
        403,
        'You need to create a profile before you can access notifications'
      ],
      [proxyContext(), 403, 'Proxies cannot access notifications'],
      [member, 400, 'Invalid notification id: wave-subscription.']
    ])(
      'answers POST /notifications/wave-subscription/read as the old notification read route (%#)',
      async (context, status, error) => {
        jest.mocked(getAuthenticationContext).mockResolvedValue(context);
        const writes = [
          jest.spyOn(notificationsApiService, 'markNotificationAsRead'),
          jest.spyOn(notificationsApiService, 'updateWaveSubscription')
        ];

        await expect(
          send('POST', '/notifications/wave-subscription/read', {})
        ).resolves.toEqual({ status, body: { error } });
        for (const write of writes) expect(write).not.toHaveBeenCalled();
        expect(giveReadReplicaTimeToCatchUp).not.toHaveBeenCalled();
      }
    );

    it('clears the preferences on DELETE and waits for the replica', async () => {
      const write = jest
        .spyOn(notificationsApiService, 'clearWaveSubscription')
        .mockResolvedValue(preferences);

      await expect(
        send('DELETE', '/notifications/wave-subscription/wave-1')
      ).resolves.toEqual({ status: 200, body: preferences });
      expect(write).toHaveBeenCalledWith('member', 'wave-1');
      expect(giveReadReplicaTimeToCatchUp).toHaveBeenCalled();
    });
  });
});
