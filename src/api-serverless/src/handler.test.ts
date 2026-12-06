import type { APIGatewayEvent, Context } from 'aws-lambda';
import { WsMessageType } from './ws/ws-message';
import {
  appWebSockets,
  authenticateNotificationIdentityTokens,
  authenticateWebSocketJwtOrGetByConnectionId,
  authenticateWebSocketToken
} from './ws/ws';
import { wsListenersNotifier } from './ws/ws-listeners-notifier';
import { NotFoundException, UnauthorisedException } from '../../exceptions';
import type { PoolConnection } from 'mysql2';
import {
  markProxySessionPinned,
  releaseOrRetireProxySession
} from '@/db/proxy-session-pinning';

const mockHttpHandler = jest.fn();

jest.mock('serverless-http', () => jest.fn(() => mockHttpHandler));

jest.mock('../../sentry.context', () => ({
  wrapLambdaHandler: jest.fn((fn) => fn)
}));

jest.mock('../../logging', () => ({
  Logger: {
    get: jest.fn(() => ({
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    }))
  }
}));

jest.mock('./app', () => ({
  app: {},
  ensureInitialized: jest.fn(async () => undefined)
}));

jest.mock('./ws/ws', () => ({
  ANON_USER_ID: jest.requireActual('./ws/ws').ANON_USER_ID,
  SocketNotAvailableException:
    jest.requireActual('./ws/ws').SocketNotAvailableException,
  appWebSockets: {
    closeUnavailableConnection: jest.fn(),
    authenticateConnection: jest.fn(),
    syncNotificationIdentities: jest.fn(),
    send: jest.fn(),
    register: jest.fn(),
    deregister: jest.fn(),
    updateActiveWaveForConnection: jest.fn(),
    updateOpenWaveForConnection: jest.fn()
  },
  authenticateWebSocketJwtOrGetByConnectionId: jest.fn(),
  authenticateNotificationIdentityTokens: jest.fn(),
  authenticateWebSocketToken: jest.fn(),
  connectionPurposeFromQuery:
    jest.requireActual('./ws/ws').connectionPurposeFromQuery
}));

jest.mock('./ws/ws-listeners-notifier', () => ({
  wsListenersNotifier: {
    notifyAboutUserIsTyping: jest.fn()
  }
}));

jest.mock('./ws/ws-frame-budget', () => ({
  wsFrameBudget: { take: jest.fn(async () => 'allowed') }
}));

jest.mock('./ws/ws-origin-verification', () => ({
  wsOriginVerifier: { check: jest.fn(async () => 'allow') }
}));

jest.mock('./ws/ws-typing-coalescer', () => ({
  wsTypingCoalescer: {
    claim: jest.fn(async () => true),
    release: jest.fn(async () => undefined)
  }
}));

const { handler } = require('./handler') as typeof import('./handler');
const { wsFrameBudget } =
  require('./ws/ws-frame-budget') as typeof import('./ws/ws-frame-budget');
const { wsTypingCoalescer } =
  require('./ws/ws-typing-coalescer') as typeof import('./ws/ws-typing-coalescer');
const { Logger } = require('../../logging') as typeof import('../../logging');
const { wsOriginVerifier } =
  require('./ws/ws-origin-verification') as typeof import('./ws/ws-origin-verification');
const wsOriginCheckMock = wsOriginVerifier.check as jest.MockedFunction<
  typeof wsOriginVerifier.check
>;
const appWebSocketsMock = appWebSockets as jest.Mocked<typeof appWebSockets>;
const authenticateWebSocketJwtOrGetByConnectionIdMock =
  authenticateWebSocketJwtOrGetByConnectionId as jest.MockedFunction<
    typeof authenticateWebSocketJwtOrGetByConnectionId
  >;
const authenticateWebSocketTokenMock =
  authenticateWebSocketToken as jest.MockedFunction<
    typeof authenticateWebSocketToken
  >;
const authenticateNotificationIdentityTokensMock =
  authenticateNotificationIdentityTokens as jest.MockedFunction<
    typeof authenticateNotificationIdentityTokens
  >;
type HttpHandlerResult = {
  readonly headers?: Record<string, unknown>;
  readonly multiValueHeaders?: Record<string, string[]>;
  readonly cookies?: string[];
};

