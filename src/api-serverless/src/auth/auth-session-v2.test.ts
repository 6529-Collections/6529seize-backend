import { authDb } from './auth.db';
import { Logger } from '@/logging';
import { identitiesDb } from '@/identities/identities.db';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import {
  assertSessionRoleStillGranted,
  clearWalletSessionCookie,
  clearWalletSessionCookieForAddressAndOrigin,
  clearWalletSessionCookieForOrigin,
  createConnectionShare,
  createNativeSession,
  createWebSession,
  getActiveWebSession,
  getWalletSessionCookieNameForAddress,
  hashSecret,
  hasActiveNativeSessionForAddressAndRole,
  hasActiveWebSessionForAddressAndRole,
  isAuthConnectionSharingEnabled,
  logoutNativeSession,
  logoutWebSession,
  parseWalletSessionCookieHeader,
  parseWalletSessionCookieHeaderForAddress,
  redeemConnectionShare,
  refreshWebSession,
  refreshWebSessionForAddress,
  refreshNativeSession,
  WALLET_SESSION_COOKIE_NAME
} from './auth-session-v2';

jest.mock('./auth.db', () => ({
  authDb: {
    createWalletAuthSession: jest.fn(),
    getActiveNativeSessionByRefreshHash: jest.fn(),
    getActiveWebSessionById: jest.fn(),
    getActiveWebSessionBySecretHash: jest.fn(),
    rotateNativeSessionRefreshToken: jest.fn(),
    rotateWebSessionSecret: jest.fn(),
    revokeWalletAuthSession: jest.fn(),
    revokeWalletAuthSessionsForAddress: jest.fn(),
    revokeWalletAuthSessionByRefreshHash: jest.fn(),
    deleteLegacyRefreshTokenForAddress: jest.fn(),
    createWalletConnectionShare: jest.fn(),
    retireLiveWalletConnectionShares: jest.fn(),
    consumeWalletConnectionShare: jest.fn(),
    markWalletConnectionShareSession: jest.fn(),
    executeNativeQueriesInTransaction: jest.fn(async (fn) =>
      fn({ connection: { id: 'tx' } })
    )
  }
}));

jest.mock('@/identities/identities.db', () => ({
  identitiesDb: { getProfileIdByWallet: jest.fn() }
}));

jest.mock('@/api/proxies/proxy.api.service', () => ({
  profileProxyApiService: { hasAnyActiveProxyAction: jest.fn() }
}));

const authDbMock = authDb as jest.Mocked<typeof authDb>;

function toCookieRequestHeader(setCookies: readonly string[]): string {
  return setCookies.map((cookie) => cookie.split(';')[0]).join('; ');
}

function webSession({
  id,
  address,
  role = null,
  clientOrigin = 'https://6529.io'
}: {
  readonly id: string;
  readonly address: string;
  readonly role?: string | null;
  readonly clientOrigin?: string;
}) {
  return {
    id,
    address,
    role,
    client_type: 'web' as const,
    secret_hash: `${id}-secret-hash`,
    refresh_token_hash: null,
    user_agent_hash: null,
    signature_domain: '6529.io',
    client_origin: clientOrigin,
    created_at: new Date(),
    last_used_at: new Date(),
    expires_at: new Date(Date.now() + 60_000),
    revoked_at: null
  };
}

const SESSION_1 = '7d0f5b5e-2c1c-4c2e-9d4b-0b3a1a2c3d40';
const SESSION_A = '7d0f5b5e-2c1c-4c2e-9d4b-0b3a1a2c3d41';
const SESSION_B = '7d0f5b5e-2c1c-4c2e-9d4b-0b3a1a2c3d42';
const SESSION_N = '7d0f5b5e-2c1c-4c2e-9d4b-0b3a1a2c3d43';

