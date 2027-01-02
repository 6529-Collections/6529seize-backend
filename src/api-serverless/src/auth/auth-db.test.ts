import { DbPoolName } from '@/db-query.options';
import { SqlExecutor } from '@/sql-executor';
import { AuthDb } from './auth.db';

function createExecutor() {
  const execute = jest.fn().mockResolvedValue({ affectedRows: 1 });
  const oneOrNull = jest.fn();
  const executor = {
    execute,
    oneOrNull,
    executeNativeQueriesInTransaction: jest.fn(),
    getAffectedRows: jest.fn((result) => result?.affectedRows ?? 0)
  } as unknown as jest.Mocked<SqlExecutor>;
  const authDb = new AuthDb(() => executor);
  return { authDb, execute, oneOrNull };
}

describe('AuthDb', () => {
  it('checks revocation and expiry by primary key on the writer without fetching secrets', async () => {
    const { authDb, oneOrNull } = createExecutor();
    oneOrNull.mockResolvedValue(null);
    await expect(authDb.getActiveAccessSession('sid')).resolves.toBeNull();
    const [sql, params, options] = oneOrNull.mock.calls[0];
    expect(sql).toContain(
      'select address, role, client_type, signature_format'
    );
    expect(sql).toContain(
      'where id = :id and revoked_at is null and expires_at > utc_timestamp(3)'
    );
    expect(params).toEqual({ id: 'sid' });
    expect(options).toEqual({ forcePool: DbPoolName.WRITE });
  });

  it.each([
    [false, 'encrypted_device_setup is null'],
    [true, 'encrypted_device_setup is not null']
  ])(
    'retires only live shares of the same wallet, target and kind (setup %p)',
    async (withDeviceSetup, kindClause) => {
      const { authDb, execute } = createExecutor();
      const now = new Date();

      await expect(
        authDb.retireLiveWalletConnectionShares({
          address: '0xabc',
          targetClientType: 'native',
          withDeviceSetup,
          now
        })
      ).resolves.toBe(1);

      const [sql, params] = execute.mock.calls[0];
      const normalized = String(sql).split(/\s+/).join(' ');
      expect(normalized).toContain('set consumed_at = :now');
      expect(normalized).toContain('where address = :address');
      expect(normalized).toContain(
        'and target_client_type = :targetClientType'
      );
      expect(normalized).toContain(`and ${kindClause} and consumed_at is null`);
      expect(normalized).toContain('and expires_at > :now');
      expect(normalized).not.toContain('consumed_session_id');
      expect(params).toEqual({
        address: '0xabc',
        targetClientType: 'native',
        now
      });
    }
  );

  it('records the redeeming client family with the consumption', async () => {
    const { authDb, execute, oneOrNull } = createExecutor();
    oneOrNull.mockResolvedValueOnce({ id: 'share-1' });
    const now = new Date();

    await authDb.consumeWalletConnectionShare({
      connectionShareCodeHash: 'share-hash',
      targetClientType: 'native',
      now,
      clientFamily: 'browser'
    });
    await authDb.consumeWalletConnectionShare({
      connectionShareCodeHash: 'share-hash',
      targetClientType: 'native',
      now
    });

    expect(execute.mock.calls[0][0]).toContain(
      'consumed_client_family = :clientFamily'
    );
    expect(execute.mock.calls[0][1]).toEqual(
      expect.objectContaining({ clientFamily: 'browser' })
    );
    expect(execute.mock.calls[1][1]).toEqual(
      expect.objectContaining({ clientFamily: null })
    );
  });

  it('deletes only the legacy refresh token row of the given wallet', async () => {
    const { authDb, execute } = createExecutor();

    await authDb.deleteLegacyRefreshTokenForAddress('0xabc');

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      'delete from refresh_tokens where address = :address',
      { address: '0xabc' }
    );
  });

  it('reads newly written wallet auth sessions from the write pool', async () => {
    const { authDb, oneOrNull } = createExecutor();
    const session = {
      id: 'session-1',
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
      expires_at: new Date(),
      revoked_at: null
    };
    oneOrNull.mockResolvedValueOnce(session);

    await authDb.createWalletAuthSession({
      id: 'session-1',
      address: '0xabc',
      role: null,
      clientType: 'web',
      secretHash: 'secret-hash',
      refreshTokenHash: null,
      userAgentHash: null,
      signatureDomain: '6529.io',
      clientOrigin: 'https://6529.io',
      expiresAt: new Date()
    });

    expect(oneOrNull).toHaveBeenCalledWith(
      expect.stringContaining('wallet_auth_sessions'),
      { id: 'session-1' },
      { forcePool: DbPoolName.WRITE }
    );
  });

  it('keeps transaction-wrapped wallet auth session read-backs on the transaction connection', async () => {
    const { authDb, oneOrNull } = createExecutor();
    const connection = { connection: { id: 'tx' } };
    oneOrNull.mockResolvedValueOnce({
      id: 'session-1',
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
      expires_at: new Date(),
      revoked_at: null
    });

    await authDb.createWalletAuthSession(
      {
        id: 'session-1',
        address: '0xabc',
        role: null,
        clientType: 'native',
        secretHash: null,
        refreshTokenHash: 'refresh-hash',
        userAgentHash: null,
        signatureDomain: null,
        clientOrigin: null,
        expiresAt: new Date()
      },
      connection
    );

    expect(oneOrNull).toHaveBeenCalledWith(
      expect.stringContaining('wallet_auth_sessions'),
      { id: 'session-1' },
      { wrappedConnection: connection }
    );
  });

  it('filters refresh-token wallet auth sessions by the requested client type', async () => {
    const { authDb, execute, oneOrNull } = createExecutor();
    const now = new Date();
    oneOrNull.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'session-1',
      address: '0xabc',
      role: null,
      client_type: 'desktop',
      secret_hash: null,
      refresh_token_hash: 'new-hash',
      user_agent_hash: null,
      signature_domain: null,
      client_origin: null,
      created_at: new Date(),
      last_used_at: now,
      expires_at: now,
      revoked_at: null
    });

    await authDb.getActiveNativeSessionByRefreshHash(
      '0xabc',
      'refresh-hash',
      now,
      'desktop'
    );

    expect(oneOrNull).toHaveBeenCalledWith(
      expect.stringContaining('client_type = :clientType'),
      {
        address: '0xabc',
        refreshTokenHash: 'refresh-hash',
        now,
        clientType: 'desktop'
      },
      { forcePool: DbPoolName.WRITE }
    );

    await authDb.rotateNativeSessionRefreshToken({
      sessionId: 'session-1',
      previousRefreshTokenHash: 'old-hash',
      nextRefreshTokenHash: 'new-hash',
      expiresAt: now,
      now,
      clientType: 'desktop'
    });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('client_type = :clientType'),
      expect.objectContaining({
        sessionId: 'session-1',
        clientType: 'desktop'
      })
    );
  });

  it('reads rotating session credentials from the authoritative write pool', async () => {
    const { authDb, oneOrNull } = createExecutor();
    const now = new Date();
    oneOrNull.mockResolvedValue(null);

    await authDb.getActiveWebSessionBySecretHash(
      'session-1',
      'secret-hash',
      now
    );
    await authDb.getActiveWebSessionById('session-1', now);
    await authDb.getActiveNativeSessionByRefreshHash(
      '0xabc',
      'refresh-hash',
      now
    );

    expect(oneOrNull).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('secret_hash = :secretHash'),
      expect.objectContaining({ id: 'session-1', secretHash: 'secret-hash' }),
      { forcePool: DbPoolName.WRITE }
    );
    expect(oneOrNull).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('where id = :id'),
      expect.objectContaining({ id: 'session-1' }),
      { forcePool: DbPoolName.WRITE }
    );
    expect(oneOrNull).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('refresh_token_hash = :refreshTokenHash'),
      expect.objectContaining({ refreshTokenHash: 'refresh-hash' }),
      { forcePool: DbPoolName.WRITE }
    );
  });

  it('reads newly written connection shares from the write pool', async () => {
    const { authDb, oneOrNull, execute } = createExecutor();
    oneOrNull.mockResolvedValueOnce({
      id: 'share-1',
      connection_share_code_hash: 'share-hash',
      address: '0xabc',
      role: null,
      target_client_type: 'native',
      created_at: new Date(),
      expires_at: new Date(),
      consumed_at: null,
      consumed_session_id: null,
      consumed_client_family: null
    });

    await authDb.createWalletConnectionShare({
      id: 'share-1',
      connectionShareCodeHash: 'share-hash',
      encryptedDeviceSetup: 'v1.encrypted-payload',
      address: '0xabc',
      role: null,
      targetClientType: 'native',
      expiresAt: new Date()
    });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('encrypted_device_setup'),
      expect.objectContaining({ encryptedDeviceSetup: 'v1.encrypted-payload' }),
      { forcePool: DbPoolName.WRITE }
    );
    expect(oneOrNull).toHaveBeenCalledWith(
      expect.stringContaining('wallet_connection_shares'),
      { id: 'share-1' },
      { forcePool: DbPoolName.WRITE }
    );
  });

  it('retires and creates connection shares on a given transaction connection', async () => {
    const { authDb, oneOrNull, execute } = createExecutor();
    oneOrNull.mockResolvedValueOnce({ id: 'share-1' });
    const connection = { connection: { id: 'tx' } } as any;
    const now = new Date();

    await authDb.retireLiveWalletConnectionShares(
      {
        address: '0xabc',
        targetClientType: 'native',
        withDeviceSetup: false,
        now
      },
      connection
    );
    await authDb.createWalletConnectionShare(
      {
        id: 'share-1',
        connectionShareCodeHash: 'share-hash',
        encryptedDeviceSetup: null,
        address: '0xabc',
        role: null,
        targetClientType: 'native',
        expiresAt: now
      },
      connection
    );

    expect(execute.mock.calls.map(([, , options]) => options)).toEqual([
      { wrappedConnection: connection },
      { wrappedConnection: connection }
    ]);
    expect(oneOrNull).toHaveBeenCalledWith(
      expect.stringContaining('wallet_connection_shares'),
      { id: 'share-1' },
      { wrappedConnection: connection }
    );
  });
});