describe('handler websocket auth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHttpHandler.mockReset();
    authenticateWebSocketJwtOrGetByConnectionIdMock.mockResolvedValue({
      identityId: 'stale-identity',
      jwtExpiry: 100
    });
  });

  it.each([undefined, 'unknown', 'resync_v1'])(
    'enables recovery reconnects only for an explicit supported capability (%s)',
    async (capability) => {
      const response = await handler(
        {
          httpMethod: 'GET',
          requestContext: {
            routeKey: '$connect',
            connectionId: 'connection-1'
          },
          queryStringParameters: { recovery_capability: capability }
        } as unknown as APIGatewayEvent,
        {} as Context,
        jest.fn()
      );
      expect(response).toMatchObject({ statusCode: 200 });
      expect(appWebSocketsMock.register).toHaveBeenCalledWith({
        identityId: 'stale-identity',
        connectionId: 'connection-1',
        jwtExpiry: 100,
        durableUpdates: false,
        purpose: null,
        ...(capability === 'resync_v1' ? { recoveryCapable: true } : {})
      });
    }
  );

  it.each([
    [undefined, false],
    ['', false],
    ['unknown', false],
    ['durable_updates_v1', true],
    ['DURABLE_UPDATES_V1', false]
  ])(
    'records only the exact public connection capability %s',
    async (capability, durableUpdates) => {
      const response = await handler(
        {
          httpMethod: 'GET',
          requestContext: { routeKey: '$connect', connectionId: 'c' },
          queryStringParameters:
            capability === undefined
              ? null
              : { delivery_capability: capability }
        } as unknown as APIGatewayEvent,
        {} as Context,
        jest.fn()
      );
      expect(response).toMatchObject({ statusCode: 200 });
      expect(appWebSocketsMock.register).toHaveBeenCalledWith({
        connectionId: 'c',
        identityId: 'stale-identity',
        jwtExpiry: 100,
        durableUpdates,
        purpose: null
      });
    }
  );

  it.each([
    ['a uuid', '7d3a1b52-1c86-4f0e-9a51-3f6a1d0c2b9e', 200, true],
    ['null (no wave open)', null, 200, true],
    ['an invalid id', 'not-a-uuid', 400, false]
  ])(
    'records the app socket open wave from SET_OPEN_WAVE with %s',
    async (_label, waveId, statusCode, recorded) => {
      appWebSocketsMock.updateOpenWaveForConnection.mockClear();
      const response = await handler(
        {
          httpMethod: 'POST',
          requestContext: {
            routeKey: '$default',
            connectionId: 'connection-1',
            requestId: 'request-1'
          },
          body: JSON.stringify({ type: 'SET_OPEN_WAVE', wave_id: waveId })
        } as unknown as APIGatewayEvent,
        { awsRequestId: 'lambda-request-1' } as Context,
        jest.fn()
      );
      expect(response).toMatchObject({ statusCode });
      if (recorded) {
        expect(
          appWebSocketsMock.updateOpenWaveForConnection
        ).toHaveBeenCalledWith(
          { connectionId: 'connection-1', openWaveId: waveId },
          {}
        );
      } else {
        expect(
          appWebSocketsMock.updateOpenWaveForConnection
        ).not.toHaveBeenCalled();
      }
      // It never changes what the socket is subscribed to.
      expect(
        appWebSocketsMock.updateActiveWaveForConnection
      ).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['abc1234', { clientVersion: 'abc1234' }],
    ['ABCDEF0123', { clientVersion: 'abcdef0123' }],
    ['not-a-sha', {}],
    [undefined, {}]
  ])(
    'registers the declared client_version %p only when it is a hex SHA',
    async (clientVersion, expected) => {
      await handler(
        {
          httpMethod: 'GET',
          requestContext: {
            routeKey: '$connect',
            connectionId: 'connection-1'
          },
          queryStringParameters:
            clientVersion === undefined ? {} : { client_version: clientVersion }
        } as unknown as APIGatewayEvent,
        {} as Context,
        jest.fn()
      );
      const registered = appWebSocketsMock.register.mock.calls.at(-1)![0];
      expect(registered.clientVersion).toEqual(
        (expected as { clientVersion?: string }).clientVersion
      );
      if (!('clientVersion' in expected)) {
        expect(registered).not.toHaveProperty('clientVersion');
      }
    }
  );

  it.each([
    ['typing', 'TYPING'],
    ['app', null],
    [undefined, null]
  ])(
    'registers the declared socket purpose %p as %p',
    async (purpose, expected) => {
      const response = await handler(
        {
          httpMethod: 'GET',
          requestContext: {
            routeKey: '$connect',
            connectionId: 'connection-1'
          },
          queryStringParameters: {
            recovery_capability: 'resync_v1',
            delivery_capability: 'durable_updates_v1',
            ...(purpose === undefined ? {} : { purpose })
          }
        } as unknown as APIGatewayEvent,
        {} as Context,
        jest.fn()
      );
      expect(response).toMatchObject({ statusCode: 200 });
      expect(appWebSocketsMock.register).toHaveBeenLastCalledWith(
        expect.objectContaining({
          purpose: expected,
          durableUpdates: true,
          recoveryCapable: true
        })
      );
    }
  );

  it.each([
    WsMessageType.AUTHENTICATE,
    WsMessageType.SYNC_NOTIFICATION_IDENTITIES
  ])(
    'waits for committed subscription persistence before acknowledging %s',
    async (type) => {
      let releasePersistence!: () => void;
      let persistenceStarted!: () => void;
      const pending = new Promise<void>((resolve) => {
        releasePersistence = resolve;
      });
      const started = new Promise<void>((resolve) => {
        persistenceStarted = resolve;
      });
      authenticateWebSocketTokenMock.mockResolvedValue({
        identityId: 'fresh-identity',
        jwtExpiry: 200
      });
      authenticateNotificationIdentityTokensMock.mockResolvedValue([
        { identityId: 'fresh-identity', jwtExpiry: 200 }
      ]);
      if (type === WsMessageType.AUTHENTICATE) {
        appWebSocketsMock.authenticateConnection.mockImplementationOnce(
          async () => {
            persistenceStarted();
            await pending;
          }
        );
      } else {
        appWebSocketsMock.syncNotificationIdentities.mockImplementationOnce(
          async () => {
            persistenceStarted();
            await pending;
            return ['fresh-identity'];
          }
        );
      }
      const response = handler(
        {
          httpMethod: 'POST',
          requestContext: {
            routeKey: '$default',
            connectionId: 'connection-1',
            requestId: 'request-1'
          },
          body: JSON.stringify({
            type,
            access_token: 'synthetic',
            access_tokens: ['synthetic']
          })
        } as unknown as APIGatewayEvent,
        { awsRequestId: 'lambda-request-1' } as Context,
        jest.fn()
      );
      await started;
      expect(appWebSocketsMock.send).not.toHaveBeenCalled();
      releasePersistence();
      await expect(response).resolves.toMatchObject({ statusCode: 200 });
      expect(appWebSocketsMock.send).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    WsMessageType.AUTHENTICATE,
    WsMessageType.SYNC_NOTIFICATION_IDENTITIES
  ])(
    'does not send a success frame when persistence for %s exhausts deadlock recovery',
    async (type) => {
      const failure = Object.assign(new Error('synthetic exhausted deadlock'), {
        code: 'ER_LOCK_DEADLOCK'
      });
      authenticateWebSocketTokenMock.mockResolvedValue({
        identityId: 'fresh-identity',
        jwtExpiry: 200
      });
      authenticateNotificationIdentityTokensMock.mockResolvedValue([
        { identityId: 'fresh-identity', jwtExpiry: 200 }
      ]);
      if (type === WsMessageType.AUTHENTICATE) {
        appWebSocketsMock.authenticateConnection.mockRejectedValueOnce(failure);
      } else {
        appWebSocketsMock.syncNotificationIdentities.mockRejectedValueOnce(
          failure
        );
      }
      await expect(
        handler(
          {
            httpMethod: 'POST',
            requestContext: {
              routeKey: '$default',
              connectionId: 'connection-1',
              requestId: 'request-1'
            },
            body: JSON.stringify({
              type,
              access_token: 'synthetic',
              access_tokens: ['synthetic']
            })
          } as unknown as APIGatewayEvent,
          { awsRequestId: 'lambda-request-1' } as Context,
          jest.fn()
        )
      ).resolves.toMatchObject({ statusCode: 500 });
      expect(appWebSocketsMock.send).not.toHaveBeenCalled();
    }
  );

  it('sends AUTHENTICATED without the stale connection check after reauth', async () => {
    authenticateWebSocketTokenMock.mockResolvedValue({
      identityId: 'fresh-identity',
      jwtExpiry: 200
    });

    const event = {
      httpMethod: 'POST',
      requestContext: {
        routeKey: '$default',
        connectionId: 'connection-1',
        requestId: 'request-1'
      },
      body: JSON.stringify({
        type: WsMessageType.AUTHENTICATE,
        access_token: 'fresh-access-token'
      })
    } as unknown as APIGatewayEvent;
    const context = {
      awsRequestId: 'lambda-request-1'
    } as Context;

    await expect(handler(event, context, jest.fn())).resolves.toEqual({
      statusCode: 200,
      body: JSON.stringify({ message: 'OK' })
    });

    expect(appWebSocketsMock.authenticateConnection).toHaveBeenCalledWith(
      {
        connectionId: 'connection-1',
        identityId: 'fresh-identity',
        jwtExpiry: 200
      },
      {}
    );
    expect(appWebSocketsMock.send).toHaveBeenCalledWith({
      connectionId: 'connection-1',
      message: JSON.stringify({
        type: WsMessageType.AUTHENTICATED,
        identity_id: 'fresh-identity',
        expires_at: '1970-01-01T00:03:20.000Z'
      }),
      skipStaleConnectionCheck: true
    });
  });

  it('acknowledges only notification identities authenticated from supplied tokens', async () => {
    authenticateNotificationIdentityTokensMock.mockResolvedValue([
      { identityId: 'profile-1', jwtExpiry: 200 },
      { identityId: 'profile-2', jwtExpiry: 300 }
    ]);
    appWebSocketsMock.syncNotificationIdentities.mockResolvedValue([
      'profile-1',
      'profile-2'
    ]);

    const event = {
      httpMethod: 'POST',
      requestContext: {
        routeKey: '$default',
        connectionId: 'connection-1',
        requestId: 'request-1'
      },
      body: JSON.stringify({
        type: WsMessageType.SYNC_NOTIFICATION_IDENTITIES,
        access_tokens: ['token-1', 'token-2']
      })
    } as unknown as APIGatewayEvent;

    await expect(
      handler(event, { awsRequestId: 'lambda-request-1' } as Context, jest.fn())
    ).resolves.toEqual({
      statusCode: 200,
      body: JSON.stringify({ message: 'OK' })
    });

    expect(authenticateNotificationIdentityTokensMock).toHaveBeenCalledWith([
      'token-1',
      'token-2'
    ]);
    expect(appWebSocketsMock.syncNotificationIdentities).toHaveBeenCalledWith(
      'connection-1',
      [
        { identityId: 'profile-1', jwtExpiry: 200 },
        { identityId: 'profile-2', jwtExpiry: 300 }
      ],
      {}
    );
    expect(appWebSocketsMock.send).toHaveBeenCalledWith({
      connectionId: 'connection-1',
      message: JSON.stringify({
        type: WsMessageType.NOTIFICATION_IDENTITIES_SYNCED,
        data: { profile_ids: ['profile-1', 'profile-2'] }
      }),
      skipStaleConnectionCheck: true
    });
  });
});

