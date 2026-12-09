import { DbPoolName } from '@/db-query.options';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { ApiDrop } from '@/api/generated/models/ApiDrop';
import { ApiWaveCreditScope } from '@/api/generated/models/ApiWaveCreditScope';
import { ApiWaveCreditType } from '@/api/generated/models/ApiWaveCreditType';
import {
  serializeDropMessageForRecipient,
  serializeDropRatingUpdateForRecipient,
  serializeDropReactionUpdateForRecipient,
  serializeDropUpdateForRecipient,
  WsListenersNotifier
} from '@/api/ws/ws-listeners-notifier';
import {
  DELIVERY_TIMESTAMPS_RESERVED_BYTES,
  DROP_UPDATE_MAX_UTF8_BYTES,
  DropUpdateRefType,
  withDeliveryTimestamps,
  WsMessageType
} from '@/api/ws/ws-message';
import { Logger } from '@/logging';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import {
  anonymousCompetitionAuthor,
  competitionAnonymityService
} from '@/competitions/competition-anonymity';
import { dropsDb } from '@/drops/drops.db';
import { reactionsDb } from '@/api/drops/reactions.db';
import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import {
  WS_FANOUT_CONCURRENCY_DEFAULT,
  WS_FANOUT_CONCURRENCY_MAX
} from '@/api/ws/ws-fanout-settings';

function createDrop(content: string, dropType = ApiDropType.Chat) {
  return {
    id: 'drop-1',
    serial_no: 42,
    drop_type: dropType,
    author: { id: 'author-1', subscribed_actions: [] },
    wave: {
      id: 'wave-1',
      visibility_group_id: null,
      voting_credit_type: ApiWaveCreditType.Tdh,
      voting_credit_scope: ApiWaveCreditScope.Wave
    },
    viewer_context: { author_blocked: false, drop_hidden: false },
    moderation: { status: 'VISIBLE', can_view: true },
    parts: [{ content }]
  } as any;
}

function findMaximumSafeAsciiContentLength(
  creditLeft: number,
  dropType = ApiDropType.Chat,
  updateType: DropUpdateRefType = WsMessageType.DROP_UPDATE,
  reason?: string
): number {
  let low = 0;
  let high = 40_000;
  while (low < high) {
    const candidate = Math.ceil((low + high) / 2);
    const serialized =
      updateType === WsMessageType.DROP_UPDATE
        ? serializeDropUpdateForRecipient(
            createDrop('a'.repeat(candidate), dropType),
            creditLeft,
            reason
          )
        : serializeDropMessageForRecipient(
            createDrop('a'.repeat(candidate), dropType),
            creditLeft,
            updateType
          );
    const message = JSON.parse(serialized);
    if (message.type === updateType) {
      low = candidate;
    } else {
      high = candidate - 1;
    }
  }
  return low;
}