describe('auth-session-v2', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(identitiesDb.getProfileIdByWallet)
      .mockResolvedValue('profile-1');
    jest
      .mocked(profileProxyApiService.hasAnyActiveProxyAction)
      .mockResolvedValue(true);
    process.env.JWT_SECRET = 'test-jwt-secret';
    process.env.JWT_EXPIRY_SECONDS = '900';
    process.env.AUTH_SESSION_HASH_SECRET = 'test-session-hash-secret';
  });

  afterEach(() => {
    delete process.env.JWT_SECRET;
    delete process.env.JWT_EXPIRY_SECONDS;
    delete process.env.AUTH_SESSION_HASH_SECRET;
    delete process.env.AUTH_CONNECTION_SHARING_DISABLED;
  });

  it('enables connection sharing unless explicitly disabled', () => {
    delete process.env.AUTH_CONNECTION_SHARING_DISABLED;
    expect(isAuthConnectionSharingEnabled()).toBe(true);

    process.env.AUTH_CONNECTION_SHARING_DISABLED = 'false';
    expect(isAuthConnectionSharingEnabled()).toBe(true);

    process.env.AUTH_CONNECTION_SHARING_DISABLED = 'true';
    expect(isAuthConnectionSharingEnabled()).toBe(false);
  });

  it('serializes and parses web session cookies without exposing stored raw secrets', async () => {
    authDbMock.createWalletAuthSession.mockImplementation(async (params) => ({
      id: params.id,
      address: params.address,
      role: params.role,
      client_type: params.clientType,
      secret_hash: params.secretHash,
      refresh_token_hash: params.refreshTokenHash,
      user_agent_hash: params.userAgentHash,
      signature_domain: params.signatureDomain,
      client_origin: params.clientOrigin,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: params.expiresAt,
      revoked_at: null
    }));

    const result = await createWebSession({
      address: '0xABCDEF',
      role: 'profile-1',
      userAgent: 'Mozilla/5.0',
      signatureDomain: '6529.io',
      clientOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(result.response).toMatchObject({
      address: '0xabcdef',
      role: 'profile-1',
      client_type: 'web'
    });
    expect(result.response).not.toHaveProperty('refresh_token');
    expect(result.setCookie).toHaveLength(2);
    const setCookieHeader = result.setCookie.join('\n');
    const cookieRequestHeader = toCookieRequestHeader(result.setCookie);
    expect(setCookieHeader).toContain(`${WALLET_SESSION_COOKIE_NAME}=`);
    expect(setCookieHeader).toContain(
      `${getWalletSessionCookieNameForAddress('0xABCDEF')}=`
    );
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('Secure');
    expect(setCookieHeader).toContain('SameSite=Lax');
    expect(setCookieHeader).toContain('Path=/api/auth');

    const legacyCookieHeader = result.setCookie.find((cookie) =>
      cookie.startsWith(`${WALLET_SESSION_COOKIE_NAME}=`)
    );
    const cookie = parseWalletSessionCookieHeader(legacyCookieHeader);
    expect(cookie).toEqual({
      sessionId: expect.any(String),
      secret: expect.any(String)
    });
    expect(
      parseWalletSessionCookieHeaderForAddress(
        cookieRequestHeader,
        '0xABCDEF'
      )[0]
    ).toEqual(cookie);

    const [storedSession] = authDbMock.createWalletAuthSession.mock.calls[0];
    expect(storedSession.address).toBe('0xabcdef');
    expect(storedSession.clientType).toBe('web');
    expect(storedSession.refreshTokenHash).toBeNull();
    expect(storedSession.secretHash).toMatch(/^[a-f0-9]{64}$/);
    expect(storedSession.secretHash).not.toBe(cookie?.secret);
    expect(storedSession.userAgentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(storedSession.userAgentHash).not.toBe('Mozilla/5.0');
    expect(storedSession.signatureDomain).toBe('6529.io');
    expect(storedSession.clientOrigin).toBe('https://6529.io');
  });

  it('clears malformed or missing web session cookies safely', () => {
    expect(parseWalletSessionCookieHeader(undefined)).toBeNull();
    expect(
      parseWalletSessionCookieHeader(`${WALLET_SESSION_COOKIE_NAME}=badvalue`)
    ).toBeNull();
    expect(
      parseWalletSessionCookieHeader(`${WALLET_SESSION_COOKIE_NAME}=%`)
    ).toBeNull();
    expect(clearWalletSessionCookie()).toBe(
      `${WALLET_SESSION_COOKIE_NAME}=; Max-Age=0; Path=/api/auth; HttpOnly; Secure; SameSite=Lax`
    );
    expect(
      clearWalletSessionCookieForOrigin({
        clientOrigin: 'http://localhost:3001',
        apiHost: 'api.staging.6529.io'
      })
    ).toBe(
      `${WALLET_SESSION_COOKIE_NAME}=; Max-Age=0; Path=/api/auth; HttpOnly; Secure; SameSite=None`
    );
  });

  it('uses SameSite=None for allowed cross-site localhost web sessions', async () => {
    authDbMock.createWalletAuthSession.mockImplementation(async (params) => ({
      id: params.id,
      address: params.address,
      role: params.role,
      client_type: params.clientType,
      secret_hash: params.secretHash,
      refresh_token_hash: params.refreshTokenHash,
      user_agent_hash: params.userAgentHash,
      signature_domain: params.signatureDomain,
      client_origin: params.clientOrigin,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: params.expiresAt,
      revoked_at: null
    }));

    const result = await createWebSession({
      address: '0xABCDEF',
      role: null,
      userAgent: 'Mozilla/5.0',
      signatureDomain: 'localhost:3001',
      clientOrigin: 'http://localhost:3001',
      apiHost: 'api.staging.6529.io'
    });

    const setCookieHeader = result.setCookie.join('\n');
    expect(setCookieHeader).toContain('Secure');
    expect(setCookieHeader).toContain('SameSite=None');
    expect(setCookieHeader).not.toContain('SameSite=Lax');
  });

  it('keeps SameSite=Lax for staging web sessions that are same-site with the staging API', async () => {
    authDbMock.createWalletAuthSession.mockImplementation(async (params) => ({
      id: params.id,
      address: params.address,
      role: params.role,
      client_type: params.clientType,
      secret_hash: params.secretHash,
      refresh_token_hash: params.refreshTokenHash,
      user_agent_hash: params.userAgentHash,
      signature_domain: params.signatureDomain,
      client_origin: params.clientOrigin,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: params.expiresAt,
      revoked_at: null
    }));

    const result = await createWebSession({
      address: '0xABCDEF',
      role: null,
      userAgent: 'Mozilla/5.0',
      signatureDomain: 'staging.6529.io',
      clientOrigin: 'https://staging.6529.io',
      apiHost: 'api.staging.6529.io'
    });

    const setCookieHeader = result.setCookie.join('\n');
    expect(setCookieHeader).toContain('SameSite=Lax');
    expect(setCookieHeader).not.toContain('SameSite=None');
  });

  it('creates desktop refresh-token sessions with a desktop client type', async () => {
    authDbMock.createWalletAuthSession.mockImplementation(async (params) => ({
      id: params.id,
      address: params.address,
      role: params.role,
      client_type: params.clientType,
      secret_hash: params.secretHash,
      refresh_token_hash: params.refreshTokenHash,
      user_agent_hash: params.userAgentHash,
      signature_domain: params.signatureDomain,
      client_origin: params.clientOrigin,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: params.expiresAt,
      revoked_at: null
    }));

    const result = await createNativeSession({
      address: '0xABCDEF',
      role: 'profile-1',
      userAgent: '6529 Desktop',
      clientType: 'desktop'
    });

    expect(result.response).toMatchObject({
      address: '0xabcdef',
      role: 'profile-1',
      client_type: 'desktop'
    });
    expect(result.response.native_refresh_token).toEqual(expect.any(String));

    const [storedSession] = authDbMock.createWalletAuthSession.mock.calls[0];
    expect(storedSession.clientType).toBe('desktop');
    expect(storedSession.secretHash).toBeNull();
    expect(storedSession.refreshTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(storedSession.userAgentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(storedSession.signatureDomain).toBeNull();
    expect(storedSession.clientOrigin).toBeNull();
  });

  it('loads active web sessions from the session-v2 cookie without trusting URL role metadata', async () => {
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue({
      id: SESSION_1,
      address: '0xABC',
      role: 'profile-1',
      client_type: 'web',
      secret_hash: 'stored-secret-hash',
      refresh_token_hash: null,
      user_agent_hash: null,
      signature_domain: '6529.io',
      client_origin: 'https://6529.io',
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });

    const session = await getActiveWebSession({
      cookie: { sessionId: SESSION_1, secret: 'cookie-secret' },
      requestOrigin: 'https://6529.io'
    });

    expect(session).toEqual({
      address: '0xabc',
      role: 'profile-1'
    });
    const [sessionId, secretHash] =
      authDbMock.getActiveWebSessionBySecretHash.mock.calls[0];
    expect(sessionId).toBe(SESSION_1);
    expect(secretHash).toMatch(/^[a-f0-9]{64}$/);
    expect(secretHash).not.toBe('cookie-secret');
  });

  it('finds the address-scoped web session cookie when another account owns the compatibility cookie', async () => {
    const addressScopedCookieName =
      getWalletSessionCookieNameForAddress('0xAAA');
    const cookieHeader = [
      `${addressScopedCookieName}=${encodeURIComponent(`${SESSION_A}.secret-a`)}`,
      `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(`${SESSION_B}.secret-b`)}`
    ].join('; ');

    authDbMock.getActiveWebSessionBySecretHash.mockImplementation(
      async (sessionId) => {
        if (sessionId === SESSION_A) {
          return {
            id: SESSION_A,
            address: '0xAAA',
            role: 'profile-a',
            client_type: 'web',
            secret_hash: 'stored-secret-hash-a',
            refresh_token_hash: null,
            user_agent_hash: null,
            signature_domain: '6529.io',
            client_origin: 'https://6529.io',
            created_at: new Date(),
            last_used_at: new Date(),
            expires_at: new Date(Date.now() + 60_000),
            revoked_at: null
          };
        }
        if (sessionId === SESSION_B) {
          return {
            id: SESSION_B,
            address: '0xBBB',
            role: 'profile-b',
            client_type: 'web',
            secret_hash: 'stored-secret-hash-b',
            refresh_token_hash: null,
            user_agent_hash: null,
            signature_domain: '6529.io',
            client_origin: 'https://6529.io',
            created_at: new Date(),
            last_used_at: new Date(),
            expires_at: new Date(Date.now() + 60_000),
            revoked_at: null
          };
        }
        return null;
      }
    );

    await expect(
      hasActiveWebSessionForAddressAndRole({
        cookieHeader,
        address: '0xaaa',
        role: 'profile-a',
        requestOrigin: 'https://6529.io'
      })
    ).resolves.toBe(true);

    expect(authDbMock.getActiveWebSessionBySecretHash).toHaveBeenCalledTimes(1);
    expect(authDbMock.getActiveWebSessionBySecretHash).toHaveBeenCalledWith(
      SESSION_A,
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.any(Date)
    );
  });

  it('rejects address-scoped web session cookies with the wrong role', async () => {
    const addressScopedCookieName =
      getWalletSessionCookieNameForAddress('0xAAA');
    const cookieHeader = `${addressScopedCookieName}=${encodeURIComponent(
      `${SESSION_A}.secret-a`
    )}`;

    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue({
      id: SESSION_A,
      address: '0xAAA',
      role: 'profile-a',
      client_type: 'web',
      secret_hash: 'stored-secret-hash-a',
      refresh_token_hash: null,
      user_agent_hash: null,
      signature_domain: '6529.io',
      client_origin: 'https://6529.io',
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });

    await expect(
      hasActiveWebSessionForAddressAndRole({
        cookieHeader,
        address: '0xaaa',
        role: 'profile-b',
        requestOrigin: 'https://6529.io'
      })
    ).resolves.toBe(false);
  });

  it('accepts active native sessions for matching source wallet, role, and client type', async () => {
    authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValue({
      id: SESSION_A,
      address: '0xaaa',
      role: 'profile-a',
      client_type: 'desktop',
      secret_hash: null,
      refresh_token_hash: 'stored-refresh-hash',
      user_agent_hash: null,
      signature_domain: 'localhost:6529',
      client_origin: 'http://localhost:6529',
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });

    await expect(
      hasActiveNativeSessionForAddressAndRole({
        address: '0xAAA',
        role: 'profile-a',
        nativeRefreshToken: 'refresh-secret',
        clientType: 'desktop'
      })
    ).resolves.toBe(true);

    expect(authDbMock.getActiveNativeSessionByRefreshHash).toHaveBeenCalledWith(
      '0xaaa',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.any(Date),
      'desktop'
    );
  });

  it('rejects native source sessions with the wrong role', async () => {
    authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValue({
      id: SESSION_A,
      address: '0xaaa',
      role: 'profile-a',
      client_type: 'desktop',
      secret_hash: null,
      refresh_token_hash: 'stored-refresh-hash',
      user_agent_hash: null,
      signature_domain: 'localhost:6529',
      client_origin: 'http://localhost:6529',
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });

    await expect(
      hasActiveNativeSessionForAddressAndRole({
        address: '0xAAA',
        role: 'profile-b',
        nativeRefreshToken: 'refresh-secret',
        clientType: 'desktop'
      })
    ).resolves.toBe(false);
  });

  it('refreshes the address-scoped web session when the compatibility cookie belongs to another account', async () => {
    const addressScopedCookieName =
      getWalletSessionCookieNameForAddress('0xAAA');
    const cookieHeader = [
      `${addressScopedCookieName}=${encodeURIComponent(`${SESSION_A}.secret-a`)}`,
      `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(`${SESSION_B}.secret-b`)}`
    ].join('; ');

    authDbMock.getActiveWebSessionBySecretHash.mockImplementation(
      async (sessionId) => {
        if (sessionId === SESSION_A) {
          return webSession({
            id: SESSION_A,
            address: '0xaaa',
            role: 'profile-a'
          });
        }
        return webSession({
          id: SESSION_B,
          address: '0xbbb',
          role: 'profile-b'
        });
      }
    );
    authDbMock.rotateWebSessionSecret.mockImplementation(async (params) =>
      webSession({
        id: params.sessionId,
        address: '0xaaa',
        role: 'profile-a'
      })
    );

    const refreshed = await refreshWebSessionForAddress({
      cookieHeader,
      address: '0xaaa',
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(refreshed?.response).toMatchObject({
      address: '0xaaa',
      role: 'profile-a',
      client_type: 'web'
    });
    expect(authDbMock.rotateWebSessionSecret).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_A })
    );
    expect(authDbMock.rotateWebSessionSecret).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_B })
    );
  });

  it('returns the same rotated cookie to concurrent web refreshes', async () => {
    const originalSession = webSession({
      id: SESSION_A,
      address: '0xaaa',
      role: 'profile-a'
    });
    let currentSession = originalSession;
    let didRotate = false;

    authDbMock.getActiveWebSessionBySecretHash.mockImplementation(async () =>
      didRotate ? null : originalSession
    );
    authDbMock.rotateWebSessionSecret.mockImplementation(async (params) => {
      if (didRotate) {
        return null;
      }
      didRotate = true;
      currentSession = {
        ...originalSession,
        secret_hash: params.nextSecretHash,
        last_used_at: params.now,
        expires_at: params.expiresAt
      };
      return currentSession;
    });
    authDbMock.getActiveWebSessionById.mockImplementation(
      async () => currentSession
    );

    const request = {
      cookie: {
        sessionId: SESSION_A,
        secret: 'original-secret'
      },
      expectedAddress: '0xaaa',
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    } as const;
    const [first, second] = await Promise.all([
      refreshWebSession(request),
      refreshWebSession(request)
    ]);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(toCookieRequestHeader(first?.setCookie ?? [])).toBe(
      toCookieRequestHeader(second?.setCookie ?? [])
    );
    expect(authDbMock.rotateWebSessionSecret).toHaveBeenCalledTimes(2);
    expect(authDbMock.getActiveWebSessionById).toHaveBeenCalledTimes(1);
  });

  describe('idempotent web refresh recovery boundaries', () => {
    const request = {
      cookie: {
        sessionId: SESSION_A,
        secret: 'original-secret'
      },
      expectedAddress: '0xaaa',
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    } as const;
    let currentSession: ReturnType<typeof webSession>;
    let rotatedCookieHeader: string;

    beforeEach(async () => {
      jest.useFakeTimers({ now: new Date('2026-09-03T12:00:00.000Z') });
      currentSession = webSession({ id: SESSION_A, address: '0xaaa' });
      authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue(
        currentSession
      );
      authDbMock.rotateWebSessionSecret.mockImplementation(async (params) => {
        currentSession = {
          ...currentSession,
          secret_hash: params.nextSecretHash,
          last_used_at: params.now,
          expires_at: params.expiresAt
        };
        return currentSession;
      });

      const refreshed = await refreshWebSession(request);
      expect(refreshed).not.toBeNull();
      rotatedCookieHeader = toCookieRequestHeader(refreshed?.setCookie ?? []);

      // Replay the previous cookie against the genuine successor produced above.
      authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue(null);
      authDbMock.getActiveWebSessionById.mockResolvedValue(currentSession);
      authDbMock.rotateWebSessionSecret.mockClear();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      { context: 'address', overrides: { address: '0xbbb' } },
      {
        context: 'origin',
        overrides: { client_origin: 'https://staging.6529.io' }
      }
    ])('rejects recovery with a mismatched $context', async ({ overrides }) => {
      authDbMock.getActiveWebSessionById.mockResolvedValue({
        ...currentSession,
        ...overrides
      });

      // A rejection returns neither an access token nor replacement cookies.
      await expect(refreshWebSession(request)).resolves.toBeNull();
      expect(authDbMock.getActiveWebSessionById).toHaveBeenCalledWith(
        request.cookie.sessionId,
        new Date()
      );
      expect(authDbMock.rotateWebSessionSecret).not.toHaveBeenCalled();
    });

    it.each([
      { elapsedMs: -5_001, accepted: false },
      { elapsedMs: -5_000, accepted: true },
      { elapsedMs: -4_999, accepted: true },
      { elapsedMs: 0, accepted: true },
      { elapsedMs: 29_999, accepted: true },
      { elapsedMs: 30_000, accepted: true },
      { elapsedMs: 30_001, accepted: false }
    ])(
      'recovery accepted=$accepted when last use was $elapsedMs ms ago',
      async ({ elapsedMs, accepted }) => {
        authDbMock.getActiveWebSessionById.mockResolvedValue({
          ...currentSession,
          last_used_at: new Date(Date.now() - elapsedMs)
        });

        const recovered = await refreshWebSession(request);

        if (accepted) {
          expect(recovered?.response).toMatchObject({
            address: request.expectedAddress,
            client_type: 'web',
            access_token: expect.any(String)
          });
          expect(toCookieRequestHeader(recovered?.setCookie ?? [])).toBe(
            rotatedCookieHeader
          );
        } else {
          expect(recovered).toBeNull();
        }
        expect(authDbMock.getActiveWebSessionById).toHaveBeenCalledWith(
          request.cookie.sessionId,
          new Date()
        );
        expect(authDbMock.rotateWebSessionSecret).not.toHaveBeenCalled();
      }
    );
  });

  it('rejects an old web cookie outside the idempotent refresh window', async () => {
    const originalSession = webSession({
      id: SESSION_A,
      address: '0xaaa'
    });
    let currentSession = originalSession;
    let didRotate = false;

    authDbMock.getActiveWebSessionBySecretHash.mockImplementation(async () =>
      didRotate ? null : originalSession
    );
    authDbMock.rotateWebSessionSecret.mockImplementation(async (params) => {
      didRotate = true;
      currentSession = {
        ...originalSession,
        secret_hash: params.nextSecretHash,
        last_used_at: params.now,
        expires_at: params.expiresAt
      };
      return currentSession;
    });
    authDbMock.getActiveWebSessionById.mockImplementation(async () => ({
      ...currentSession,
      last_used_at: new Date(Date.now() - 31_000)
    }));

    const request = {
      cookie: {
        sessionId: SESSION_A,
        secret: 'original-secret'
      },
      expectedAddress: '0xaaa',
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    } as const;

    await expect(refreshWebSession(request)).resolves.not.toBeNull();
    await expect(refreshWebSession(request)).resolves.toBeNull();
  });

  it('rejects a non-successor web cookie inside the idempotent refresh window', async () => {
    const currentSession = webSession({
      id: SESSION_A,
      address: '0xaaa'
    });
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue(null);
    authDbMock.getActiveWebSessionById.mockResolvedValue({
      ...currentSession,
      secret_hash: 'not-the-derived-successor-hash',
      last_used_at: new Date()
    });

    await expect(
      refreshWebSession({
        cookie: {
          sessionId: SESSION_A,
          secret: 'wrong-secret'
        },
        expectedAddress: '0xaaa',
        requestOrigin: 'https://6529.io',
        apiHost: 'api.6529.io'
      })
    ).resolves.toBeNull();
    expect(authDbMock.rotateWebSessionSecret).not.toHaveBeenCalled();
  });

  it('does not refresh another account from the compatibility cookie when the requested scoped session is missing', async () => {
    const cookieHeader = `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(
      `${SESSION_B}.secret-b`
    )}`;
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue(
      webSession({
        id: SESSION_B,
        address: '0xbbb',
        role: 'profile-b'
      })
    );

    await expect(
      refreshWebSessionForAddress({
        cookieHeader,
        address: '0xaaa',
        requestOrigin: 'https://6529.io',
        apiHost: 'api.6529.io'
      })
    ).resolves.toBeNull();

    expect(authDbMock.rotateWebSessionSecret).not.toHaveBeenCalled();
  });

  it('logs out the requested address-scoped web session without revoking another account', async () => {
    const addressScopedCookieName =
      getWalletSessionCookieNameForAddress('0xAAA');
    const cookieHeader = [
      `${addressScopedCookieName}=${encodeURIComponent(`${SESSION_A}.secret-a`)}`,
      `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(`${SESSION_B}.secret-b`)}`
    ].join('; ');
    authDbMock.getActiveWebSessionBySecretHash.mockImplementation(
      async (sessionId) =>
        sessionId === SESSION_A
          ? webSession({ id: SESSION_A, address: '0xaaa' })
          : webSession({ id: SESSION_B, address: '0xbbb' })
    );

    const clearedCookies = await logoutWebSession({
      cookieHeader,
      address: '0xaaa',
      allSessions: false,
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(authDbMock.revokeWalletAuthSession).toHaveBeenCalledWith(
      SESSION_A,
      expect.any(Date)
    );
    expect(authDbMock.revokeWalletAuthSession).not.toHaveBeenCalledWith(
      SESSION_B,
      expect.any(Date)
    );
    expect(
      authDbMock.deleteLegacyRefreshTokenForAddress
    ).not.toHaveBeenCalled();
    expect(clearedCookies).toEqual(
      clearWalletSessionCookieForAddressAndOrigin({
        address: '0xaaa',
        clientOrigin: 'https://6529.io',
        apiHost: 'api.6529.io',
        includeCompatibilityCookie: false
      })
    );
  });

  it('revokes all sessions only for the requested web address', async () => {
    const addressScopedCookieName =
      getWalletSessionCookieNameForAddress('0xAAA');
    const cookieHeader = [
      `${addressScopedCookieName}=${encodeURIComponent(`${SESSION_A}.secret-a`)}`,
      `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(`${SESSION_B}.secret-b`)}`
    ].join('; ');
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue(
      webSession({ id: SESSION_A, address: '0xaaa' })
    );

    await logoutWebSession({
      cookieHeader,
      address: '0xaaa',
      allSessions: true,
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(authDbMock.revokeWalletAuthSessionsForAddress).toHaveBeenCalledWith(
      '0xaaa',
      expect.any(Date)
    );
    expect(
      authDbMock.revokeWalletAuthSessionsForAddress
    ).not.toHaveBeenCalledWith('0xbbb', expect.any(Date));
    expect(authDbMock.deleteLegacyRefreshTokenForAddress).toHaveBeenCalledTimes(
      1
    );
    expect(authDbMock.deleteLegacyRefreshTokenForAddress).toHaveBeenCalledWith(
      '0xaaa'
    );
  });

  it('does not sign out another wallet everywhere through a session of a different wallet', async () => {
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValueOnce(
      webSession({ id: SESSION_B, address: '0xbbb' })
    );

    await logoutWebSession({
      cookieHeader: `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(`${SESSION_B}.secret-b`)}`,
      address: '0xaaa',
      allSessions: true,
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(
      authDbMock.revokeWalletAuthSessionsForAddress
    ).not.toHaveBeenCalled();
    expect(
      authDbMock.deleteLegacyRefreshTokenForAddress
    ).not.toHaveBeenCalled();
  });

  describe('when the legacy refresh token cannot be removed', () => {
    let logError: jest.SpyInstance;

    beforeEach(() => {
      logError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      authDbMock.deleteLegacyRefreshTokenForAddress.mockRejectedValueOnce(
        new Error('lock wait timeout')
      );
    });

    afterEach(() => {
      logError.mockRestore();
      authDbMock.deleteLegacyRefreshTokenForAddress.mockReset();
    });

    it('still signs a web session out of all sessions and logs it', async () => {
      authDbMock.getActiveWebSessionBySecretHash.mockResolvedValueOnce(
        webSession({ id: SESSION_A, address: '0xaaa' })
      );

      const setCookie = await logoutWebSession({
        cookieHeader: `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(`${SESSION_A}.secret-a`)}`,
        address: null,
        allSessions: true,
        requestOrigin: 'https://6529.io',
        apiHost: 'api.6529.io'
      });

      expect(setCookie).toEqual(expect.anything());
      expect(
        authDbMock.revokeWalletAuthSessionsForAddress
      ).toHaveBeenCalledWith('0xaaa', expect.any(Date));
      expect(
        authDbMock.revokeWalletAuthSessionsForAddress.mock
          .invocationCallOrder[0]
      ).toBeLessThan(
        authDbMock.deleteLegacyRefreshTokenForAddress.mock
          .invocationCallOrder[0]
      );
      expect(logError).toHaveBeenCalledTimes(1);
      expect(String(logError.mock.calls[0][0])).toContain(
        '[SIGN_OUT_ALL_LEGACY_REFRESH_TOKEN_NOT_REMOVED]'
      );
      expect(String(logError.mock.calls[0][0])).not.toContain('0xaaa');
    });

    it('still signs a native session out of all sessions', async () => {
      authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValueOnce({
        ...webSession({ id: SESSION_N, address: '0xabc' }),
        client_type: 'native',
        secret_hash: null,
        refresh_token_hash: 'refresh-hash'
      } as any);

      await expect(
        logoutNativeSession({
          address: '0xABC',
          nativeRefreshToken: 'valid-native-refresh-token',
          allSessions: true
        })
      ).resolves.toBeUndefined();

      expect(
        authDbMock.revokeWalletAuthSessionsForAddress
      ).toHaveBeenCalledWith('0xabc', expect.any(Date));
      expect(logError).toHaveBeenCalledTimes(1);
    });
  });

  it('fails sign-out of all sessions when the sessions cannot be revoked', async () => {
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValueOnce(
      webSession({ id: SESSION_A, address: '0xaaa' })
    );
    authDbMock.revokeWalletAuthSessionsForAddress.mockRejectedValueOnce(
      new Error('db down')
    );

    await expect(
      logoutWebSession({
        cookieHeader: `${WALLET_SESSION_COOKIE_NAME}=${encodeURIComponent(`${SESSION_A}.secret-a`)}`,
        address: null,
        allSessions: true,
        requestOrigin: 'https://6529.io',
        apiHost: 'api.6529.io'
      })
    ).rejects.toThrow('db down');
    expect(
      authDbMock.deleteLegacyRefreshTokenForAddress
    ).not.toHaveBeenCalled();
  });

  it('keeps the legacy refresh token on a single native sign-out', async () => {
    await logoutNativeSession({
      address: '0xABC',
      nativeRefreshToken: 'valid-native-refresh-token',
      allSessions: false
    });

    expect(authDbMock.revokeWalletAuthSessionByRefreshHash).toHaveBeenCalled();
    expect(
      authDbMock.deleteLegacyRefreshTokenForAddress
    ).not.toHaveBeenCalled();
  });

  it('requires native refresh-token ownership before revoking all sessions', async () => {
    authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValueOnce(null);

    await logoutNativeSession({
      address: '0xABC',
      nativeRefreshToken: 'invalid-native-refresh-token',
      allSessions: true
    });

    expect(
      authDbMock.revokeWalletAuthSessionsForAddress
    ).not.toHaveBeenCalled();
    expect(
      authDbMock.deleteLegacyRefreshTokenForAddress
    ).not.toHaveBeenCalled();

    authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValueOnce({
      id: SESSION_1,
      address: '0xabc',
      role: null,
      client_type: 'native',
      secret_hash: null,
      refresh_token_hash: 'refresh-hash',
      user_agent_hash: null,
      signature_domain: null,
      client_origin: null,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });

    await logoutNativeSession({
      address: '0xABC',
      nativeRefreshToken: 'valid-native-refresh-token',
      allSessions: true
    });

    expect(authDbMock.getActiveNativeSessionByRefreshHash).toHaveBeenCalledWith(
      '0xabc',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.any(Date),
      'native'
    );
    expect(authDbMock.revokeWalletAuthSessionsForAddress).toHaveBeenCalledWith(
      '0xabc',
      expect.any(Date)
    );
    expect(authDbMock.deleteLegacyRefreshTokenForAddress).toHaveBeenCalledWith(
      '0xabc'
    );
  });

  it('requires web session cookie secret ownership before revoking a session', async () => {
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValueOnce(null);

    const clearedCookie = await logoutWebSession({
      cookieHeader: `${WALLET_SESSION_COOKIE_NAME}=${SESSION_1}.wrong-secret`,
      address: null,
      allSessions: false,
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(authDbMock.getActiveWebSessionBySecretHash).toHaveBeenCalledWith(
      SESSION_1,
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.any(Date)
    );
    expect(authDbMock.revokeWalletAuthSession).not.toHaveBeenCalled();
    expect(clearedCookie).toBe(clearWalletSessionCookie());

    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValueOnce({
      id: SESSION_1,
      address: '0xabc',
      role: null,
      client_type: 'web',
      secret_hash: 'secret-hash',
      refresh_token_hash: null,
      user_agent_hash: null,
      signature_domain: '6529.io',
      client_origin: 'https://6529.io',
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });

    await logoutWebSession({
      cookieHeader: `${WALLET_SESSION_COOKIE_NAME}=${SESSION_1}.valid-secret`,
      address: null,
      allSessions: false,
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(authDbMock.revokeWalletAuthSession).toHaveBeenCalledWith(
      SESSION_1,
      expect.any(Date)
    );
  });

  it('requires matching web session origin before refreshing', async () => {
    authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue({
      id: SESSION_1,
      address: '0xabc',
      role: 'profile-1',
      client_type: 'web',
      secret_hash: 'secret-hash',
      refresh_token_hash: null,
      user_agent_hash: null,
      signature_domain: '6529.io',
      client_origin: 'https://6529.io',
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });

    await expect(
      refreshWebSession({
        cookie: {
          sessionId: SESSION_1,
          secret: 'valid-secret'
        },
        requestOrigin: 'https://evil.example',
        apiHost: 'api.6529.io'
      })
    ).resolves.toBeNull();
    expect(authDbMock.rotateWebSessionSecret).not.toHaveBeenCalled();

    authDbMock.rotateWebSessionSecret.mockImplementation(async (params) => ({
      id: params.sessionId,
      address: '0xabc',
      role: 'profile-1',
      client_type: 'web',
      secret_hash: params.nextSecretHash,
      refresh_token_hash: null,
      user_agent_hash: null,
      signature_domain: '6529.io',
      client_origin: 'https://6529.io',
      created_at: new Date(),
      last_used_at: params.now,
      expires_at: params.expiresAt,
      revoked_at: null
    }));

    const refreshed = await refreshWebSession({
      cookie: {
        sessionId: SESSION_1,
        secret: 'valid-secret'
      },
      requestOrigin: 'https://6529.io',
      apiHost: 'api.6529.io'
    });

    expect(refreshed?.response).toMatchObject({
      address: '0xabc',
      role: 'profile-1',
      client_type: 'web'
    });
    expect(refreshed?.setCookie).toHaveLength(2);
    expect(refreshed?.setCookie.join('\n')).toContain(
      `${getWalletSessionCookieNameForAddress('0xabc')}=`
    );
    expect(authDbMock.rotateWebSessionSecret).toHaveBeenCalledTimes(1);
  });

  it('rotates native refresh tokens and only uses server-side token hashes', async () => {
    authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValue({
      id: SESSION_1,
      address: '0xabc',
      role: 'profile-1',
      client_type: 'native',
      secret_hash: null,
      refresh_token_hash: 'old-hash',
      user_agent_hash: null,
      signature_domain: null,
      client_origin: null,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });
    authDbMock.rotateNativeSessionRefreshToken.mockImplementation(
      async (params) => ({
        id: params.sessionId,
        address: '0xabc',
        role: 'profile-1',
        client_type: 'native',
        secret_hash: null,
        refresh_token_hash: params.nextRefreshTokenHash,
        user_agent_hash: null,
        signature_domain: null,
        client_origin: null,
        created_at: new Date(),
        last_used_at: params.now,
        expires_at: params.expiresAt,
        revoked_at: null
      })
    );

    const result = await refreshNativeSession({
      address: '0xABC',
      nativeRefreshToken: 'raw-native-refresh-token'
    });

    expect(result?.response).toMatchObject({
      address: '0xabc',
      role: 'profile-1',
      client_type: 'native'
    });
    expect(result?.response.native_refresh_token).toEqual(expect.any(String));
    expect(result?.response.native_refresh_token).not.toBe(
      'raw-native-refresh-token'
    );

    const getCall =
      authDbMock.getActiveNativeSessionByRefreshHash.mock.calls[0];
    expect(getCall[0]).toBe('0xabc');
    expect(getCall[1]).toMatch(/^[a-f0-9]{64}$/);
    expect(getCall[1]).not.toBe('raw-native-refresh-token');

    const [rotateParams] =
      authDbMock.rotateNativeSessionRefreshToken.mock.calls[0];
    expect(rotateParams.sessionId).toBe(SESSION_1);
    expect(rotateParams.previousRefreshTokenHash).toBe(getCall[1]);
    expect(rotateParams.nextRefreshTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(rotateParams.nextRefreshTokenHash).not.toBe(
      result?.response.native_refresh_token
    );
    expect(rotateParams.clientType).toBe('native');
  });

  it('rotates desktop refresh tokens separately from native sessions', async () => {
    authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValue({
      id: SESSION_1,
      address: '0xabc',
      role: 'profile-1',
      client_type: 'desktop',
      secret_hash: null,
      refresh_token_hash: 'old-hash',
      user_agent_hash: null,
      signature_domain: null,
      client_origin: null,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null
    });
    authDbMock.rotateNativeSessionRefreshToken.mockImplementation(
      async (params) => ({
        id: params.sessionId,
        address: '0xabc',
        role: 'profile-1',
        client_type: 'desktop',
        secret_hash: null,
        refresh_token_hash: params.nextRefreshTokenHash,
        user_agent_hash: null,
        signature_domain: null,
        client_origin: null,
        created_at: new Date(),
        last_used_at: params.now,
        expires_at: params.expiresAt,
        revoked_at: null
      })
    );

    const result = await refreshNativeSession({
      address: '0xABC',
      nativeRefreshToken: 'raw-desktop-refresh-token',
      clientType: 'desktop'
    });

    expect(result?.response).toMatchObject({
      address: '0xabc',
      role: 'profile-1',
      client_type: 'desktop'
    });
    expect(authDbMock.getActiveNativeSessionByRefreshHash).toHaveBeenCalledWith(
      '0xabc',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.any(Date),
      'desktop'
    );
    const [rotateParams] =
      authDbMock.rotateNativeSessionRefreshToken.mock.calls[0];
    expect(rotateParams.clientType).toBe('desktop');
  });

  it('creates one-time connection share codes as hashes and redeems them into native sessions', async () => {
    authDbMock.createWalletConnectionShare.mockImplementation(
      async (params) => ({
        id: params.id,
        connection_share_code_hash: params.connectionShareCodeHash,
        address: params.address,
        role: params.role,
        target_client_type: params.targetClientType,
        encrypted_device_setup: params.encryptedDeviceSetup,
        created_at: new Date(),
        expires_at: params.expiresAt,
        consumed_at: null,
        consumed_session_id: null,
        consumed_client_family: null
      })
    );
    authDbMock.consumeWalletConnectionShare.mockResolvedValue({
      id: 'share-1',
      connection_share_code_hash: 'hashed-share',
      encrypted_device_setup: null,
      address: '0xabc',
      role: 'profile-1',
      target_client_type: 'native',
      created_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      consumed_at: new Date(),
      consumed_session_id: null,
      consumed_client_family: null
    });
    authDbMock.createWalletAuthSession.mockImplementation(async (params) => ({
      id: params.id,
      address: params.address,
      role: params.role,
      client_type: params.clientType,
      secret_hash: params.secretHash,
      refresh_token_hash: params.refreshTokenHash,
      user_agent_hash: params.userAgentHash,
      signature_domain: params.signatureDomain,
      client_origin: params.clientOrigin,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: params.expiresAt,
      revoked_at: null
    }));

    const created = await createConnectionShare({
      address: '0xABC',
      role: 'profile-1',
      targetClientType: 'native'
    });

    expect(created).toMatchObject({
      address: '0xabc',
      role: 'profile-1',
      target_client_type: 'native'
    });
    expect(created.connection_share_code).toEqual(expect.any(String));
    expect(created.deep_link_path).toContain('connection_share_code=');
    expect(created.deep_link_path).toContain('address=0xabc');
    expect(created.deep_link_path).not.toContain('token=');
    expect(created.deep_link_path).not.toContain('role=');

    const [storedShare] = authDbMock.createWalletConnectionShare.mock.calls[0];
    expect(storedShare.connectionShareCodeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(storedShare.connectionShareCodeHash).not.toBe(
      created.connection_share_code
    );

    const redeemed = await redeemConnectionShare({
      connectionShareCode: created.connection_share_code,
      targetClientType: 'native',
      userAgent: 'Capacitor'
    });

    expect(redeemed?.response).toMatchObject({
      address: '0xabc',
      role: 'profile-1',
      client_type: 'native'
    });
    expect(redeemed?.response.native_refresh_token).toEqual(expect.any(String));

    const [consumeParams] =
      authDbMock.consumeWalletConnectionShare.mock.calls[0];
    expect(consumeParams.connectionShareCodeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(consumeParams.connectionShareCodeHash).not.toBe(
      created.connection_share_code
    );
    expect(consumeParams.targetClientType).toBe('native');
    // One transaction to create the share, one to redeem it.
    expect(authDbMock.executeNativeQueriesInTransaction).toHaveBeenCalledTimes(
      2
    );
    expect(authDbMock.markWalletConnectionShareSession).toHaveBeenCalledWith(
      'share-1',
      expect.any(String),
      { connection: { id: 'tx' } }
    );
  });

  it('shares encrypted setup from an own-profile role and rejects replay', async () => {
    const ownProfileId = 'cd4f5e6a-9c18-4f03-8ee7-47c5372b7ae1';
    jest
      .mocked(identitiesDb.getProfileIdByWallet)
      .mockResolvedValue(ownProfileId);
    authDbMock.createWalletConnectionShare.mockImplementation(
      async (params) => ({
        id: params.id,
        connection_share_code_hash: params.connectionShareCodeHash,
        address: params.address,
        role: params.role,
        target_client_type: params.targetClientType,
        encrypted_device_setup: params.encryptedDeviceSetup,
        created_at: new Date(),
        expires_at: params.expiresAt,
        consumed_at: null,
        consumed_session_id: null,
        consumed_client_family: null
      })
    );
    authDbMock.consumeWalletConnectionShare.mockResolvedValue({
      id: 'share-1',
      connection_share_code_hash: 'hashed-share',
      encrypted_device_setup: 'v1.encrypted-payload',
      address: '0xabc',
      role: null,
      target_client_type: 'desktop',
      created_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      consumed_at: new Date(),
      consumed_session_id: null,
      consumed_client_family: null
    });
    authDbMock.createWalletAuthSession.mockImplementation(async (params) => ({
      id: params.id,
      address: params.address,
      role: params.role,
      client_type: params.clientType,
      secret_hash: params.secretHash,
      refresh_token_hash: params.refreshTokenHash,
      user_agent_hash: params.userAgentHash,
      signature_domain: params.signatureDomain,
      client_origin: params.clientOrigin,
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: params.expiresAt,
      revoked_at: null
    }));

    const created = await createConnectionShare({
      address: '0xABC',
      role: ownProfileId,
      targetClientType: 'desktop',
      encryptedDeviceSetup: 'v1.encrypted-payload'
    });
    const redeemed = await redeemConnectionShare({
      connectionShareCode: created.connection_share_code,
      targetClientType: 'desktop',
      userAgent: '6529 Desktop'
    });

    expect(created).toMatchObject({
      address: '0xabc',
      role: null,
      target_client_type: 'desktop'
    });
    expect(redeemed?.response.native_refresh_token).toEqual(expect.any(String));
    expect(redeemed?.response.client_type).toBe('desktop');
    expect(redeemed?.response.encrypted_device_setup).toBe(
      'v1.encrypted-payload'
    );
    authDbMock.consumeWalletConnectionShare.mockResolvedValueOnce(null);
    await expect(
      redeemConnectionShare({
        connectionShareCode: created.connection_share_code,
        targetClientType: 'desktop',
        userAgent: '6529 Desktop'
      })
    ).resolves.toBeNull();

    const [storedSession] = authDbMock.createWalletAuthSession.mock.calls[0];
    expect(storedSession.clientType).toBe('desktop');
    const [consumeParams] =
      authDbMock.consumeWalletConnectionShare.mock.calls[0];
    expect(consumeParams.targetClientType).toBe('desktop');
  });

  it('rejects web connection-share targets at the service boundary', async () => {
    await expect(
      createConnectionShare({
        address: '0xABC',
        role: null,
        targetClientType: 'web'
      })
    ).rejects.toThrow('refresh-token clients only');

    await expect(
      redeemConnectionShare({
        connectionShareCode: 'a'.repeat(64),
        targetClientType: 'web',
        userAgent: 'Mozilla/5.0'
      })
    ).rejects.toThrow('refresh-token clients only');
  });

  describe('one live link per wallet, target and kind', () => {
    const originalTtl = {
      code: process.env.AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS,
      setup: process.env.AUTH_CONNECTION_SHARE_SETUP_TTL_SECONDS
    };

    beforeEach(() => {
      delete process.env.AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS;
      delete process.env.AUTH_CONNECTION_SHARE_SETUP_TTL_SECONDS;
      jest
        .mocked(identitiesDb.getProfileIdByWallet)
        .mockResolvedValue('own-profile');
      authDbMock.createWalletConnectionShare.mockImplementation(
        async (params) => ({
          id: params.id,
          connection_share_code_hash: params.connectionShareCodeHash,
          address: params.address,
          role: params.role,
          target_client_type: params.targetClientType,
          encrypted_device_setup: params.encryptedDeviceSetup,
          created_at: new Date(),
          expires_at: params.expiresAt,
          consumed_at: null,
          consumed_session_id: null,
          consumed_client_family: null
        })
      );
    });

    afterAll(() => {
      for (const [name, value] of [
        ['AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS', originalTtl.code],
        ['AUTH_CONNECTION_SHARE_SETUP_TTL_SECONDS', originalTtl.setup]
      ] as const) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });

    function lifetimeSeconds(created: { expires_at: Date }): number {
      return Math.round((created.expires_at.getTime() - Date.now()) / 1000);
    }

    it('retires the previous plain link of the same target before storing a new one', async () => {
      const created = await createConnectionShare({
        address: '0xABC',
        role: null,
        targetClientType: 'native'
      });

      expect(authDbMock.retireLiveWalletConnectionShares).toHaveBeenCalledWith(
        {
          address: '0xabc',
          targetClientType: 'native',
          withDeviceSetup: false,
          now: expect.any(Date)
        },
        { connection: { id: 'tx' } }
      );
      expect(
        authDbMock.retireLiveWalletConnectionShares.mock.invocationCallOrder[0]
      ).toBeLessThan(
        authDbMock.createWalletConnectionShare.mock.invocationCallOrder[0]
      );
      expect(lifetimeSeconds(created)).toBe(300);
    });

    it('retires only device-setup links when a device-setup link is created, and gives it 120 seconds', async () => {
      const created = await createConnectionShare({
        address: '0xABC',
        role: null,
        targetClientType: 'desktop',
        encryptedDeviceSetup: 'v1.ciphertext'
      });

      expect(authDbMock.retireLiveWalletConnectionShares).toHaveBeenCalledWith(
        {
          address: '0xabc',
          targetClientType: 'desktop',
          withDeviceSetup: true,
          now: expect.any(Date)
        },
        { connection: { id: 'tx' } }
      );
      expect(lifetimeSeconds(created)).toBe(120);
    });

    it('uses the configured setup lifetime but never more than the plain lifetime', async () => {
      process.env.AUTH_CONNECTION_SHARE_SETUP_TTL_SECONDS = '90';
      const configured = await createConnectionShare({
        address: '0xABC',
        role: null,
        targetClientType: 'native',
        encryptedDeviceSetup: 'v1.ciphertext'
      });
      process.env.AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS = '60';
      const capped = await createConnectionShare({
        address: '0xABC',
        role: null,
        targetClientType: 'native',
        encryptedDeviceSetup: 'v1.ciphertext'
      });
      process.env.AUTH_CONNECTION_SHARE_SETUP_TTL_SECONDS = '0';
      process.env.AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS = '600';
      const invalid = await createConnectionShare({
        address: '0xABC',
        role: null,
        targetClientType: 'native',
        encryptedDeviceSetup: 'v1.ciphertext'
      });

      expect(lifetimeSeconds(configured)).toBe(90);
      expect(lifetimeSeconds(capped)).toBe(60);
      expect(lifetimeSeconds(invalid)).toBe(120);
    });

    it('retires and creates in one transaction, so a failed create leaves the previous link live', async () => {
      const transactionConnection = { connection: { id: 'create-tx' } };
      const transactions: Array<'committed' | 'rolled back'> = [];
      authDbMock.executeNativeQueriesInTransaction.mockImplementationOnce(
        async (fn: any) => {
          try {
            const result = await fn(transactionConnection);
            transactions.push('committed');
            return result;
          } catch (error) {
            transactions.push('rolled back');
            throw error;
          }
        }
      );
      authDbMock.createWalletConnectionShare.mockRejectedValueOnce(
        new Error('insert failed')
      );

      await expect(
        createConnectionShare({
          address: '0xABC',
          role: null,
          targetClientType: 'native'
        })
      ).rejects.toThrow('insert failed');

      expect(transactions).toEqual(['rolled back']);
      expect(authDbMock.retireLiveWalletConnectionShares).toHaveBeenCalledWith(
        expect.objectContaining({ address: '0xabc' }),
        transactionConnection
      );
      expect(authDbMock.createWalletConnectionShare).toHaveBeenCalledWith(
        expect.objectContaining({ address: '0xabc' }),
        transactionConnection
      );
      // Not a deadlock: no second attempt.
      expect(
        authDbMock.executeNativeQueriesInTransaction
      ).toHaveBeenCalledTimes(1);
    });

    describe('when two creates deadlock', () => {
      const deadlock = () =>
        Object.assign(
          new Error('Deadlock found when trying to get lock; try restarting'),
          { code: 'ER_LOCK_DEADLOCK', errno: 1213 }
        );

      it('runs the create once more and returns the code it committed', async () => {
        authDbMock.createWalletConnectionShare.mockRejectedValueOnce(
          deadlock()
        );

        const created = await createConnectionShare({
          address: '0xABC',
          role: null,
          targetClientType: 'native'
        });

        expect(
          authDbMock.executeNativeQueriesInTransaction
        ).toHaveBeenCalledTimes(2);
        expect(
          authDbMock.retireLiveWalletConnectionShares
        ).toHaveBeenCalledTimes(2);
        const [[firstAttempt], [committed]] =
          authDbMock.createWalletConnectionShare.mock.calls;
        expect(committed.connectionShareCodeHash).toBe(
          hashSecret(created.connection_share_code)
        );
        expect(committed.id).toBe(firstAttempt.id);
        expect(created.expires_at).toEqual(committed.expiresAt);
      });

      it('gives up after a second deadlock with the same error as before', async () => {
        authDbMock.createWalletConnectionShare
          .mockRejectedValueOnce(deadlock())
          .mockRejectedValueOnce(deadlock());

        await expect(
          createConnectionShare({
            address: '0xABC',
            role: null,
            targetClientType: 'native'
          })
        ).rejects.toMatchObject({ code: 'ER_LOCK_DEADLOCK' });
        expect(
          authDbMock.executeNativeQueriesInTransaction
        ).toHaveBeenCalledTimes(2);
      });
    });

    it.each([
      ['unset', undefined, 300],
      ['in range', '600', 600],
      ['below the minimum', '30', 60],
      ['zero', '0', 60],
      ['above the maximum', '7200', 3600],
      ['negative', '-5', 300],
      ['fractional', '1.5', 300],
      ['not a number', 'five minutes', 300],
      ['blank', '  ', 300]
    ])(
      'clamps a plain link lifetime that is %s',
      async (_label, configured, expectedSeconds) => {
        if (configured === undefined) {
          delete process.env.AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS;
        } else {
          process.env.AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS = configured;
        }

        const created = await createConnectionShare({
          address: '0xABC',
          role: null,
          targetClientType: 'native'
        });

        expect(lifetimeSeconds(created)).toBe(expectedSeconds);
      }
    );

    it('keeps setup links within the clamped plain link lifetime', async () => {
      process.env.AUTH_CONNECTION_SHARE_CODE_TTL_SECONDS = '10';

      const created = await createConnectionShare({
        address: '0xABC',
        role: null,
        targetClientType: 'native',
        encryptedDeviceSetup: 'v1.ciphertext'
      });

      expect(lifetimeSeconds(created)).toBe(60);
    });

    it('records the coarse client family of the redeeming client, never its user agent', async () => {
      authDbMock.consumeWalletConnectionShare.mockResolvedValueOnce(null);

      await redeemConnectionShare({
        connectionShareCode: 'a'.repeat(64),
        targetClientType: 'desktop',
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/124.0 Electron/30.0.0 Safari/537.36'
      });

      const [consumeParams] =
        authDbMock.consumeWalletConnectionShare.mock.calls[0];
      expect(consumeParams.clientFamily).toBe('desktop');
    });
  });

  describe('stored proxy role re-check', () => {
    function nativeSession(role: string | null) {
      return {
        id: SESSION_1,
        address: '0xabc',
        role,
        client_type: 'native' as const,
        secret_hash: null,
        refresh_token_hash: 'old-hash',
        user_agent_hash: null,
        signature_domain: null,
        client_origin: null,
        created_at: new Date(),
        last_used_at: new Date(),
        expires_at: new Date(Date.now() + 60_000),
        revoked_at: null
      };
    }

    function mockNativeRotation(role: string | null) {
      authDbMock.getActiveNativeSessionByRefreshHash.mockResolvedValue(
        nativeSession(role)
      );
      authDbMock.rotateNativeSessionRefreshToken.mockImplementation(
        async (params) => ({
          ...nativeSession(role),
          refresh_token_hash: params.nextRefreshTokenHash,
          last_used_at: params.now,
          expires_at: params.expiresAt
        })
      );
    }

    it('allows no role and the own profile role without a proxy lookup', async () => {
      await expect(
        assertSessionRoleStillGranted('0xabc', null)
      ).resolves.toBeUndefined();
      await expect(
        assertSessionRoleStillGranted('0xabc', 'profile-1')
      ).resolves.toBeUndefined();
      expect(
        profileProxyApiService.hasAnyActiveProxyAction
      ).not.toHaveBeenCalled();
    });

    it('allows a proxy role while the grantor has an active action', async () => {
      await expect(
        assertSessionRoleStillGranted('0xABC', 'grantor-profile')
      ).resolves.toBeUndefined();
      expect(
        profileProxyApiService.hasAnyActiveProxyAction
      ).toHaveBeenCalledWith({
        granted_by_profile_id: 'grantor-profile',
        granted_to_profile_id: 'profile-1'
      });
    });

    it('rejects a proxy role without active actions', async () => {
      jest
        .mocked(profileProxyApiService.hasAnyActiveProxyAction)
        .mockResolvedValue(false);
      await expect(
        assertSessionRoleStillGranted('0xabc', 'grantor-profile')
      ).rejects.toThrow('no active proxy actions');
    });

    it('rejects a role for a wallet without a profile', async () => {
      jest.mocked(identitiesDb.getProfileIdByWallet).mockResolvedValue(null);
      await expect(
        assertSessionRoleStillGranted('0xabc', 'grantor-profile')
      ).rejects.toThrow('no active proxy actions');
      expect(
        profileProxyApiService.hasAnyActiveProxyAction
      ).not.toHaveBeenCalled();
    });

    it('fails native refresh for a proxy role without active actions', async () => {
      jest
        .mocked(profileProxyApiService.hasAnyActiveProxyAction)
        .mockResolvedValue(false);
      mockNativeRotation('grantor-profile');

      await expect(
        refreshNativeSession({
          address: '0xABC',
          nativeRefreshToken: 'raw-native-refresh-token'
        })
      ).rejects.toThrow('no active proxy actions');
    });

    it('refreshes native sessions for a proxy role with an active action', async () => {
      mockNativeRotation('grantor-profile');

      const result = await refreshNativeSession({
        address: '0xABC',
        nativeRefreshToken: 'raw-native-refresh-token'
      });

      expect(result?.response.role).toBe('grantor-profile');
    });

    it('fails web refresh for a proxy role without active actions before rotating', async () => {
      jest
        .mocked(profileProxyApiService.hasAnyActiveProxyAction)
        .mockResolvedValue(false);
      authDbMock.getActiveWebSessionBySecretHash.mockResolvedValue(
        webSession({
          id: SESSION_A,
          address: '0xabc',
          role: 'grantor-profile'
        })
      );

      await expect(
        refreshWebSession({
          cookie: { sessionId: SESSION_A, secret: 'secret-a' },
          expectedAddress: '0xabc',
          requestOrigin: 'https://6529.io',
          apiHost: 'api.6529.io'
        })
      ).rejects.toThrow('no active proxy actions');
      expect(authDbMock.rotateWebSessionSecret).not.toHaveBeenCalled();
    });
  });
});

it('rejects sharing device keys from a proxy session', async () => {
  jest
    .mocked(identitiesDb.getProfileIdByWallet)
    .mockResolvedValue('cd4f5e6a-9c18-4f03-8ee7-47c5372b7ae1');
  await expect(
    createConnectionShare({
      address: '0xabc',
      role: 'e1fbe728-a414-4f60-92f8-05c328db75af',
      targetClientType: 'native',
      encryptedDeviceSetup: 'v1.ciphertext'
    })
  ).rejects.toThrow('proxy');
});