describe('handler websocket typing', () => {
  const typing = jest.mocked(wsListenersNotifier.notifyAboutUserIsTyping);
  const waveId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const event = (wave = waveId) =>
    ({
      requestContext: { routeKey: '$default', connectionId: 'connection' },
      body: JSON.stringify({
        type: WsMessageType.USER_IS_TYPING,
        wave_id: wave,
        identity_id: 'untrusted-body-profile'
      }) as string
    }) as unknown as APIGatewayEvent;

  beforeEach(() => {
    jest.clearAllMocks();
    typing.mockReset().mockResolvedValue(true);
    authenticateWebSocketJwtOrGetByConnectionIdMock.mockResolvedValue({
      identityId: 'authenticated-profile',
      jwtExpiry: 4102444800
    });
  });

  it('acknowledges typing and passes only the authenticated sender', async () => {
    await expect(handler(event(), {} as Context, jest.fn())).resolves.toEqual({
      statusCode: 200,
      body: JSON.stringify({ message: 'OK' })
    });
    expect(typing).toHaveBeenCalledWith({
      identityId: 'authenticated-profile',
      waveId
    });
  });

  it('keeps invalid wave IDs as client errors without notifying', async () => {
    const response = await handler(event('invalid'), {} as Context, jest.fn());
    expect(response).toMatchObject({ statusCode: 400 });
    expect(typing).not.toHaveBeenCalled();
  });

  it.each([
    [new UnauthorisedException('private identity'), 401],
    [new NotFoundException('private wave'), 404]
  ])(
    'preserves expected typing denial status without private details',
    async (error, status) => {
      typing.mockRejectedValue(error);
      await expect(handler(event(), {} as Context, jest.fn())).resolves.toEqual(
        {
          statusCode: status,
          body: JSON.stringify({ message: 'Typing update is not permitted' })
        }
      );
    }
  );

  it('keeps an unexpected typing failure as a server error', async () => {
    typing.mockRejectedValue(new Error('private database statement'));
    await expect(handler(event(), {} as Context, jest.fn())).resolves.toEqual({
      statusCode: 500,
      body: JSON.stringify({ message: 'Failed to process message' })
    });
  });

  it('acknowledges a typing frame covered by a recent notification without a fan-out', async () => {
    jest.mocked(wsTypingCoalescer.claim).mockResolvedValueOnce(false);

    await expect(handler(event(), {} as Context, jest.fn())).resolves.toEqual({
      statusCode: 200,
      body: JSON.stringify({ message: 'OK' })
    });
    expect(wsTypingCoalescer.claim).toHaveBeenCalledWith(
      'authenticated-profile',
      waveId
    );
    expect(typing).not.toHaveBeenCalled();
  });

  it('frees the coalescing window when the notification fails', async () => {
    typing.mockRejectedValue(new NotFoundException('private wave'));

    await handler(event(), {} as Context, jest.fn());

    expect(wsTypingCoalescer.release).toHaveBeenCalledWith(
      'authenticated-profile',
      waveId
    );
  });

  it('frees the coalescing window when nothing was delivered', async () => {
    typing.mockResolvedValue(false);

    await expect(handler(event(), {} as Context, jest.fn())).resolves.toEqual({
      statusCode: 200,
      body: JSON.stringify({ message: 'OK' })
    });

    expect(wsTypingCoalescer.claim).toHaveBeenCalledTimes(1);
    expect(wsTypingCoalescer.release).toHaveBeenCalledWith(
      'authenticated-profile',
      waveId
    );
  });

  it('keeps the coalescing window claimed after a delivered notification', async () => {
    typing.mockResolvedValue(true);

    await handler(event(), {} as Context, jest.fn());

    expect(wsTypingCoalescer.claim).toHaveBeenCalledTimes(1);
    expect(wsTypingCoalescer.release).not.toHaveBeenCalled();
  });

  it('never coalesces anonymous typing frames', async () => {
    authenticateWebSocketJwtOrGetByConnectionIdMock.mockResolvedValue({
      identityId: jest.requireActual('./ws/ws').ANON_USER_ID,
      jwtExpiry: 0
    });
    typing.mockRejectedValue(new UnauthorisedException('anonymous'));

    const response = await handler(event(), {} as Context, jest.fn());

    expect(response).toMatchObject({ statusCode: 401 });
    expect(wsTypingCoalescer.claim).not.toHaveBeenCalled();
  });
});

