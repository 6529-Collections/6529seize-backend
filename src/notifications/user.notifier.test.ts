import { IdentityNotificationCause } from '@/entities/IIdentityNotification';
import {
  IdentityNotificationsDb,
  NewIdentityNotification
} from '@/notifications/identity-notifications.db';
import { UserNotifier } from '@/notifications/user.notifier';
import { Logger } from '@/logging';
import { ConnectionWrapper } from '@/sql-executor';

describe('UserNotifier notifyWaveDropCreatedRecipients', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses reply, quote, mention, then all-drops precedence per recipient', async () => {
    const identityNotificationsDb = {
      findIdentitiesNotifiedForDropCreation: jest.fn().mockResolvedValue([]),
      insertManyNotifications: jest.fn().mockResolvedValue([1])
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);

    await notifier.notifyWaveDropCreatedRecipients(
      {
        waveId: 'wave-1',
        dropId: 'drop-1',
        relatedIdentityId: 'author-1',
        replyNotification: {
          reply_drop_id: 'drop-1',
          reply_drop_author_id: 'author-1',
          replied_drop_id: 'replied-drop',
          replied_drop_part: 1,
          replied_drop_author_id: 'reply-recipient',
          wave_id: 'wave-1'
        },
        quoteNotifications: [
          {
            quote_drop_id: 'drop-1',
            quote_drop_part: 1,
            quote_drop_author_id: 'author-1',
            quoted_drop_id: 'quoted-drop-1',
            quoted_drop_part: 1,
            quoted_drop_author_id: 'reply-recipient',
            wave_id: 'wave-1'
          },
          {
            quote_drop_id: 'drop-1',
            quote_drop_part: 2,
            quote_drop_author_id: 'author-1',
            quoted_drop_id: 'quoted-drop-2',
            quoted_drop_part: 1,
            quoted_drop_author_id: 'quote-recipient',
            wave_id: 'wave-1'
          },
          {
            quote_drop_id: 'drop-1',
            quote_drop_part: 3,
            quote_drop_author_id: 'author-1',
            quoted_drop_id: 'quoted-drop-3',
            quoted_drop_part: 1,
            quoted_drop_author_id: 'quote-recipient',
            wave_id: 'wave-1'
          }
        ],
        mentionedIdentityIds: [
          'reply-recipient',
          'quote-recipient',
          'mention-recipient',
          'author-1'
        ],
        allDropsSubscriberIds: [
          'reply-recipient',
          'quote-recipient',
          'mention-recipient',
          'all-drops-recipient',
          'author-1'
        ]
      },
      null,
      { connection: {} as any }
    );

    expect(
      identityNotificationsDb.findIdentitiesNotifiedForDropCreation
    ).toHaveBeenCalledWith('wave-1', 'drop-1', {});
    expect(
      identityNotificationsDb.insertManyNotifications
    ).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          identity_id: 'reply-recipient',
          cause: IdentityNotificationCause.DROP_REPLIED
        }),
        expect.objectContaining({
          identity_id: 'quote-recipient',
          cause: IdentityNotificationCause.DROP_QUOTED
        }),
        expect.objectContaining({
          identity_id: 'mention-recipient',
          cause: IdentityNotificationCause.IDENTITY_MENTIONED
        }),
        expect.objectContaining({
          identity_id: 'all-drops-recipient',
          cause: IdentityNotificationCause.ALL_DROPS
        })
      ],
      {}
    );
  });

  it('a mention reaches the author of a drop made on the 6529 Network when the reply to it can not be stored', async () => {
    // Its 6529.io id is its 66-character chain id, which the reply
    // notification's related_drop_2_id can't hold yet.
    const chainDrop = `0x${'cd'.repeat(32)}`;
    const reply = '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10';
    const identityNotificationsDb = {
      findIdentitiesNotifiedForDropCreation: jest.fn().mockResolvedValue([]),
      insertManyNotifications: jest.fn().mockResolvedValue([1])
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    const warn = jest
      .spyOn(Logger.get(UserNotifier.name), 'warn')
      .mockImplementation(() => undefined);

    await notifier.notifyWaveDropCreatedRecipients(
      {
        waveId: 'wave-1',
        dropId: reply,
        relatedIdentityId: 'replier',
        replyNotification: {
          reply_drop_id: reply,
          reply_drop_author_id: 'replier',
          replied_drop_id: chainDrop,
          replied_drop_part: 1,
          replied_drop_author_id: 'author',
          wave_id: 'wave-1'
        },
        quoteNotifications: [],
        mentionedIdentityIds: ['author'],
        allDropsSubscriberIds: ['author', 'subscriber']
      },
      null,
      { connection: {} as any }
    );

    expect(
      identityNotificationsDb.insertManyNotifications
    ).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          identity_id: 'author',
          cause: IdentityNotificationCause.IDENTITY_MENTIONED,
          related_drop_id: reply,
          related_drop_2_id: null
        }),
        expect.objectContaining({
          identity_id: 'subscriber',
          cause: IdentityNotificationCause.ALL_DROPS
        })
      ],
      {}
    );
    expect(warn).toHaveBeenCalledWith(
      `Notification DROP_REPLIED to author left out: drop ${chainDrop} is longer than 50 characters`
    );
  });

  it('an all-drops notice reaches the author of a drop made on the 6529 Network quoted in a new drop', async () => {
    const chainDrop = `0x${'ce'.repeat(32)}`;
    const identityNotificationsDb = {
      findIdentitiesNotifiedForDropCreation: jest.fn().mockResolvedValue([]),
      insertManyNotifications: jest.fn().mockResolvedValue([1])
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    jest
      .spyOn(Logger.get(UserNotifier.name), 'warn')
      .mockImplementation(() => undefined);

    await notifier.notifyWaveDropCreatedRecipients(
      {
        waveId: 'wave-1',
        dropId: 'drop-1',
        relatedIdentityId: 'quoter',
        replyNotification: null,
        quoteNotifications: [
          {
            quote_drop_id: 'drop-1',
            quote_drop_part: 1,
            quote_drop_author_id: 'quoter',
            quoted_drop_id: chainDrop,
            quoted_drop_part: 1,
            quoted_drop_author_id: 'author',
            wave_id: 'wave-1'
          }
        ],
        mentionedIdentityIds: [],
        allDropsSubscriberIds: ['author']
      },
      null,
      { connection: {} as any }
    );

    expect(
      identityNotificationsDb.insertManyNotifications
    ).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          identity_id: 'author',
          cause: IdentityNotificationCause.ALL_DROPS,
          related_drop_id: 'drop-1'
        })
      ],
      {}
    );
  });

  it('does not repeat any creation notification for an already notified recipient', async () => {
    const identityNotificationsDb = {
      findIdentitiesNotifiedForDropCreation: jest
        .fn()
        .mockResolvedValue(['existing-recipient']),
      insertManyNotifications: jest.fn().mockResolvedValue([1])
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);

    await notifier.notifyWaveDropCreatedRecipients(
      {
        waveId: 'wave-1',
        dropId: 'drop-1',
        relatedIdentityId: 'author-1',
        replyNotification: {
          reply_drop_id: 'drop-1',
          reply_drop_author_id: 'author-1',
          replied_drop_id: 'replied-drop',
          replied_drop_part: 1,
          replied_drop_author_id: 'existing-recipient',
          wave_id: 'wave-1'
        },
        quoteNotifications: [],
        mentionedIdentityIds: ['existing-recipient', 'new-recipient'],
        allDropsSubscriberIds: ['existing-recipient', 'new-recipient']
      },
      null,
      { connection: {} as any }
    );

    expect(
      identityNotificationsDb.insertManyNotifications
    ).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          identity_id: 'new-recipient',
          cause: IdentityNotificationCause.IDENTITY_MENTIONED
        })
      ],
      {}
    );
  });

  it('queues all-message, reply, and mention notifications in a three-person private DM', async () => {
    const insertedBatches: NewIdentityNotification[][] = [];
    const identityNotificationsDb: Pick<
      IdentityNotificationsDb,
      'findIdentitiesNotifiedForDropCreation' | 'insertManyNotifications'
    > = {
      findIdentitiesNotifiedForDropCreation: jest.fn().mockResolvedValue([]),
      insertManyNotifications: jest
        .fn()
        .mockImplementation(
          async (notifications: NewIdentityNotification[]) => {
            insertedBatches.push(notifications);
            return notifications.map(
              (_, index) => insertedBatches.length * 10 + index
            );
          }
        )
    };
    const notifier = new UserNotifier(
      identityNotificationsDb as IdentityNotificationsDb
    );
    const connection: ConnectionWrapper<unknown> = { connection: {} };
    const visibilityGroupId = 'dm-phoebeumzz-prxt0-notprxt0';

    await expect(
      notifier.notifyWaveDropCreatedRecipients(
        {
          waveId: 'group-dm-wave',
          dropId: 'normal-message',
          relatedIdentityId: 'prxt0',
          replyNotification: null,
          quoteNotifications: [],
          mentionedIdentityIds: [],
          allDropsSubscriberIds: ['phoebeumzz', 'notprxt0']
        },
        visibilityGroupId,
        { connection }
      )
    ).resolves.toEqual([10, 11]);

    await expect(
      notifier.notifyWaveDropCreatedRecipients(
        {
          waveId: 'group-dm-wave',
          dropId: 'reply-message',
          relatedIdentityId: 'prxt0',
          replyNotification: {
            reply_drop_id: 'reply-message',
            reply_drop_author_id: 'prxt0',
            replied_drop_id: 'phoebe-message',
            replied_drop_part: 1,
            replied_drop_author_id: 'phoebeumzz',
            wave_id: 'group-dm-wave'
          },
          quoteNotifications: [],
          mentionedIdentityIds: [],
          allDropsSubscriberIds: []
        },
        visibilityGroupId,
        { connection }
      )
    ).resolves.toEqual([20]);

    await expect(
      notifier.notifyWaveDropCreatedRecipients(
        {
          waveId: 'group-dm-wave',
          dropId: 'mention-message',
          relatedIdentityId: 'prxt0',
          replyNotification: null,
          quoteNotifications: [],
          mentionedIdentityIds: ['notprxt0'],
          allDropsSubscriberIds: []
        },
        visibilityGroupId,
        { connection }
      )
    ).resolves.toEqual([30]);

    expect(insertedBatches).toEqual([
      [
        expect.objectContaining({
          identity_id: 'phoebeumzz',
          cause: IdentityNotificationCause.ALL_DROPS,
          visibility_group_id: visibilityGroupId
        }),
        expect.objectContaining({
          identity_id: 'notprxt0',
          cause: IdentityNotificationCause.ALL_DROPS,
          visibility_group_id: visibilityGroupId
        })
      ],
      [
        expect.objectContaining({
          identity_id: 'phoebeumzz',
          cause: IdentityNotificationCause.DROP_REPLIED,
          visibility_group_id: visibilityGroupId
        })
      ],
      [
        expect.objectContaining({
          identity_id: 'notprxt0',
          cause: IdentityNotificationCause.IDENTITY_MENTIONED,
          visibility_group_id: visibilityGroupId
        })
      ]
    ]);
  });
});

