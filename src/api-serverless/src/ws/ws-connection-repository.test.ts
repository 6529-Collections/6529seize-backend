import {
  DROP_VOTER_STATE_TABLE,
  IDENTITIES_TABLE,
  TDH_NFT_TABLE,
  WAVE_VOTING_CREDIT_NFTS_TABLE,
  WAVES_TABLE,
  WS_CONNECTIONS_TABLE,
  WS_NOTIFICATION_SUBSCRIPTIONS_TABLE
} from '@/constants';
import { WaveCreditScope, WaveCreditType } from '@/entities/IWave';
import { CustomApiCompliantException } from '@/exceptions';
import { Logger } from '@/logging';
import {
  resetClientVersionColumnWarningForTests,
  WsConnectionRepository
} from './ws-connection.repository';
import { WsConnectionPurpose } from '@/entities/IWSConnection';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import { ANON_USER_ID } from './ws';

describe('WsConnectionRepository', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([0, 1, false, true, undefined])(
    'normalizes raw MySQL capability %s',
    async (value) => {
      const oneOrNull = jest
        .fn()
        .mockResolvedValue({ connection_id: 'c', durable_updates: value });
      const repo = new WsConnectionRepository(
        () => ({ oneOrNull }) as never,
        {} as never
      );
      expect(await repo.getByConnectionId('c', {})).toMatchObject({
        durable_updates: Number(value) === 1
      });
    }
  );

  it('filters a deduplicated connection audience by capability on the caller transaction', async () => {
    const execute = jest.fn().mockResolvedValue([{ connection_id: 'capable' }]);
    const repo = new WsConnectionRepository(
      () => ({ execute }) as never,
      {} as never
    );
    const connection = { connection: {} };
    expect(
      await repo.filterConnectionIdsByDeliveryMode(
        ['capable', 'legacy', 'capable'],
        true,
        { connection }
      )
    ).toEqual(['capable']);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('durable_updates = :durable'),
      { connectionIds: ['capable', 'legacy'], durable: true },
      { wrappedConnection: connection }
    );
    execute.mockClear();
    expect(await repo.filterConnectionIdsByDeliveryMode([], false)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps the capability immutable across reauthentication and subscription changes', async () => {
    const execute = jest.fn().mockResolvedValue([{ connection_id: 'c' }]);
    const oneOrNull = jest.fn().mockResolvedValue({ connection_id: 'c' });
    const repo = new WsConnectionRepository(
      () => ({ execute, oneOrNull }) as never,
      {} as never
    );
    await repo.updateIdentityForConnection(
      { connectionId: 'c', identityId: 'p', jwtExpiry: 2000000000 },
      [],
      { connection: { connection: {} } }
    );
    const [sql] = execute.mock.calls.find(([query]) =>
      query.includes('set identity_id')
    )!;
    expect(sql).not.toContain('durable_updates');
  });

  it('rechecks queued resource access with parent-wave visibility and parameterized current groups', async () => {
    const oneOrNull = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'attachment' });
    const eligible = jest.fn().mockResolvedValue(['current-group']);
    const repo = new WsConnectionRepository(() => ({ oneOrNull }) as never, {
      getGroupsUserIsEligibleFor: eligible
    } as never);
    await expect(
      repo.canIdentityReadQueuedResource('profile', { waveId: 'wave' })
    ).resolves.toBe(false);
    expect(oneOrNull.mock.calls[0][0]).toContain(
      'access_parent.parent_wave_id is null'
    );
    expect(oneOrNull.mock.calls[0][1]).toEqual({
      waveId: 'wave',
      eligibleGroupIds: ['current-group']
    });
    await expect(
      repo.canIdentityReadQueuedResource('profile', {
        attachmentId: 'attachment'
      })
    ).resolves.toBe(true);
    expect(oneOrNull.mock.calls[1][0]).toContain(
      'a.owner_profile_id = :identityId'
    );
    expect(oneOrNull.mock.calls[1][0]).toContain('da.attachment_id = a.id');
    expect(eligible).toHaveBeenCalledWith('profile');
  });

  it.each([false, true])(
    'intersects live parent and child websocket recipients (system=%s)',
    async (system) => {
      const oneOrNull = jest.fn().mockResolvedValue({
        visibility_group_id: 'child',
        parent_wave_id: 'parent',
        parent_id: 'parent',
        parent_parent_id: null,
        parent_group_id: 'parent-group'
      });
      const execute = jest
        .fn()
        .mockResolvedValueOnce([
          { connection_id: 'child-only', profile_id: 'a', wave_id: 'wave' },
          { connection_id: 'both', profile_id: 'b', wave_id: 'wave' }
        ])
        .mockResolvedValueOnce([
          { connection_id: 'both', profile_id: 'b', wave_id: 'wave' },
          { connection_id: 'parent-only', profile_id: 'c', wave_id: 'wave' }
        ]);
      const groupQuery = jest.fn().mockResolvedValue({ sql: '', params: {} });
      const repo = new WsConnectionRepository(
        () => ({ oneOrNull, execute }) as never,
        {
          getSqlAndParamsByGroupId: groupQuery,
          getSqlAndParamsByGroupIdForSystemBroadcast: groupQuery
        } as never
      );
      const method = system
        ? repo.getCurrentlyOnlineCommunityMemberConnectionIdsForSystemBroadcast.bind(
            repo
          )
        : repo.getCurrentlyOnlineCommunityMemberConnectionIds.bind(repo);
      await expect(
        method({ waveId: 'wave', groupId: null }, {})
      ).resolves.toEqual([
        { connectionId: 'both', profileId: 'b', wave_id: 'wave' }
      ]);
      expect(groupQuery.mock.calls.map((call) => call[0])).toEqual([
        'child',
        'parent-group'
      ]);
    }
  );

  it.each([
    null,
    { visibility_group_id: null, parent_wave_id: 'missing', parent_id: null },
    {
      visibility_group_id: null,
      parent_wave_id: 'parent',
      parent_id: 'parent',
      parent_parent_id: 'grandparent'
    }
  ])(
    'does not broadcast missing or invalid parent chains: %s',
    async (wave) => {
      const execute = jest.fn();
      const repo = new WsConnectionRepository(
        () =>
          ({ oneOrNull: jest.fn().mockResolvedValue(wave), execute }) as never,
        {} as never
      );
      await expect(
        repo.getCurrentlyOnlineCommunityMemberConnectionIds(
          { waveId: 'wave', groupId: null },
          {}
        )
      ).resolves.toEqual([]);
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it('replaces the notification identities owned by a connection', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ connection_id: 'connection-1' }])
      .mockResolvedValue([]);
    const transactionConnection = { connection: {} };
    const executeNativeQueriesInTransaction = jest.fn(async (callback) =>
      callback(transactionConnection)
    );
    const repo = new WsConnectionRepository(
      () => ({ execute, executeNativeQueriesInTransaction }) as any,
      {} as any
    );

    await repo.replaceNotificationSubscriptions(
      'connection-1',
      [
        { identityId: 'profile-1', jwtExpiry: 123 },
        { identityId: 'profile-2', jwtExpiry: 456 }
      ],
      {}
    );

    expect(executeNativeQueriesInTransaction).toHaveBeenCalledTimes(1);
    expect(executeNativeQueriesInTransaction).toHaveBeenCalledWith(
      expect.any(Function),
      { isolationLevel: 'READ COMMITTED' }
    );
    expect(execute).toHaveBeenCalledTimes(4);
    expect(execute.mock.calls[0][0]).toContain('for share');
    expect(execute.mock.calls[1][0]).toContain(
      'order by identity_id for update'
    );
    expect(execute.mock.calls[1][2]).toEqual({
      wrappedConnection: transactionConnection,
      bindInvocationContext: true
    });
    expect(execute.mock.calls[2][0]).toContain(
      `delete from ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}`
    );
    expect(execute.mock.calls[2][2]).toEqual({
      wrappedConnection: transactionConnection,
      bindInvocationContext: true
    });
    expect(execute.mock.calls[3][0]).toContain(
      `insert into ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}`
    );
    expect(execute.mock.calls[3][0]).toContain(
      '(:connectionId, :identityId0, :jwtExpiry0), (:connectionId, :identityId1, :jwtExpiry1)'
    );
    expect(execute.mock.calls[3][1]).toEqual({
      connectionId: 'connection-1',
      identityId0: 'profile-1',
      jwtExpiry0: 123,
      identityId1: 'profile-2',
      jwtExpiry1: 456
    });
    expect(execute.mock.calls[3][2]).toEqual({
      wrappedConnection: transactionConnection,
      bindInvocationContext: true
    });
  });

  it('refuses suspended notification profiles before writing', async () => {
    const execute = jest.fn().mockResolvedValue([{ status: 'SUSPENDED' }]);
    const repo = new WsConnectionRepository(
      () =>
        ({
          execute,
          executeNativeQueriesInTransaction: jest.fn(async (callback) =>
            callback({ connection: {} })
          )
        }) as never,
      {} as never
    );
    await expect(
      repo.replaceNotificationSubscriptions(
        'socket',
        [{ identityId: 'blocked', jwtExpiry: 123 }],
        {}
      )
    ).rejects.toThrow('Account suspended');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  describe('typing-purpose sockets (0.12a)', () => {
    const purposeFilter = "(ws.purpose is null or ws.purpose <> 'TYPING')";

    it('ignores SET_OPEN_WAVE until the open_wave_id column exists, and rethrows other errors', async () => {
      const missing = Object.assign(new Error('Unknown column open_wave_id'), {
        code: 'ER_BAD_FIELD_ERROR'
      });
      const execute = jest
        .fn()
        .mockRejectedValueOnce(missing)
        .mockRejectedValueOnce(
          Object.assign(new Error('lock'), { code: 'ER_LOCK_WAIT_TIMEOUT' })
        )
        .mockResolvedValue([]);
      const repo = new WsConnectionRepository(
        () => ({ execute }) as any,
        {} as any
      );
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      await expect(
        repo.updateOpenWaveId({ connectionId: 'c1', waveId: 'w1' }, {})
      ).resolves.toBeUndefined();
      await expect(
        repo.updateOpenWaveId({ connectionId: 'c1', waveId: 'w1' }, {})
      ).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
      await repo.updateOpenWaveId({ connectionId: 'c1', waveId: null }, {});
      expect(execute.mock.calls[2]).toEqual([
        `update ${WS_CONNECTIONS_TABLE} set open_wave_id = :waveId where connection_id = :connectionId`,
        { connectionId: 'c1', waveId: null },
        { wrappedConnection: undefined }
      ]);
      warn.mockRestore();
    });

    it('inserts the purpose column only for sockets that declare one', async () => {
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new WsConnectionRepository(
        () =>
          ({
            execute,
            executeNativeQueriesInTransaction: jest.fn(async (callback) =>
              callback({ connection: {} })
            )
          }) as any,
        {} as any
      );
      const base = {
        identity_id: 'profile-1',
        jwt_expiry: 123,
        wave_id: null
      };

      await repo.save(
        { ...base, connection_id: 'legacy', purpose: null },
        [],
        {}
      );
      await repo.save(
        {
          ...base,
          connection_id: 'typing',
          purpose: WsConnectionPurpose.TYPING
        },
        [],
        {}
      );

      const inserts = execute.mock.calls
        .map(([sql, params]) => ({ sql: String(sql), params }))
        .filter(({ sql }) =>
          sql.startsWith(`insert into ${WS_CONNECTIONS_TABLE}`)
        );
      expect(inserts).toHaveLength(2);
      expect(inserts[0].sql).not.toContain('purpose');
      expect(inserts[1].sql).toContain(
        '(connection_id, jwt_expiry, identity_id, durable_updates, purpose)'
      );
      expect(inserts[1].params).toMatchObject({
        connection_id: 'typing',
        purpose: WsConnectionPurpose.TYPING
      });
    });

    it('never fails a connect when the client_version column is missing', async () => {
      resetClientVersionColumnWarningForTests();
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const missingColumn = Object.assign(
        new Error(
          "ER_BAD_FIELD_ERROR: Unknown column 'client_version' in 'field list'"
        ),
        { code: 'ER_BAD_FIELD_ERROR' }
      );
      const execute = jest.fn(async (sql: string) => {
        if (String(sql).includes('client_version')) throw missingColumn;
        return [];
      });
      const repo = new WsConnectionRepository(
        () =>
          ({
            execute,
            executeNativeQueriesInTransaction: jest.fn(async (callback) =>
              callback({ connection: {} })
            )
          }) as any,
        {} as any
      );
      const connect = (connectionId: string) =>
        repo.save(
          {
            identity_id: 'profile-1',
            jwt_expiry: 123,
            wave_id: null,
            connection_id: connectionId,
            purpose: null,
            client_version: 'abc1234'
          },
          [],
          {}
        );

      await expect(connect('first')).resolves.toBeUndefined();
      await expect(connect('second')).resolves.toBeUndefined();

      const inserts = execute.mock.calls
        .map(([sql]) => String(sql))
        .filter((sql) => sql.startsWith(`insert into ${WS_CONNECTIONS_TABLE}`));
      // Each connect tried with the build, then registered without it.
      expect(inserts).toEqual([
        expect.stringContaining('client_version'),
        `insert into ${WS_CONNECTIONS_TABLE} (connection_id, jwt_expiry, identity_id, durable_updates) values (:connection_id, :jwt_expiry, :identity_id, :durable_updates)`,
        expect.stringContaining('client_version'),
        `insert into ${WS_CONNECTIONS_TABLE} (connection_id, jwt_expiry, identity_id, durable_updates) values (:connection_id, :jwt_expiry, :identity_id, :durable_updates)`
      ]);
      // Logged once, not per connect.
      expect(
        warn.mock.calls.filter(([message]) =>
          String(message).includes('client_version is missing')
        )
      ).toHaveLength(1);
      warn.mockRestore();
    });

    it('still fails a connect on any other insert error', async () => {
      const execute = jest.fn(async (sql: string) => {
        if (String(sql).startsWith(`insert into ${WS_CONNECTIONS_TABLE}`)) {
          throw Object.assign(new Error('ER_DUP_ENTRY'), {
            code: 'ER_DUP_ENTRY'
          });
        }
        return [];
      });
      const repo = new WsConnectionRepository(
        () =>
          ({
            execute,
            executeNativeQueriesInTransaction: jest.fn(async (callback) =>
              callback({ connection: {} })
            )
          }) as any,
        {} as any
      );

      await expect(
        repo.save(
          {
            identity_id: 'profile-1',
            jwt_expiry: 123,
            wave_id: null,
            connection_id: 'dup',
            purpose: null,
            client_version: 'abc1234'
          },
          [],
          {}
        )
      ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    });

    it('inserts client_version only for sockets that declare a build', async () => {
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new WsConnectionRepository(
        () =>
          ({
            execute,
            executeNativeQueriesInTransaction: jest.fn(async (callback) =>
              callback({ connection: {} })
            )
          }) as any,
        {} as any
      );
      await repo.save(
        {
          identity_id: 'profile-1',
          jwt_expiry: 123,
          wave_id: null,
          connection_id: 'versioned',
          purpose: WsConnectionPurpose.TYPING,
          client_version: 'abc1234'
        },
        [],
        {}
      );

      const [insert] = execute.mock.calls.filter(([sql]) =>
        String(sql).startsWith(`insert into ${WS_CONNECTIONS_TABLE}`)
      );
      expect(insert[0]).toContain(
        '(connection_id, jwt_expiry, identity_id, durable_updates, purpose, client_version) values (:connection_id, :jwt_expiry, :identity_id, :durable_updates, :purpose, :client_version)'
      );
      expect(insert[1]).toMatchObject({ client_version: 'abc1234' });
    });

    it.each([false, true])(
      'limits anonymous sockets of a public wave audience to the wave they subscribed to or opened (system=%s)',
      async (system) => {
        const oneOrNull = jest.fn().mockResolvedValue({
          visibility_group_id: null,
          parent_wave_id: null,
          parent_id: null,
          parent_parent_id: null,
          parent_group_id: null
        });
        const execute = jest.fn().mockResolvedValue([]);
        const repo = new WsConnectionRepository(
          () => ({ oneOrNull, execute }) as never,
          {} as never
        );
        const method = system
          ? repo.getCurrentlyOnlineCommunityMemberConnectionIdsForSystemBroadcast.bind(
              repo
            )
          : repo.getCurrentlyOnlineCommunityMemberConnectionIds.bind(repo);

        await method({ waveId: 'wave', groupId: null }, {});

        const [sql, params] = execute.mock.calls[0];
        expect(String(sql).replace(/\s+/g, ' ')).toContain(
          'and (ws.identity_id <> :anonymousIdentityId or ws.wave_id = :waveId or ws.open_wave_id = :waveId)'
        );
        expect(params).toEqual({
          waveId: 'wave',
          anonymousIdentityId: ANON_USER_ID
        });
      }
    );

    it.each([false, true])(
      'leaves typing sockets out of wave audiences unless asked (system=%s)',
      async (system) => {
        const oneOrNull = jest.fn().mockResolvedValue({
          visibility_group_id: null,
          parent_wave_id: null,
          parent_id: null,
          parent_parent_id: null,
          parent_group_id: null
        });
        const execute = jest.fn().mockResolvedValue([]);
        const repo = new WsConnectionRepository(
          () => ({ oneOrNull, execute }) as never,
          {} as never
        );
        const method = system
          ? repo.getCurrentlyOnlineCommunityMemberConnectionIdsForSystemBroadcast.bind(
              repo
            )
          : repo.getCurrentlyOnlineCommunityMemberConnectionIds.bind(repo);

        await method({ waveId: 'wave', groupId: null }, {});
        await method(
          { waveId: 'wave', groupId: null },
          {},
          { includeTypingSockets: true }
        );

        expect(execute.mock.calls[0][0]).toContain(purposeFilter);
        expect(execute.mock.calls[0][0]).toContain(
          '(ws.wave_id = :waveId or ws.wave_id is null)'
        );
        expect(execute.mock.calls[1][0]).not.toContain('ws.purpose');
      }
    );

    it('applies the filter to grouped wave audiences', async () => {
      const oneOrNull = jest.fn().mockResolvedValue({
        visibility_group_id: 'group',
        parent_wave_id: null,
        parent_id: null,
        parent_parent_id: null,
        parent_group_id: null
      });
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new WsConnectionRepository(
        () => ({ oneOrNull, execute }) as never,
        {
          getSqlAndParamsByGroupId: jest
            .fn()
            .mockResolvedValue({ sql: 'with cm as (select 1)', params: {} })
        } as never
      );

      await repo.getCurrentlyOnlineCommunityMemberConnectionIds(
        { waveId: 'wave', groupId: null },
        {}
      );

      expect(execute.mock.calls[0][0]).toContain(`where ${purposeFilter}`);
    });

    it('leaves typing sockets out of identity and global lookups', async () => {
      const execute = jest.fn().mockResolvedValue([]);
      const repo = new WsConnectionRepository(
        () => ({ execute }) as never,
        {} as never
      );

      await repo.findConnectionIdsByIdentityId('profile-1');
      await repo.findPrimaryConnectionIdsByIdentityIds(['profile-1']);
      await repo.findNotificationConnectionIdsByIdentityIds(['profile-1']);
      await repo.findAllConnectionIds();

      for (const [sql] of execute.mock.calls) {
        expect(sql).toContain(purposeFilter);
      }
      expect(execute.mock.calls[2][0]).toContain(
        "(connections.purpose is null or connections.purpose <> 'TYPING')"
      );
    });
  });

  it('finds the signed-in profiles with a socket subscribed to a wave', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue([{ identity_id: 'p-1' }, { identity_id: 'p-2' }]);
    const repo = new WsConnectionRepository(
      () => ({ execute }) as never,
      {} as never
    );
    const connection = { id: 'tx' };

    const viewers = await repo.findProfileIdsViewingWave('wave-1', {
      connection: connection as never
    });

    expect(viewers).toEqual(new Set(['p-1', 'p-2']));
    const [sql, params, options] = execute.mock.calls[0];
    expect(sql).toContain(`from ${WS_CONNECTIONS_TABLE}`);
    expect(sql).toContain('wave_id = :waveId');
    expect(sql).toContain('identity_id <> :anonymous');
    // Typing sockets are how a tab says the wave is open: no purpose filter.
    expect(sql).not.toContain('purpose');
    expect(params).toEqual({ waveId: 'wave-1', anonymous: ANON_USER_ID });
    expect(options).toEqual({ wrappedConnection: connection });
  });

  it('runs bounded deterministic stale cleanup only for sampled connections', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const shouldCleanup = jest
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const repo = new WsConnectionRepository(
      () => ({ execute }) as any,
      {} as any,
      shouldCleanup
    );

    await repo.maybeCleanupStaleNotificationSubscriptions();
    expect(execute).not.toHaveBeenCalled();

    await repo.maybeCleanupStaleNotificationSubscriptions();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0][0]).toContain(
      'where jwt_expiry <= unix_timestamp()'
    );
    expect(execute.mock.calls[0][0]).toContain('order by jwt_expiry asc');
    expect(execute.mock.calls[0][0]).toContain('limit 1000');
    expect(execute.mock.calls[1][0]).toContain('where not exists');
    expect(execute.mock.calls[1][0]).toContain(
      'order by connection_id, identity_id'
    );
    expect(execute.mock.calls[1][0]).toContain('limit 1000');
    expect(shouldCleanup).toHaveBeenCalledTimes(2);
  });

  it('finds active primary and extra-account notification subscriptions', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue([
        { connection_id: 'connection-1', identity_id: 'profile-1' }
      ]);
    const repo = new WsConnectionRepository(
      () => ({ execute }) as any,
      {} as any
    );

    await expect(
      repo.findNotificationConnectionIdsByIdentityIds([
        'profile-1',
        'profile-1'
      ])
    ).resolves.toEqual([
      { connectionId: 'connection-1', identityId: 'profile-1' }
    ]);

    expect(execute.mock.calls[0][0]).toContain(
      `from ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}`
    );
    expect(execute.mock.calls[0][0]).toContain(
      'subscriptions.jwt_expiry > unix_timestamp()'
    );
    expect(execute.mock.calls[0][1]).toEqual({
      identityIds: ['profile-1']
    });
  });

  it('uses wave voting credit nft rows for CARD_SET_TDH credit-left queries', async () => {
    const oneOrNull = jest
      .fn()
      .mockResolvedValueOnce({
        credit_type: WaveCreditType.CARD_SET_TDH,
        credit_scope: WaveCreditScope.WAVE
      })
      .mockResolvedValueOnce({ cnt: 2 });
    const execute = jest.fn().mockResolvedValue([
      {
        profile_id: 'profile-1',
        credit_left: 5
      }
    ]);
    const repo = new WsConnectionRepository(
      () =>
        ({
          oneOrNull,
          execute
        }) as any,
      {} as any
    );

    const result = await repo.getCreditLeftForProfilesForTdhBasedWave({
      profileIds: ['profile-1'],
      waveId: 'wave-1'
    });

    expect(result).toEqual({
      'profile-1': 5
    });
    expect(oneOrNull).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining(`from ${legacyGetView(WAVES_TABLE)}`),
      { waveId: 'wave-1' }
    );
    expect(oneOrNull).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(
        `from ${legacyGetView(WAVE_VOTING_CREDIT_NFTS_TABLE)}`
      ),
      { waveId: 'wave-1' }
    );
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain(`from ${legacyGetView(DROP_VOTER_STATE_TABLE)}`);
    expect(sql).toContain(`from ${IDENTITIES_TABLE}`);
    expect(sql).toContain(
      `join ${legacyGetView(WAVE_VOTING_CREDIT_NFTS_TABLE)} wvcn`
    );
    expect(sql).toContain(`left join ${TDH_NFT_TABLE} tn`);
    expect(params).toEqual(
      expect.objectContaining({
        waveId: 'wave-1',
        profileIds: ['profile-1']
      })
    );
  });

  it('throws an api-compliant error when a CARD_SET_TDH wave has no configured cards', async () => {
    const oneOrNull = jest
      .fn()
      .mockResolvedValueOnce({
        credit_type: WaveCreditType.CARD_SET_TDH,
        credit_scope: WaveCreditScope.WAVE
      })
      .mockResolvedValueOnce({ cnt: 0 });
    const repo = new WsConnectionRepository(
      () =>
        ({
          oneOrNull,
          execute: jest.fn()
        }) as any,
      {} as any
    );

    try {
      await repo.getCreditLeftForProfilesForTdhBasedWave({
        profileIds: ['profile-1'],
        waveId: 'wave-1'
      });
      fail('expected CARD_SET_TDH misconfiguration to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CustomApiCompliantException);
      expect(error).toMatchObject({
        message:
          'Wave wave-1 is misconfigured: CARD_SET_TDH requires voting credit nfts [configuredCardCount=0]'
      });
    }
  });

  it('logs a warning and returns zero credit for unexpected wave credit types', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const oneOrNull = jest.fn().mockResolvedValue({
      credit_type: WaveCreditType.REP,
      credit_scope: WaveCreditScope.WAVE
    });
    const repo = new WsConnectionRepository(
      () =>
        ({
          oneOrNull,
          execute: jest.fn()
        }) as any,
      {} as any
    );

    const result = await repo.getCreditLeftForProfilesForTdhBasedWave({
      profileIds: ['profile-1', 'profile-2'],
      waveId: 'wave-1'
    });

    expect(result).toEqual({
      'profile-1': 0,
      'profile-2': 0
    });
    expect(warn).toHaveBeenCalledWith(
      '[UNEXPECTED TDH CREDIT TYPE LOOKUP] [waveId=wave-1] [creditType=REP] [profileIds=profile-1,profile-2]'
    );
  });

  it('subtracts only the active drop vote when credit scope is DROP', async () => {
    const oneOrNull = jest.fn().mockResolvedValue({
      credit_type: WaveCreditType.TDH,
      credit_scope: WaveCreditScope.DROP
    });
    const execute = jest.fn().mockResolvedValue([
      {
        profile_id: 'profile-1',
        credit_left: 8
      }
    ]);
    const repo = new WsConnectionRepository(
      () =>
        ({
          oneOrNull,
          execute
        }) as any,
      {} as any
    );

    const result = await repo.getCreditLeftForProfilesForTdhBasedWave({
      profileIds: ['profile-1'],
      waveId: 'wave-1',
      dropId: 'drop-1'
    });

    expect(result).toEqual({
      'profile-1': 8
    });
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain(`drop_id = :dropId`);
    expect(params).toEqual({
      waveId: 'wave-1',
      dropId: 'drop-1',
      profileIds: ['profile-1']
    });
  });

  it.each([
    WaveCreditType.TDH,
    WaveCreditType.XTDH,
    WaveCreditType.TDH_PLUS_XTDH
  ])(
    'reads TDH alone as the credit of a %s wave now that xTDH is retired',
    async (creditType) => {
      const oneOrNull = jest.fn().mockResolvedValue({
        credit_type: creditType,
        credit_scope: WaveCreditScope.WAVE
      });
      const execute = jest
        .fn()
        .mockResolvedValue([{ profile_id: 'profile-1', credit_left: 3 }]);
      const repo = new WsConnectionRepository(
        () =>
          ({
            oneOrNull,
            execute
          }) as any,
        {} as any
      );

      const result = await repo.getCreditLeftForProfilesForTdhBasedWave({
        profileIds: ['profile-1'],
        waveId: 'wave-1'
      });

      expect(result).toEqual({ 'profile-1': 3 });
      const [sql] = execute.mock.calls[0];
      expect(sql).toContain('MAX(i.tdh) as total_credit');
      expect(sql).toContain(
        'greatest(pc.total_credit - ifnull(v.credit_spent, 0), 0) as credit_left'
      );
      expect(sql).not.toContain('xtdh');
    }
  );
});