describe('handler websocket frame budget', () => {
  const frame = (body: unknown) =>
    ({
      requestContext: { routeKey: '$default', connectionId: 'connection-9' },
      body: JSON.stringify(body)
    }) as unknown as APIGatewayEvent;

  beforeEach(() => {
    jest.clearAllMocks();
    authenticateWebSocketJwtOrGetByConnectionIdMock.mockResolvedValue({
      identityId: 'authenticated-profile',
      jwtExpiry: 4102444800
    });
  });

  it('answers an over-budget frame with 429 before any connection lookup', async () => {
    jest.mocked(wsFrameBudget.take).mockResolvedValueOnce('rejected');

    const response = await handler(
      frame({ type: WsMessageType.SET_OPEN_WAVE, wave_id: null }),
      {} as Context,
      jest.fn()
    );

    expect(response).toEqual({
      statusCode: 429,
      body: JSON.stringify({ message: 'Too many messages' })
    });
    expect(wsFrameBudget.take).toHaveBeenCalledWith(
      'connection-9',
      WsMessageType.SET_OPEN_WAVE
    );
    expect(
      authenticateWebSocketJwtOrGetByConnectionIdMock
    ).not.toHaveBeenCalled();
    expect(
      appWebSocketsMock.updateOpenWaveForConnection
    ).not.toHaveBeenCalled();
  });

  it('passes the typing frame type so the stricter budget applies', async () => {
    await handler(
      frame({
        type: WsMessageType.USER_IS_TYPING,
        wave_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      }),
      {} as Context,
      jest.fn()
    );

    expect(wsFrameBudget.take).toHaveBeenCalledWith(
      'connection-9',
      WsMessageType.USER_IS_TYPING
    );
  });

  it.each([
    ['an unknown type', { type: 'SOMETHING_ELSE' }],
    ['a frame without a type', { wave_id: 'x' }],
    ['a non-object frame', 42]
  ])('charges %s to the frame budget as an unknown type', async (_, body) => {
    await handler(frame(body), {} as Context, jest.fn());

    expect(wsFrameBudget.take).toHaveBeenCalledWith('connection-9', null);
  });

  it('logs the frame type and size but not its body', async () => {
    const token = 'secret-access-token-value';
    appWebSocketsMock.send.mockResolvedValue(undefined as never);
    authenticateWebSocketTokenMock.mockResolvedValue(null);
    const body = { type: WsMessageType.AUTHENTICATE, access_token: token };

    await handler(frame(body), {} as Context, jest.fn());

    const logged = jest
      .mocked(Logger.get)
      .mock.results.flatMap((result) =>
        (result.value.info as jest.Mock).mock.calls.map((call) =>
          String(call[0])
        )
      )
      .filter((line) => line.startsWith('WS $default.'));
    expect(logged).toEqual([
      `WS $default. Identity: authenticated-profile. Type: AUTHENTICATE. Bytes: ${
        JSON.stringify(body).length
      }`
    ]);
    expect(logged.join('\n')).not.toContain(token);
  });
});