describe('UserNotifier notifyOfSubscriptionCoverage', () => {
  it('stores an actorless notification in the supplied transaction', async () => {
    const identityNotificationsDb = {
      insertManyNotifications: jest.fn().mockResolvedValue([77])
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    const connection = {} as any;
    const data = {
      recipient_profile_id: 'stale-profile',
      profile_handle: 'alice',
      status: 'RUNNING_LOW' as const,
      consolidation_key: '0xabc-0xdef',
      mint_capacity: 3,
      allocated_mints: 3,
      fully_funded_drops: 3,
      funded_through: {
        token_id: 530,
        mint_at: '2026-08-17T00:00:00.000Z'
      },
      next_unfunded: {
        token_id: 531,
        mint_at: '2026-08-24T00:00:00.000Z',
        requested_mints: 1,
        funded_mints: 0,
        missing_mints: 1
      },
      minimum_top_up_eth: '0.06529',
      top_up_deadline: null,
      calculation_version: 1,
      forecast_fingerprint: 'risk-531-x1'
    };

    await expect(
      notifier.notifyOfSubscriptionCoverage('recipient-1', data, connection)
    ).resolves.toEqual([77]);

    expect(
      identityNotificationsDb.insertManyNotifications
    ).toHaveBeenCalledWith(
      [
        {
          identity_id: 'recipient-1',
          additional_identity_id: null,
          related_drop_id: null,
          related_drop_part_no: null,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE,
          additional_data: {
            ...data,
            recipient_profile_id: 'recipient-1'
          },
          wave_id: null,
          visibility_group_id: null
        }
      ],
      connection
    );
  });
});

describe('UserNotifier notifyOfDropVote', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores vote change with the new vote total', async () => {
    const identityNotificationsDb = {
      insertNotification: jest.fn()
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    const connection = {} as any;

    await notifier.notifyOfDropVote(
      {
        voter_id: 'voter-1',
        drop_id: 'drop-1',
        drop_author_id: 'author-1',
        vote: 171,
        vote_change: -1030,
        total_vote: 12345,
        wave_id: 'wave-1'
      },
      null,
      connection
    );

    expect(identityNotificationsDb.insertNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: IdentityNotificationCause.DROP_VOTED,
        additional_data: {
          vote: 171,
          vote_change: -1030,
          total_vote: 12345
        }
      }),
      connection
    );
  });

  it('skips self-vote notifications', async () => {
    const identityNotificationsDb = {
      insertNotification: jest.fn()
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);

    await notifier.notifyOfDropVote(
      {
        voter_id: 'profile-1',
        drop_id: 'drop-1',
        drop_author_id: 'profile-1',
        vote: 171,
        vote_change: -1030,
        total_vote: 12345,
        wave_id: 'wave-1'
      },
      null,
      {} as any
    );

    expect(identityNotificationsDb.insertNotification).not.toHaveBeenCalled();
  });

  it('stores the rater REP rating', async () => {
    const identityNotificationsDb = {
      insertNotification: jest.fn()
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    const connection = {} as any;

    await notifier.notifyOfIdentityRep(
      {
        rater_id: 'rater-1',
        rated_id: 'rated-1',
        amount: -1030,
        rater_rating: 171,
        total: 12345,
        category: 'Memes'
      },
      connection
    );

    expect(identityNotificationsDb.insertNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: IdentityNotificationCause.IDENTITY_REP,
        additional_data: expect.objectContaining({
          rater_rating: 171
        })
      }),
      connection
    );
  });

  it('stores the rater NIC rating', async () => {
    const identityNotificationsDb = {
      insertNotification: jest.fn()
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    const connection = {} as any;

    await notifier.notifyOfIdentityNic(
      {
        rater_id: 'rater-1',
        rated_id: 'rated-1',
        amount: -1030,
        rater_rating: 171,
        total: 12345
      },
      connection
    );

    expect(identityNotificationsDb.insertNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: IdentityNotificationCause.IDENTITY_NIC,
        additional_data: expect.objectContaining({
          rater_rating: 171
        })
      }),
      connection
    );
  });

  it('stores the proxy who set a REP or NIC rating, and no proxy key without one', async () => {
    const identityNotificationsDb = {
      insertNotification: jest.fn()
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    const connection = {} as any;
    const change = {
      rater_id: 'rater-1',
      rated_id: 'rated-1',
      amount: 5,
      rater_rating: 5,
      total: 50
    };

    await notifier.notifyOfIdentityRep(
      { ...change, category: 'Memes', proxy_id: 'proxy-1' },
      connection
    );
    await notifier.notifyOfIdentityNic(
      { ...change, proxy_id: 'proxy-1' },
      connection
    );
    await notifier.notifyOfIdentityNic(
      { ...change, proxy_id: null },
      connection
    );

    const stored = identityNotificationsDb.insertNotification.mock.calls.map(
      ([it]) => [
        it.cause,
        it.identity_id,
        it.additional_identity_id,
        it.additional_data
      ]
    );
    expect(stored).toEqual([
      [
        IdentityNotificationCause.IDENTITY_REP,
        'rated-1',
        'rater-1',
        {
          amount: 5,
          rater_rating: 5,
          total: 50,
          category: 'Memes',
          proxy_id: 'proxy-1'
        }
      ],
      [
        IdentityNotificationCause.IDENTITY_NIC,
        'rated-1',
        'rater-1',
        { amount: 5, rater_rating: 5, total: 50, proxy_id: 'proxy-1' }
      ],
      [
        IdentityNotificationCause.IDENTITY_NIC,
        'rated-1',
        'rater-1',
        { amount: 5, rater_rating: 5, total: 50 }
      ]
    ]);
    expect(stored[2][3]).not.toHaveProperty('proxy_id');
  });
});