describe('WsListenersNotifier', () => {
  beforeEach(() => {
    jest.spyOn(reactionsDb, 'getByDropIds').mockResolvedValue(new Map());
    jest
      .spyOn(competitionAnonymityService, 'hiddenDropIds')
      .mockResolvedValue(new Set());
    jest
      .spyOn(contentModerationDb, 'getViewerContextsForDrop')
      .mockResolvedValue({});
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(['update', 'rating', 'reaction'] as const)(
    'skips %s policy reads when no websocket recipient exists',
    async (kind) => {
      const appWebSockets = { send: jest.fn() };
      const connections = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([])
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        connections as never
      );
      const drop = createDrop('ordinary post');
      if (kind === 'update') await notifier.notifyAboutDropUpdate(drop, {});
      else if (kind === 'rating')
        await notifier.notifyAboutDropRatingUpdate(drop, {});
      else await notifier.notifyAboutDropReactionUpdate(drop, {});

      expect(competitionAnonymityService.hiddenDropIds).not.toHaveBeenCalled();
      expect(
        contentModerationDb.getViewerContextsForDrop
      ).not.toHaveBeenCalled();
      expect(appWebSockets.send).not.toHaveBeenCalled();
    }
  );

  it('does not reload reaction data for a new plain drop', async () => {
    const getByDropIds = jest.fn();
    const appWebSockets = { send: jest.fn().mockResolvedValue(undefined) };
    const connections = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection', profileId: 'viewer' }
        ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as never,
      connections as never,
      undefined,
      { getByDropIds }
    );

    await notifier.notifyAboutDropUpdate(
      createDrop('new message'),
      {},
      { newDrop: true }
    );

    expect(getByDropIds).not.toHaveBeenCalled();
    expect(JSON.parse(appWebSockets.send.mock.calls[0][0].message).type).toBe(
      WsMessageType.DROP_UPDATE
    );
  });

  it.each(['edit', 'rating'] as const)(
    'reads current reactions from the writer for a full %s update',
    async (kind) => {
      const currentReaction = {
        reaction: ':+1:',
        profiles: [{ id: 'reactor' } as ApiProfileMin]
      };
      const getByDropIds = jest.fn<
        ReturnType<typeof reactionsDb.getByDropIds>,
        Parameters<typeof reactionsDb.getByDropIds>
      >(async (_ids, _viewer, _ctx, pool) =>
        pool === DbPoolName.WRITE
          ? new Map([
              [
                'drop-1',
                {
                  reactions: [currentReaction],
                  context_profile_reaction: null
                }
              ]
            ])
          : new Map()
      );
      const appWebSockets = { send: jest.fn().mockResolvedValue(undefined) };
      const connections = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([
            { connectionId: 'connection', profileId: 'viewer' }
          ])
      };
      const moderationDb = {
        getViewerContextsForDrop: jest.fn().mockResolvedValue({}),
        findBlockedProfilePairs: jest.fn().mockResolvedValue([])
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        connections as never,
        moderationDb,
        { getByDropIds }
      );
      const drop = createDrop('existing message');
      drop.reactions = [currentReaction];

      if (kind === 'edit') await notifier.notifyAboutDropUpdate(drop, {});
      else await notifier.notifyAboutDropRatingUpdate(drop, {});

      const frame = JSON.parse(appWebSockets.send.mock.calls[0][0].message);
      expect(frame.data.reactions).toEqual([currentReaction]);
      expect(getByDropIds).toHaveBeenCalledWith(
        ['drop-1'],
        null,
        expect.anything(),
        DbPoolName.WRITE
      );
    }
  );

  it('delivers an existing drop reference when the reaction read fails', async () => {
    const getByDropIds = jest
      .fn()
      .mockRejectedValue(new Error('read timed out'));
    const appWebSockets = { send: jest.fn().mockResolvedValue(undefined) };
    const connections = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection', profileId: 'viewer' }
        ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as never,
      connections as never,
      undefined,
      { getByDropIds }
    );

    await notifier.notifyAboutDropReactionUpdate(createDrop('reactions'), {});

    const frame = JSON.parse(appWebSockets.send.mock.calls[0][0].message);
    expect(frame).toMatchObject({
      type: WsMessageType.DROP_UPDATE_REF,
      data: {
        drop_id: 'drop-1',
        update_type: WsMessageType.DROP_REACTION_UPDATE
      }
    });
    expect(frame.data).not.toHaveProperty('reactions');
  });

  it('filters live reactions per recipient from the complete snapshot', async () => {
    const blocked = { id: 'blocked-reactor' } as ApiProfileMin;
    const visible = { id: 'visible-reactor' } as ApiProfileMin;
    const blockedOnly = { id: 'blocked-only' } as ApiProfileMin;
    const thumb = { reaction: ':+1:', profiles: [visible, blocked] };
    const fire = { reaction: ':fire:', profiles: [blockedOnly] };
    jest
      .mocked(reactionsDb.getByDropIds)
      .mockResolvedValue(
        new Map([
          [
            'drop-1',
            { reactions: [thumb, fire], context_profile_reaction: null }
          ]
        ])
      );
    jest
      .spyOn(contentModerationDb, 'findBlockedProfilePairs')
      .mockResolvedValue([
        { blocker_profile_id: 'viewer', blocked_profile_id: blocked.id },
        { blocker_profile_id: 'viewer', blocked_profile_id: blockedOnly.id }
      ]);
    const appWebSockets = { send: jest.fn().mockResolvedValue(undefined) };
    const connections = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'blocker', profileId: 'viewer' },
          { connectionId: 'other', profileId: 'other-viewer' },
          { connectionId: 'anonymous', profileId: null }
        ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as never,
      connections as never
    );
    const drop = createDrop('a Wave comment');
    drop.reactions = [{ reaction: ':+1:', profiles: [visible] }];

    await notifier.notifyAboutDropReactionUpdate(drop, {});

    const reactionsByConnection = Object.fromEntries(
      appWebSockets.send.mock.calls.map(([{ connectionId, message }]) => [
        connectionId,
        JSON.parse(message).data.reactions
      ])
    );
    expect(reactionsByConnection).toEqual({
      blocker: [{ reaction: ':+1:', profiles: [visible] }],
      other: [thumb, fire],
      anonymous: [thumb, fire]
    });
    expect(reactionsDb.getByDropIds).toHaveBeenCalledTimes(1);
    expect(contentModerationDb.findBlockedProfilePairs).toHaveBeenCalledTimes(
      1
    );
  });

  it.each(['update', 'rating', 'reaction'] as const)(
    'preserves real-owner moderation while sending anonymous %s authors',
    async (kind) => {
      jest
        .mocked(competitionAnonymityService.hiddenDropIds)
        .mockResolvedValue(new Set(['drop-1']));
      jest
        .spyOn(dropsDb, 'getDropsByIds')
        .mockResolvedValue([{ id: 'drop-1', author_id: 'author-1' }] as never);
      const appWebSockets = { send: jest.fn().mockResolvedValue(undefined) };
      const connections = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([
            { connectionId: 'owner', profileId: 'author-1' },
            { connectionId: 'reader', profileId: 'reader-1' }
          ])
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        connections as never
      );
      const drop = createDrop('private quarantined artwork');
      drop.author = anonymousCompetitionAuthor(drop.author, drop.id);
      drop.moderation = { status: 'AI_QUARANTINED', can_view: false };
      if (kind === 'update') await notifier.notifyAboutDropUpdate(drop, {});
      else if (kind === 'rating')
        await notifier.notifyAboutDropRatingUpdate(drop, {});
      else await notifier.notifyAboutDropReactionUpdate(drop, {});

      expect(contentModerationDb.getViewerContextsForDrop).toHaveBeenCalledWith(
        expect.objectContaining({ authorProfileId: 'author-1' }),
        undefined
      );
      const messages = Object.fromEntries<ApiDrop>(
        appWebSockets.send.mock.calls.map(([sent]) => [
          sent.connectionId,
          JSON.parse(sent.message).data
        ])
      );
      expect(messages.owner.parts[0].content).toBe(
        'private quarantined artwork'
      );
      expect(messages.reader.parts[0].content).toBeNull();
      for (const sent of Object.values(messages)) {
        expect(sent.author.handle).toBe('Anonymous');
        expect(sent.author.id).not.toBe('author-1');
      }
    }
  );

  it('resolves wave listeners once and sends every bulk drop deletion in order', async () => {
    const appWebSockets = {
      send: jest.fn().mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection-1', profileId: 'profile-1' },
          { connectionId: 'connection-2', profileId: 'profile-2' }
        ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );
    const deletedDrops = [
      { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 10 },
      { drop_id: 'drop-2', wave_id: 'wave-1', drop_serial: 12 }
    ];

    await notifier.notifyAboutDropDeletes(deletedDrops, 'visibility-group', {});

    expect(
      wsConnectionRepository.getCurrentlyOnlineCommunityMemberConnectionIds
    ).toHaveBeenCalledTimes(1);
    expect(
      wsConnectionRepository.getCurrentlyOnlineCommunityMemberConnectionIds
    ).toHaveBeenCalledWith(
      { groupId: 'visibility-group', waveId: 'wave-1' },
      {}
    );
    expect(appWebSockets.send).toHaveBeenCalledTimes(4);
    expect(
      appWebSockets.send.mock.calls.map(([call]) => ({
        connectionId: call.connectionId,
        message: JSON.parse(call.message)
      }))
    ).toEqual([
      {
        connectionId: 'connection-1',
        message: {
          type: WsMessageType.DROP_DELETE,
          data: deletedDrops[0],
          sent_at: expect.any(Number)
        }
      },
      {
        connectionId: 'connection-2',
        message: {
          type: WsMessageType.DROP_DELETE,
          data: deletedDrops[0],
          sent_at: expect.any(Number)
        }
      },
      {
        connectionId: 'connection-1',
        message: {
          type: WsMessageType.DROP_DELETE,
          data: deletedDrops[1],
          sent_at: expect.any(Number)
        }
      },
      {
        connectionId: 'connection-2',
        message: {
          type: WsMessageType.DROP_DELETE,
          data: deletedDrops[1],
          sent_at: expect.any(Number)
        }
      }
    ]);
  });

  it('caps concurrent bulk drop deletion sends', async () => {
    let activeSends = 0;
    let maximumActiveSends = 0;
    const appWebSockets = {
      send: jest.fn().mockImplementation(async () => {
        activeSends += 1;
        maximumActiveSends = Math.max(maximumActiveSends, activeSends);
        await Promise.resolve();
        activeSends -= 1;
      })
    };
    const wsConnectionRepository = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue(
          Array.from({ length: 11 }, (_, index) => ({
            connectionId: `connection-${index}`,
            profileId: `profile-${index}`
          }))
        )
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );
    const deletedDrops = Array.from({ length: 20 }, (_, index) => ({
      drop_id: `drop-${index}`,
      wave_id: 'wave-1',
      drop_serial: index
    }));

    await notifier.notifyAboutDropDeletes(deletedDrops, null, {});

    expect(appWebSockets.send).toHaveBeenCalledTimes(220);
    expect(maximumActiveSends).toBe(WS_FANOUT_CONCURRENCY_DEFAULT);
  });

  it('keeps stamped full frames within the application ceiling', () => {
    const contentLength = findMaximumSafeAsciiContentLength(0);
    const message = serializeDropUpdateForRecipient(
      createDrop('a'.repeat(contentLength)),
      0
    );
    expect(JSON.parse(message).type).toBe(WsMessageType.DROP_UPDATE);
    const stamped = withDeliveryTimestamps(message, {
      serverReceivedAt: 9_999_999_999_999,
      sentAt: 9_999_999_999_999
    });
    expect(Buffer.byteLength(stamped, 'utf8')).toBeLessThanOrEqual(
      DROP_UPDATE_MAX_UTF8_BYTES
    );
  });

  describe('cheaper fan-out (1.2)', () => {
    const recipients = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        connectionId: `c-${index}`,
        profileId: index % 5 === 0 ? null : `p-${index}`,
        jwtExpiry: 4102444800
      }));

    it('sends through a capped pool with each recipient expiry and one payload', async () => {
      // Every send waits on a gate, so the pool's cap is actually reached.
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let active = 0;
      let maximum = 0;
      const appWebSockets = {
        send: jest.fn(async () => {
          active++;
          maximum = Math.max(maximum, active);
          await gate;
          active--;
          return { status: 'sent' };
        })
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        {
          getCurrentlyOnlineCommunityMemberConnectionIds: jest
            .fn()
            .mockResolvedValue(recipients(200))
        } as never
      );

      const fanout = notifier.notifyAboutDropUpdate(createDrop('hello'), {});
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(appWebSockets.send).toHaveBeenCalledTimes(
        WS_FANOUT_CONCURRENCY_DEFAULT
      );
      expect(active).toBe(WS_FANOUT_CONCURRENCY_DEFAULT);
      open();
      await fanout;

      expect(appWebSockets.send).toHaveBeenCalledTimes(200);
      expect(maximum).toBe(WS_FANOUT_CONCURRENCY_DEFAULT);
      const calls = appWebSockets.send.mock.calls as unknown as [
        {
          connectionId: string;
          jwtExpiry: number;
          message: string;
          batch: unknown;
        }
      ][];
      expect(new Set(calls.map(([call]) => call.connectionId)).size).toBe(200);
      expect(calls.every(([call]) => call.jwtExpiry === 4102444800)).toBe(true);
      expect(calls.every(([call]) => call.batch === calls[0][0].batch)).toBe(
        true
      );
      const bodies = new Set(
        calls.map(([call]) => {
          const { sent_at, server_received_at, ...frame } = JSON.parse(
            call.message
          );
          return JSON.stringify(frame);
        })
      );
      expect(bodies.size).toBe(1);
    });

    it.each([
      ['a configured width', '40', 40],
      ['a width clamped to the maximum', '1000', WS_FANOUT_CONCURRENCY_MAX]
    ])(
      'keeps %s of sends in flight from WS_FANOUT_CONCURRENCY',
      async (_label, configured, expected) => {
        const previous = process.env.WS_FANOUT_CONCURRENCY;
        process.env.WS_FANOUT_CONCURRENCY = configured;
        try {
          let open!: () => void;
          const gate = new Promise<void>((resolve) => {
            open = resolve;
          });
          let active = 0;
          let maximum = 0;
          const appWebSockets = {
            send: jest.fn(async () => {
              active++;
              maximum = Math.max(maximum, active);
              await gate;
              active--;
              return { status: 'sent' };
            })
          };
          const notifier = new WsListenersNotifier(
            appWebSockets as never,
            {
              getCurrentlyOnlineCommunityMemberConnectionIds: jest
                .fn()
                .mockResolvedValue(recipients(300))
            } as never
          );

          const fanout = notifier.notifyAboutDropUpdate(
            createDrop('hello'),
            {}
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(active).toBe(expected);
          open();
          await fanout;
          expect(appWebSockets.send).toHaveBeenCalledTimes(300);
          expect(maximum).toBe(expected);
        } finally {
          if (previous === undefined) delete process.env.WS_FANOUT_CONCURRENCY;
          else process.env.WS_FANOUT_CONCURRENCY = previous;
        }
      }
    );

    it('logs rejected bookkeeping once per fan-out without failing it', async () => {
      const appWebSockets = {
        send: jest.fn(async ({ batch }) => {
          batch.defer(Promise.reject(new Error('redis down')));
          return { status: 'sent' };
        })
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        {
          getCurrentlyOnlineCommunityMemberConnectionIds: jest
            .fn()
            .mockResolvedValue(recipients(3))
        } as never
      );
      const warn = jest.fn();
      (notifier as any).logger = { warn, error: jest.fn() };

      await expect(
        notifier.notifyAboutDropUpdate(createDrop('hello'), {})
      ).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith({
        code: 'WS_DELIVERY_BOOKKEEPING_FAILED',
        failed: 3,
        total: 3
      });
    });

    it('awaits deferred bookkeeping before the fan-out returns', async () => {
      let release!: () => void;
      const bookkeeping = new Promise<void>((resolve) => {
        release = resolve;
      });
      const appWebSockets = {
        send: jest.fn(async ({ batch }) => {
          batch.defer(bookkeeping);
          return { status: 'sent' };
        })
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        {
          getCurrentlyOnlineCommunityMemberConnectionIds: jest
            .fn()
            .mockResolvedValue(recipients(3))
        } as never
      );

      let done = false;
      const fanout = notifier
        .notifyAboutDropUpdate(createDrop('hello'), {})
        .then(() => {
          done = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(appWebSockets.send).toHaveBeenCalledTimes(3);
      expect(done).toBe(false);
      release();
      await fanout;
      expect(done).toBe(true);
    });

    it('passes known expiries to identity and direct-message sends', async () => {
      const appWebSockets = { send: jest.fn().mockResolvedValue(undefined) };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        {
          findNotificationConnectionIdsByIdentityIds: jest
            .fn()
            .mockResolvedValue([
              { connectionId: 'c-1', identityId: 'p-1', jwtExpiry: 123 }
            ])
        } as never
      );

      await notifier.notifyAboutIdentityNotificationsChanged(['p-1']);

      expect(appWebSockets.send).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: 'c-1', jwtExpiry: 123 })
      );
    });
  });

  describe('delivery measurement (1.0)', () => {
    const originalLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
    let stdout: jest.SpyInstance;

    beforeEach(() => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'api';
      stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
    });

    afterEach(() => {
      if (originalLambda === undefined)
        delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      else process.env.AWS_LAMBDA_FUNCTION_NAME = originalLambda;
    });

    const fanoutRecords = () =>
      stdout.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((record) => record.event === 'WAVE_FANOUT');

    const requestTimer = (elapsedMs: number) =>
      ({
        start: jest.fn(),
        stop: jest.fn(),
        getTotalTimePassed: () => ({ toMillis: () => elapsedMs })
      }) as any;

    it('stamps request receipt and send times on every drop frame', async () => {
      const before = Date.now();
      const appWebSockets = {
        send: jest
          .fn()
          .mockResolvedValueOnce({ status: 'sent' })
          .mockResolvedValueOnce({ status: 'gone' })
      };
      const connections = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([
            { connectionId: 'c-1', profileId: 'p-1' },
            { connectionId: 'c-2', profileId: null }
          ])
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        connections as never
      );

      await notifier.notifyAboutDropUpdate(createDrop('hello'), {
        timer: requestTimer(40)
      });
      const after = Date.now();

      expect(appWebSockets.send).toHaveBeenCalledTimes(2);
      for (const [{ message }] of appWebSockets.send.mock.calls) {
        const frame = JSON.parse(message);
        expect(frame.type).toBe(WsMessageType.DROP_UPDATE);
        expect(frame.server_received_at).toBeGreaterThanOrEqual(before - 40);
        expect(frame.server_received_at).toBeLessThanOrEqual(after - 40);
        expect(frame.sent_at).toBeGreaterThanOrEqual(frame.server_received_at);
        expect(frame.sent_at).toBeLessThanOrEqual(after);
      }
      const [record] = fanoutRecords();
      expect(record).toMatchObject({
        FrameType: WsMessageType.DROP_UPDATE,
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        fanout_recipients: 2,
        // Both recipients share one audience class: one serialization.
        fanout_serializations: 1,
        // The recipient query supplied no expiry and the test transport
        // reports no fence read.
        fanout_connection_reads: 0,
        fanout_sent: 1,
        fanout_gone: 1
      });
      expect(record.fanout_per_send_ms).toHaveLength(2);
      expect(record.fanout_server_last_send_ms).toBeGreaterThanOrEqual(40);
    });

    it('measures a rejected send as a failure without hiding it', async () => {
      const appWebSockets = {
        send: jest.fn().mockRejectedValue(new Error('transport down'))
      };
      const connections = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([{ connectionId: 'c-1', profileId: 'p-1' }])
      };
      const loggerError = jest.fn();
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        connections as never
      );
      (notifier as any).logger = { error: loggerError };

      await notifier.notifyAboutDropUpdate(createDrop('hello'), {});

      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(fanoutRecords()[0]).toMatchObject({
        fanout_recipients: 1,
        fanout_failed: 1
      });
    });

    it('reports an empty audience without send timings', async () => {
      const connections = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([])
      };
      const notifier = new WsListenersNotifier(
        { send: jest.fn() } as never,
        connections as never
      );

      await notifier.notifyAboutDropReactionUpdate(createDrop('hello'), {});

      const [record] = fanoutRecords();
      expect(record).toMatchObject({
        FrameType: WsMessageType.DROP_REACTION_UPDATE,
        fanout_recipients: 0
      });
      expect(record).not.toHaveProperty('fanout_last_send_ms');
    });

    it('stamps and measures drop deletions', async () => {
      const appWebSockets = { send: jest.fn().mockResolvedValue(undefined) };
      const connections = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([{ connectionId: 'c-1', profileId: 'p-1' }])
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as never,
        connections as never
      );

      await notifier.notifyAboutDropDelete(
        { drop_id: 'drop-9', wave_id: 'wave-1', drop_serial: 9 },
        null,
        { timer: requestTimer(5) }
      );

      const frame = JSON.parse(appWebSockets.send.mock.calls[0][0].message);
      expect(frame).toMatchObject({
        type: WsMessageType.DROP_DELETE,
        data: { drop_id: 'drop-9', wave_id: 'wave-1', drop_serial: 9 }
      });
      expect(typeof frame.server_received_at).toBe('number');
      expect(typeof frame.sent_at).toBe('number');
      expect(fanoutRecords()[0]).toMatchObject({
        FrameType: WsMessageType.DROP_DELETE,
        drop_id: 'drop-9',
        fanout_recipients: 1,
        fanout_sent: 1
      });
    });
  });

  it('attempts later bulk deletion batches after a websocket send fails', async () => {
    const appWebSockets = {
      send: jest
        .fn()
        .mockRejectedValueOnce(new Error('send failed'))
        .mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue(
          Array.from({ length: 11 }, (_, index) => ({
            connectionId: `connection-${index}`,
            profileId: `profile-${index}`
          }))
        )
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );
    const deletedDrops = Array.from({ length: 10 }, (_, index) => ({
      drop_id: `drop-${index}`,
      wave_id: 'wave-1',
      drop_serial: index
    }));

    await expect(
      notifier.notifyAboutDropDeletes(deletedDrops, null, {})
    ).rejects.toThrow('send failed');

    expect(appWebSockets.send).toHaveBeenCalledTimes(110);
  });

  it('sends each direct-message unread state only to sessions synced for that profile', async () => {
    const appWebSockets = {
      send: jest.fn().mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      findNotificationConnectionIdsByIdentityIds: jest.fn().mockResolvedValue([
        { connectionId: 'shared-connection', identityId: 'profile-1' },
        { connectionId: 'shared-connection', identityId: 'profile-2' },
        { connectionId: 'profile-1-device-2', identityId: 'profile-1' }
      ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );
    const profileOneState = {
      profile_id: 'profile-1',
      wave_id: 'wave-1',
      unread_count: 2,
      first_unread_drop_serial_no: 10,
      latest_drop_serial_no: 11,
      latest_read_serial_no: 9,
      version: 3
    };
    const profileTwoState = {
      ...profileOneState,
      profile_id: 'profile-2',
      unread_count: 1
    };

    await notifier.notifyAboutDmUnreadStateChanged([
      profileOneState,
      profileTwoState
    ]);

    expect(
      wsConnectionRepository.findNotificationConnectionIdsByIdentityIds
    ).toHaveBeenCalledWith(['profile-1', 'profile-2']);
    expect(appWebSockets.send).toHaveBeenCalledTimes(3);
    const sends = appWebSockets.send.mock.calls.map(([call]) => ({
      connectionId: call.connectionId,
      message: JSON.parse(call.message)
    }));
    expect(sends).toEqual([
      {
        connectionId: 'shared-connection',
        message: {
          type: 'DM_UNREAD_STATE_CHANGED',
          data: profileOneState
        }
      },
      {
        connectionId: 'shared-connection',
        message: {
          type: 'DM_UNREAD_STATE_CHANGED',
          data: profileTwoState
        }
      },
      {
        connectionId: 'profile-1-device-2',
        message: {
          type: 'DM_UNREAD_STATE_CHANGED',
          data: profileOneState
        }
      }
    ]);
  });

  it('uses pre-resolved direct-message recipients without repeating the connection lookup', async () => {
    const appWebSockets = {
      send: jest.fn().mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      findNotificationConnectionIdsByIdentityIds: jest.fn()
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );
    const unreadState = {
      profile_id: 'profile-1',
      wave_id: 'wave-1',
      unread_count: 2,
      first_unread_drop_serial_no: 10,
      latest_drop_serial_no: 11,
      latest_read_serial_no: 9,
      version: 3
    };

    await notifier.notifyAboutDmUnreadStateChanged(
      [unreadState],
      [{ connectionId: 'connection-1', identityId: 'profile-1' }]
    );

    expect(
      wsConnectionRepository.findNotificationConnectionIdsByIdentityIds
    ).not.toHaveBeenCalled();
    expect(appWebSockets.send).toHaveBeenCalledWith({
      connectionId: 'connection-1',
      message: JSON.stringify({
        type: 'DM_UNREAD_STATE_CHANGED',
        data: unreadState
      })
    });
  });

  it('sends notification invalidations only to subscribed recipient connections', async () => {
    const appWebSockets = {
      send: jest.fn().mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      findNotificationConnectionIdsByIdentityIds: jest.fn().mockResolvedValue([
        { connectionId: 'connection-1', identityId: 'profile-1' },
        { connectionId: 'connection-2', identityId: 'profile-2' }
      ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );

    await notifier.notifyAboutIdentityNotificationsChanged([
      'profile-1',
      'profile-2',
      'profile-1'
    ]);

    expect(
      wsConnectionRepository.findNotificationConnectionIdsByIdentityIds
    ).toHaveBeenCalledWith(['profile-1', 'profile-2']);
    expect(appWebSockets.send).toHaveBeenCalledTimes(2);
    expect(appWebSockets.send.mock.calls.map(([call]) => call)).toEqual([
      {
        connectionId: 'connection-1',
        message: JSON.stringify({
          type: 'IDENTITY_NOTIFICATIONS_CHANGED',
          data: { profile_id: 'profile-1' }
        })
      },
      {
        connectionId: 'connection-2',
        message: JSON.stringify({
          type: 'IDENTITY_NOTIFICATIONS_CHANGED',
          data: { profile_id: 'profile-2' }
        })
      }
    ]);
  });

  it('removes viewer poll selections from anonymous poll drop updates', async () => {
    const appWebSockets = {
      send: jest.fn().mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection-1', profileId: 'viewer-1' }
        ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );

    await notifier.notifyAboutDropUpdate(
      {
        id: 'drop-1',
        drop_type: ApiDropType.Chat,
        author: { id: 'author-1', subscribed_actions: [] },
        wave: {
          id: 'wave-1',
          visibility_group_id: null
        },
        parts: [],
        poll: {
          id: 'poll-1',
          options: [{ option_no: 1, option_string: 'First', votes: 4 }],
          voted: [1],
          multichoice: false,
          anonymous: true,
          closing_time: 2_000,
          is_open: true
        }
      } as any,
      {}
    );

    const message = JSON.parse(appWebSockets.send.mock.calls[0][0].message);
    expect(message.type).toBe(WsMessageType.DROP_UPDATE);
    expect(message.data.poll).toMatchObject({
      anonymous: true,
      voted: [],
      options: [{ option_no: 1, option_string: 'First', votes: 4 }]
    });
  });

  it.each([
    WsMessageType.DROP_UPDATE,
    WsMessageType.DROP_RATING_UPDATE,
    WsMessageType.DROP_REACTION_UPDATE
  ] as DropUpdateRefType[])(
    'switches at the documented UTF-8 ceiling for %s',
    (updateType) => {
      const safeContentLength = findMaximumSafeAsciiContentLength(
        0,
        ApiDropType.Chat,
        updateType
      );
      const safeMessage = serializeDropMessageForRecipient(
        createDrop('a'.repeat(safeContentLength)),
        0,
        updateType
      );
      const oversizedMessage = serializeDropMessageForRecipient(
        createDrop('a'.repeat(safeContentLength + 1)),
        0,
        updateType
      );

      // The ceiling applies to the frame as sent, timing fields included.
      expect(
        Buffer.byteLength(safeMessage, 'utf8') +
          DELIVERY_TIMESTAMPS_RESERVED_BYTES
      ).toBe(DROP_UPDATE_MAX_UTF8_BYTES);
      expect(JSON.parse(safeMessage).type).toBe(updateType);
      expect(JSON.parse(oversizedMessage)).toEqual({
        type: WsMessageType.DROP_UPDATE_REF,
        data: {
          drop_id: 'drop-1',
          wave_id: 'wave-1',
          author_id: 'author-1',
          serial_no: 42,
          update_type: updateType
        }
      });
      expect(oversizedMessage).not.toContain('a'.repeat(10));
    }
  );

  it('preserves the original reason in an oversized content update ref', () => {
    const safeContentLength = findMaximumSafeAsciiContentLength(
      0,
      ApiDropType.Chat,
      WsMessageType.DROP_UPDATE,
      'POLL_RESPONSE'
    );
    const message = JSON.parse(
      serializeDropUpdateForRecipient(
        createDrop('a'.repeat(safeContentLength + 1)),
        0,
        'POLL_RESPONSE'
      )
    );

    expect(message).toEqual({
      type: WsMessageType.DROP_UPDATE_REF,
      data: {
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        author_id: 'author-1',
        serial_no: 42,
        update_type: WsMessageType.DROP_UPDATE,
        reason: 'POLL_RESPONSE'
      }
    });
  });

  it('keeps the empty reply placement on an oversized update ref', () => {
    const drop = {
      ...createDrop('a'.repeat(DROP_UPDATE_MAX_UTF8_BYTES)),
      collapse_replies: true,
      reply_placement_has_replies: false
    };
    expect(
      JSON.parse(serializeDropUpdateForRecipient(drop, 0, 'REPLY_COLLAPSE'))
    ).toMatchObject({
      type: WsMessageType.DROP_UPDATE_REF,
      data: {
        collapse_replies: true,
        reply_placement_has_replies: false,
        reason: 'REPLY_COLLAPSE'
      }
    });
  });

  it('keeps rating and reaction refs distinct when they share a serial', () => {
    const content = 'a'.repeat(
      findMaximumSafeAsciiContentLength(
        0,
        ApiDropType.Chat,
        WsMessageType.DROP_RATING_UPDATE
      ) + 1
    );
    const drop = createDrop(content);
    const rating = JSON.parse(serializeDropRatingUpdateForRecipient(drop, 0));
    const reaction = JSON.parse(
      serializeDropReactionUpdateForRecipient(drop, 0)
    );

    expect(rating).toEqual({
      type: WsMessageType.DROP_UPDATE_REF,
      data: {
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        author_id: 'author-1',
        serial_no: 42,
        update_type: WsMessageType.DROP_RATING_UPDATE
      }
    });
    expect(reaction).toEqual({
      type: WsMessageType.DROP_UPDATE_REF,
      data: {
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        author_id: 'author-1',
        serial_no: 42,
        update_type: WsMessageType.DROP_REACTION_UPDATE
      }
    });
  });

  it('measures recipient-specific final payloads independently', async () => {
    const appWebSockets = {
      send: jest.fn().mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection-small', profileId: 'profile-small' },
          { connectionId: 'connection-large', profileId: 'profile-large' }
        ]),
      getCreditLeftForProfilesForTdhBasedWave: jest.fn().mockResolvedValue({
        'profile-small': 0,
        'profile-large': Number.MAX_SAFE_INTEGER
      })
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );
    const contentLength = findMaximumSafeAsciiContentLength(
      0,
      ApiDropType.Participatory
    );

    await notifier.notifyAboutDropUpdate(
      createDrop('a'.repeat(contentLength), ApiDropType.Participatory),
      {}
    );

    const messagesByConnection = Object.fromEntries(
      appWebSockets.send.mock.calls.map(([call]) => [
        call.connectionId,
        JSON.parse(call.message)
      ])
    );
    expect(messagesByConnection['connection-small'].type).toBe(
      WsMessageType.DROP_UPDATE
    );
    expect(messagesByConnection['connection-large']).toEqual({
      type: WsMessageType.DROP_UPDATE_REF,
      data: {
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        author_id: 'author-1',
        serial_no: 42,
        update_type: WsMessageType.DROP_UPDATE
      },
      sent_at: expect.any(Number)
    });
  });

  it('adds recipient-specific block and hide context to live drop updates', async () => {
    const appWebSockets = {
      send: jest.fn().mockResolvedValue(undefined)
    };
    const wsConnectionRepository = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection-1', profileId: 'viewer-1' },
          { connectionId: 'connection-2', profileId: 'viewer-2' }
        ])
    };
    const moderationDb = {
      findBlockedProfilePairs: jest.fn().mockResolvedValue([]),
      getViewerContextsForDrop: jest.fn().mockResolvedValue({
        'viewer-1': { author_blocked: true, drop_hidden: false },
        'viewer-2': { author_blocked: false, drop_hidden: true }
      })
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any,
      moderationDb as any
    );

    await notifier.notifyAboutDropUpdate(createDrop('content'), {});

    const sent = Object.fromEntries(
      appWebSockets.send.mock.calls.map(([call]) => [
        call.connectionId,
        JSON.parse(call.message).data.viewer_context
      ])
    );
    expect(sent).toEqual({
      'connection-1': { author_blocked: true, drop_hidden: false },
      'connection-2': { author_blocked: false, drop_hidden: true }
    });
  });

  it.each([
    {
      label: 'DROP_UPDATE',
      notify: (notifier: WsListenersNotifier, drop: any) =>
        notifier.notifyAboutDropUpdate(drop, {})
    },
    {
      label: 'DROP_RATING_UPDATE',
      notify: (notifier: WsListenersNotifier, drop: any) =>
        notifier.notifyAboutDropRatingUpdate(drop, {})
    },
    {
      label: 'DROP_REACTION_UPDATE',
      notify: (notifier: WsListenersNotifier, drop: any) =>
        notifier.notifyAboutDropReactionUpdate(drop, {})
    }
  ])(
    'redacts globally moderated content per recipient for $label',
    async ({ notify }) => {
      const appWebSockets = {
        send: jest.fn().mockResolvedValue(undefined)
      };
      const wsConnectionRepository = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([
            { connectionId: 'author-connection', profileId: 'author-1' },
            { connectionId: 'viewer-connection', profileId: 'viewer-1' }
          ])
      };
      const moderationDb = {
        findBlockedProfilePairs: jest.fn().mockResolvedValue([]),
        getViewerContextsForDrop: jest.fn().mockResolvedValue({})
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as any,
        wsConnectionRepository as any,
        moderationDb as any
      );
      const moderatedDrop = {
        ...createDrop('private moderated content'),
        moderation: { status: 'AI_QUARANTINED', can_view: true }
      };

      await notify(notifier, moderatedDrop);

      const sent = Object.fromEntries(
        appWebSockets.send.mock.calls.map(([call]) => [
          call.connectionId,
          JSON.parse(call.message).data
        ])
      );
      expect(sent['author-connection'].parts[0].content).toBe(
        'private moderated content'
      );
      expect(sent['author-connection'].moderation.can_view).toBe(true);
      expect(sent['viewer-connection'].parts[0].content).toBeNull();
      expect(sent['viewer-connection'].moderation.can_view).toBe(false);
    }
  );

  it('does not reject the notification operation when a recipient send fails', async () => {
    const appWebSockets = {
      send: jest
        .fn()
        .mockRejectedValueOnce(new Error('simulated send failure'))
        .mockResolvedValueOnce(undefined)
    };
    const wsConnectionRepository = {
      getCurrentlyOnlineCommunityMemberConnectionIds: jest
        .fn()
        .mockResolvedValue([
          { connectionId: 'connection-1', profileId: null },
          { connectionId: 'connection-2', profileId: null }
        ])
    };
    const notifier = new WsListenersNotifier(
      appWebSockets as any,
      wsConnectionRepository as any
    );

    await expect(
      notifier.notifyAboutDropUpdate(createDrop('ordinary update'), {})
    ).resolves.toBeUndefined();
    expect(appWebSockets.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: 'DROP_UPDATE',
      notify: (notifier: WsListenersNotifier, drop: any) =>
        notifier.notifyAboutDropUpdate(drop, {})
    },
    {
      label: 'DROP_RATING_UPDATE',
      notify: (notifier: WsListenersNotifier, drop: any) =>
        notifier.notifyAboutDropRatingUpdate(drop, {})
    },
    {
      label: 'DROP_REACTION_UPDATE',
      notify: (notifier: WsListenersNotifier, drop: any) =>
        notifier.notifyAboutDropReactionUpdate(drop, {})
    }
  ])(
    'does not log drop content when $label notification fails',
    async ({ label, notify }) => {
      const secret = 'storm-content-secret-that-must-not-be-logged';
      const logger = Logger.get(WsListenersNotifier.name);
      const loggerError = jest
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      const appWebSockets = {
        send: jest.fn().mockRejectedValue(new Error('send failed'))
      };
      const wsConnectionRepository = {
        getCurrentlyOnlineCommunityMemberConnectionIds: jest
          .fn()
          .mockResolvedValue([
            { connectionId: 'connection-1', profileId: null }
          ])
      };
      const notifier = new WsListenersNotifier(
        appWebSockets as any,
        wsConnectionRepository as any
      );
      const drop = {
        ...createDrop(secret),
        serial_no: 77,
        wave: { ...createDrop(secret).wave, id: 'wave-secret' }
      };

      await notify(notifier, drop);

      expect(loggerError).toHaveBeenCalledTimes(1);
      const message = String(loggerError.mock.calls[0][0]);
      expect(message).toContain(label);
      expect(message).toContain('drop_id=drop-1');
      expect(message).toContain('wave_id=wave-secret');
      expect(message).toContain('serial_no=77');
      expect(message).not.toContain(secret);
      loggerError.mockRestore();
    }
  );
});