describe('handler http responses', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHttpHandler.mockReset();
  });

  it('returns responses without Set-Cookie unchanged', async () => {
    const httpResponse = {
      statusCode: 200,
      headers: {
        'content-type': 'application/json'
      },
      body: '{}',
      isBase64Encoded: false
    };
    mockHttpHandler.mockResolvedValue(httpResponse);

    const result = await handler(
      {
        httpMethod: 'GET',
        path: '/api/settings',
        requestContext: {
          requestId: 'request-1'
        }
      } as unknown as APIGatewayEvent,
      {
        awsRequestId: 'lambda-request-1'
      } as Context,
      jest.fn()
    );

    expect(result).toBe(httpResponse);
  });

  it('retires RDS Proxy sessions pinned during the invocation when it ends', async () => {
    const pool = { _freeConnections: [] as unknown[] };
    const connection = {
      _pool: pool,
      release: jest.fn((): void => {
        pool._freeConnections.push(connection);
      }),
      destroy: jest.fn()
    };
    mockHttpHandler.mockImplementation(async () => {
      markProxySessionPinned(connection, { reason: 'oversized_statement' });
      releaseOrRetireProxySession(
        connection as unknown as PoolConnection,
        'READ'
      );
      // Still reusable by later statements of the same invocation.
      expect(connection.destroy).not.toHaveBeenCalled();
      return { statusCode: 200, headers: {}, body: '{}' };
    });

    await handler(
      {
        httpMethod: 'GET',
        path: '/api/waves',
        requestContext: { requestId: 'request-pin' }
      } as unknown as APIGatewayEvent,
      { awsRequestId: 'lambda-request-pin' } as Context,
      jest.fn()
    );

    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('normalizes a single Set-Cookie header into repeated-cookie fields', async () => {
    const compatibilityCookie = '6529_session=session-a.secret; Path=/api/auth';
    mockHttpHandler.mockResolvedValue({
      statusCode: 201,
      headers: {
        'content-type': 'application/json',
        'set-cookie': compatibilityCookie
      },
      body: '{}',
      isBase64Encoded: false
    });

    const result = (await handler(
      {
        httpMethod: 'POST',
        path: '/api/auth/session-login',
        requestContext: {
          requestId: 'request-2'
        }
      } as unknown as APIGatewayEvent,
      {
        awsRequestId: 'lambda-request-2'
      } as Context,
      jest.fn()
    )) as HttpHandlerResult;

    expect(result.headers).toEqual({
      'content-type': 'application/json'
    });
    expect(result.multiValueHeaders).toEqual({
      'Set-Cookie': [compatibilityCookie]
    });
    expect(result.cookies).toBeUndefined();
  });

  it('preserves repeated Set-Cookie headers for API Gateway REST responses', async () => {
    const compatibilityCookie = '6529_session=session-a.secret; Path=/api/auth';
    const scopedCookie = '6529_session_scoped=session-a.secret; Path=/api/auth';
    mockHttpHandler.mockResolvedValue({
      statusCode: 201,
      headers: {
        'content-type': 'application/json',
        'set-cookie': compatibilityCookie
      },
      multiValueHeaders: {
        'set-cookie': [compatibilityCookie, scopedCookie]
      },
      body: '{}',
      isBase64Encoded: false
    });

    const result = (await handler(
      {
        httpMethod: 'POST',
        path: '/api/auth/session-login',
        requestContext: {
          requestId: 'request-3'
        }
      } as unknown as APIGatewayEvent,
      {
        awsRequestId: 'lambda-request-3'
      } as Context,
      jest.fn()
    )) as HttpHandlerResult;

    expect(result.headers).toEqual({
      'content-type': 'application/json'
    });
    expect(result.multiValueHeaders).toEqual({
      'Set-Cookie': [compatibilityCookie, scopedCookie]
    });
    expect(result.cookies).toBeUndefined();
  });

  it('copies normalized cookie arrays into REST multi-value headers', async () => {
    const compatibilityCookie = '6529_session=session-b.secret; Path=/api/auth';
    const scopedCookie = '6529_session_scoped=session-b.secret; Path=/api/auth';
    mockHttpHandler.mockResolvedValue({
      statusCode: 201,
      headers: {
        'content-type': 'application/json'
      },
      cookies: [compatibilityCookie, scopedCookie],
      body: '{}',
      isBase64Encoded: false
    });

    const result = (await handler(
      {
        httpMethod: 'POST',
        path: '/api/auth/session-refresh',
        requestContext: {
          requestId: 'request-4'
        }
      } as unknown as APIGatewayEvent,
      {
        awsRequestId: 'lambda-request-4'
      } as Context,
      jest.fn()
    )) as HttpHandlerResult;

    expect(result.multiValueHeaders).toEqual({
      'Set-Cookie': [compatibilityCookie, scopedCookie]
    });
    expect(result.cookies).toBeUndefined();
  });

  it('copies normalized Set-Cookie values into HTTP API v2 cookies', async () => {
    const compatibilityCookie = '6529_session=session-c.secret; Path=/api/auth';
    const scopedCookie = '6529_session_scoped=session-c.secret; Path=/api/auth';
    mockHttpHandler.mockResolvedValue({
      statusCode: 201,
      headers: {
        'content-type': 'application/json'
      },
      multiValueHeaders: {
        'set-cookie': [compatibilityCookie, scopedCookie]
      },
      body: '{}',
      isBase64Encoded: false
    });

    const result = (await handler(
      {
        version: '2.0',
        httpMethod: 'POST',
        path: '/api/auth/session-refresh',
        requestContext: {
          requestId: 'request-5'
        }
      } as unknown as APIGatewayEvent,
      {
        awsRequestId: 'lambda-request-5'
      } as Context,
      jest.fn()
    )) as HttpHandlerResult;

    expect(result.headers).toEqual({
      'content-type': 'application/json'
    });
    expect(result.multiValueHeaders).toBeUndefined();
    expect(result.cookies).toEqual([compatibilityCookie, scopedCookie]);
  });

  it('uses the last cookie for the same name, path, and domain', async () => {
    const staleCompatibilityCookie =
      '6529_session=stale.secret; Max-Age=0; Path=/api/auth';
    const freshCompatibilityCookie =
      '6529_session=fresh.secret; Max-Age=60; Path=/api/auth';
    const differentPathCookie =
      '6529_session=other.secret; Max-Age=60; Path=/api/other';
    mockHttpHandler.mockResolvedValue({
      statusCode: 201,
      headers: {
        'set-cookie': staleCompatibilityCookie
      },
      multiValueHeaders: {
        'set-cookie': [freshCompatibilityCookie, differentPathCookie]
      },
      body: '{}',
      isBase64Encoded: false
    });

    const result = (await handler(
      {
        httpMethod: 'POST',
        path: '/api/auth/session-refresh',
        requestContext: {
          requestId: 'request-6'
        }
      } as unknown as APIGatewayEvent,
      {
        awsRequestId: 'lambda-request-6'
      } as Context,
      jest.fn()
    )) as HttpHandlerResult;

    expect(result.multiValueHeaders).toEqual({
      'Set-Cookie': [freshCompatibilityCookie, differentPathCookie]
    });
    expect(result.cookies).toBeUndefined();
  });
});