describe('UserNotifier notifyOfDropPollVote', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores selected poll options for the drop author', async () => {
    const identityNotificationsDb = {
      insertNotification: jest.fn()
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);
    const connection = {} as any;

    await notifier.notifyOfDropPollVote(
      {
        voter_id: 'voter-1',
        drop_id: 'drop-1',
        drop_author_id: 'author-1',
        poll_options: [
          { option_no: 1, option_string: 'First' },
          { option_no: 3, option_string: 'Third' }
        ],
        wave_id: 'wave-1'
      },
      'visibility-group',
      connection
    );

    expect(identityNotificationsDb.insertNotification).toHaveBeenCalledWith(
      {
        identity_id: 'author-1',
        additional_identity_id: 'voter-1',
        related_drop_id: 'drop-1',
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        cause: IdentityNotificationCause.DROP_POLL_VOTED,
        additional_data: {
          poll_options: [
            { option_no: 1, option_string: 'First' },
            { option_no: 3, option_string: 'Third' }
          ]
        },
        wave_id: 'wave-1',
        visibility_group_id: 'visibility-group'
      },
      connection
    );
  });

  it('skips poll vote notifications for the author voting on their own poll', async () => {
    const identityNotificationsDb = {
      insertNotification: jest.fn()
    };
    const notifier = new UserNotifier(identityNotificationsDb as any);

    await notifier.notifyOfDropPollVote(
      {
        voter_id: 'profile-1',
        drop_id: 'drop-1',
        drop_author_id: 'profile-1',
        poll_options: [{ option_no: 1, option_string: 'First' }],
        wave_id: 'wave-1'
      },
      null,
      {} as any
    );

    expect(identityNotificationsDb.insertNotification).not.toHaveBeenCalled();
  });
});