describe('handler websocket PING and disconnect', () => {
  const ping = (body: string) =>
    ({
      requestContext: { routeKey: '$default', connectionId: 'connection-7' },
      body
    }) as unknown as APIGatewayEvent;

  beforeEach(() => {
    jest.clearAllMocks();
    authenticateWebSocketJwtOrGetByConnectionIdMock.mockResolvedValue({
      identityId: 'profile-1',
      jwtExpiry: 4102444800,
      purpose: null
    });
  });

  it('answers PING with PONG on the same connection before authentication', async () => {
    await expect(
      handler(
        ping(JSON.stringify({ type: 'PING', id: 'resume-01' })),
        {} as Context,
        jest.fn()
      )
    ).resolves.toEqual({
      statusCode: 200,
      body: JSON.stringify({ message: 'OK' })
    });
    expect(appWebSocketsMock.send).toHaveBeenCalledWith({
      connectionId: 'connection-7',
      message: JSON.stringify({ type: 'PONG', id: 'resume-01' }),
      skipStaleConnectionCheck: true
    });
    expect(
      authenticateWebSocketJwtOrGetByConnectionIdMock
    ).not.toHaveBeenCalled();
    expect(wsFrameBudget.take).not.toHaveBeenCalled();
  });

  it('rejects an invalid PING without a reply or authentication', async () => {
    const response = await handler(
      ping(JSON.stringify({ type: 'PING', id: 'x'.repeat(33) })),
      {} as Context,
      jest.fn()
    );
    expect(response).toMatchObject({ statusCode: 400 });
    expect(appWebSocketsMock.send).not.toHaveBeenCalled();
    expect(
      authenticateWebSocketJwtOrGetByConnectionIdMock
    ).not.toHaveBeenCalled();
  });

  it('keeps other frames on the authenticated path', async () => {
    const response = await handler(
      ping(JSON.stringify({ type: 'PONG', id: 'resume-01' })),
      {} as Context,
      jest.fn()
    );
    expect(response).toMatchObject({ statusCode: 400 });
    expect(authenticateWebSocketJwtOrGetByConnectionIdMock).toHaveBeenCalled();
    expect(appWebSocketsMock.send).not.toHaveBeenCalled();
  });

  it.each([
    ['profile-1', 'TYPING', true],
    ['$ANONONYMOUS_USER$', null, false]
  ])(
    'deregisters %s with its purpose, authentication and connection time',
    async (identityId, purpose, authenticated) => {
      authenticateWebSocketJwtOrGetByConnectionIdMock.mockResolvedValue({
        identityId,
        jwtExpiry: 4102444800,
        purpose: purpose as never
      });
      await handler(
        {
          requestContext: {
            routeKey: '$disconnect',
            connectionId: 'connection-7',
            connectedAt: 1700000000000
          }
        } as unknown as APIGatewayEvent,
        {} as Context,
        jest.fn()
      );
      expect(appWebSocketsMock.deregister).toHaveBeenCalledWith({
        connectionId: 'connection-7',
        disconnect: { purpose, authenticated, connectedAt: 1700000000000 }
      });
    }
  );
});

describe('handler websocket origin verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authenticateWebSocketJwtOrGetByConnectionIdMock.mockResolvedValue({
      identityId: 'identity-1',
      jwtExpiry: 100
    });
  });

  it('refuses a refused $connect before authentication or registration', async () => {
    wsOriginCheckMock.mockResolvedValueOnce('refuse');
    const response = await handler(
      {
        httpMethod: 'GET',
        requestContext: { routeKey: '$connect', connectionId: 'connection-1' }
      } as unknown as APIGatewayEvent,
      {} as Context,
      jest.fn()
    );
    expect(response).toEqual({ statusCode: 403, body: 'Forbidden' });
    expect(
      authenticateWebSocketJwtOrGetByConnectionIdMock
    ).not.toHaveBeenCalled();
    expect(appWebSocketsMock.register).not.toHaveBeenCalled();
  });

  it('registers an allowed $connect', async () => {
    wsOriginCheckMock.mockResolvedValueOnce('allow');
    const response = await handler(
      {
        httpMethod: 'GET',
        requestContext: { routeKey: '$connect', connectionId: 'connection-1' }
      } as unknown as APIGatewayEvent,
      {} as Context,
      jest.fn()
    );
    expect(response).toMatchObject({ statusCode: 200 });
    expect(wsOriginCheckMock).toHaveBeenCalledTimes(1);
    expect(appWebSocketsMock.register).toHaveBeenCalledTimes(1);
  });

  it('does not check other routes', async () => {
    await handler(
      {
        httpMethod: 'GET',
        requestContext: {
          routeKey: '$disconnect',
          connectionId: 'connection-1'
        }
      } as unknown as APIGatewayEvent,
      {} as Context,
      jest.fn()
    );
    expect(wsOriginCheckMock).not.toHaveBeenCalled();
    expect(appWebSocketsMock.deregister).toHaveBeenCalledTimes(1);
  });
});
