import { requestDeviceBadgeRefresh } from '@/api/push-notifications/push-notifications.service';
import { AuthenticationContext } from '@/auth-context';
import { ApiDropGroupMention } from '@/api/generated/models/ApiDropGroupMention';
import { ApiNotificationCause } from '@/api/generated/models/ApiNotificationCause';
import { ApiSubscriptionCoverageStatus } from '@/api/generated/models/ApiSubscriptionCoverageStatus';
import { NotificationsApiService } from '@/api/notifications/notifications.api.service';
import { IdentityNotificationCause } from '@/entities/IIdentityNotification';
import { DropGroupMention } from '@/entities/IWaveGroupNotificationSubscription';
import { NotFoundException } from '@/exceptions';
import { DbPoolName } from '@/db-query.options';
import {
  anonymousCompetitionAuthor,
  competitionAnonymityService
} from '@/competitions/competition-anonymity';
import { ratingProxyVisibility } from '@/api/notifications/rating-proxy-visibility';
import { Logger } from '@/logging';

jest.mock('@/api/push-notifications/push-notifications.service', () => ({
  requestDeviceBadgeRefresh: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('@/api/waves/wave-unread-cache', () => ({
  // After-commit bumps from the DB chokepoints (drop insert/delete, reader
  // metrics, wave insert, blocks and mutes).
  invalidateWaveUnreadCacheForWaveAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForWavesAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForReaderWaveAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForReaderAfterCommit: jest
    .fn()
    .mockResolvedValue(undefined),
  invalidateWaveUnreadCacheForReaderWave: jest.fn().mockResolvedValue(undefined)
}));

beforeEach(() => {
  jest
    .spyOn(competitionAnonymityService, 'hiddenDropIds')
    .mockResolvedValue(new Set());
  jest
    .spyOn(ratingProxyVisibility, 'hiddenProxyIds')
    .mockResolvedValue(new Set());
});
afterEach(() => jest.restoreAllMocks());

describe('NotificationsApiService V2 notifications', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeIdentity(
    id: string,
    handle: string,
    pfp: string,
    subscribed?: boolean
  ) {
    return {
      id,
      handle,
      pfp,
      primary_address: `0x${id}`,
      level: 1,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 0
      },
      context_profile_context:
        subscribed === undefined ? undefined : { subscribed }
    };
  }

  function createService() {
    const notificationsReader = {
      getNotificationsForIdentity: jest.fn().mockResolvedValue({
        notifications: [],
        total_unread: 0
      }),
      countUnreadForIdentity: jest.fn().mockResolvedValue(5)
    };
    const userGroupsService = {
      getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue(['group-1'])
    };
    const identityFetcher = {
      getApiIdentityOverviewsByIds: jest.fn().mockResolvedValue({})
    };
    const dropsService = {
      findDropsV2ByIds: jest.fn().mockResolvedValue({})
    };
    const wavesApiDb = {
      findWavesByIds: jest.fn().mockResolvedValue([])
    };
    const apiWaveOverviewMapper = {
      mapWaves: jest.fn().mockResolvedValue({})
    };
    const reactionsDb = {
      getReactionProfilesByDropId: jest.fn().mockResolvedValue([])
    };
    const service = new NotificationsApiService(
      notificationsReader as any,
      userGroupsService as any,
      identityFetcher as any,
      dropsService as any,
      {} as any,
      {} as any,
      wavesApiDb as any,
      {} as any,
      reactionsDb as any,
      apiWaveOverviewMapper as any
    );
    return {
      service,
      notificationsReader,
      userGroupsService,
      identityFetcher,
      dropsService,
      wavesApiDb,
      apiWaveOverviewMapper,
      reactionsDb
    };
  }

  it('counts unread notifications without loading or mapping any', async () => {
    const {
      service,
      notificationsReader,
      userGroupsService,
      dropsService,
      identityFetcher,
      wavesApiDb
    } = createService();
    const authenticationContext = {
      getActingAsId: () => 'profile-1'
    } as any;
    const timer = { start: jest.fn(), stop: jest.fn() } as any;

    await expect(
      service.getUnreadNotificationsCountV2(
        { include_competitions: true },
        authenticationContext,
        { timer, authenticationContext }
      )
    ).resolves.toEqual({ unread_count: 5 });

    expect(userGroupsService.getGroupsUserIsEligibleFor).toHaveBeenCalledWith(
      'profile-1',
      timer
    );
    expect(notificationsReader.countUnreadForIdentity).toHaveBeenCalledWith({
      identity_id: 'profile-1',
      eligible_group_ids: ['group-1'],
      include_competitions: true
    });
    expect(
      notificationsReader.getNotificationsForIdentity
    ).not.toHaveBeenCalled();
    expect(dropsService.findDropsV2ByIds).not.toHaveBeenCalled();
    expect(identityFetcher.getApiIdentityOverviewsByIds).not.toHaveBeenCalled();
    expect(wavesApiDb.findWavesByIds).not.toHaveBeenCalled();
  });

  it.each(
    [
      {
        cause: IdentityNotificationCause.IDENTITY_MENTIONED,
        data: {
          mentioner_identity_id: 'author',
          drop_id: 'entry',
          wave_id: 'wave'
        }
      },
      {
        cause: IdentityNotificationCause.DROP_QUOTED,
        data: {
          quote_drop_author_id: 'author',
          quote_drop_id: 'entry',
          quoted_drop_id: 'parent',
          wave_id: 'wave'
        }
      },
      {
        cause: IdentityNotificationCause.DROP_REPLIED,
        data: {
          reply_drop_author_id: 'author',
          reply_drop_id: 'entry',
          replied_drop_id: 'parent',
          wave_id: 'wave'
        }
      },
      {
        cause: IdentityNotificationCause.ALL_DROPS,
        data: {
          additional_identity_id: 'author',
          drop_id: 'entry',
          wave_id: 'wave'
        }
      },
      {
        cause: IdentityNotificationCause.PRIORITY_ALERT,
        data: {
          additional_identity_id: 'author',
          drop_id: 'entry',
          wave_id: 'wave'
        }
      }
    ].flatMap((notification) => [
      { ...notification, hydratedAfterReveal: false },
      { ...notification, hydratedAfterReveal: true }
    ])
  )(
    'keeps the durable anonymous $cause actor when hydratedAfterReveal=$hydratedAfterReveal',
    async ({ cause, data, hydratedAfterReveal }) => {
      jest
        .mocked(competitionAnonymityService.hiddenDropIds)
        .mockResolvedValue(new Set(['entry']));
      const { service, notificationsReader, dropsService, identityFetcher } =
        createService();
      const author = makeIdentity(
        'author',
        'private-handle',
        'private-picture'
      );
      notificationsReader.getNotificationsForIdentity.mockResolvedValue({
        notifications: [{ id: 1, created_at: 1, read_at: null, cause, data }],
        total_unread: 1
      });
      identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
        author
      });
      dropsService.findDropsV2ByIds.mockResolvedValue({
        entry: {
          id: 'entry',
          author: hydratedAfterReveal
            ? author
            : anonymousCompetitionAuthor(author, 'entry')
        },
        parent: {
          id: 'parent',
          author: makeIdentity(
            'parent-author',
            'parent-handle',
            'parent-picture'
          )
        }
      });
      const authenticationContext =
        AuthenticationContext.fromProfileId('reader');
      const response = await service.getNotificationsV2(
        {
          id_less_than: null,
          limit: 10,
          cause: null,
          cause_exclude: null,
          unread_only: false
        },
        authenticationContext,
        { authenticationContext }
      );
      expect(response.notifications).toHaveLength(1);
      expect(response.notifications[0].related_identity).toMatchObject({
        handle: 'Anonymous',
        is_anonymous: true
      });
      expect(
        JSON.stringify(response.notifications[0].related_identity)
      ).not.toContain('private-');
      if (!hydratedAfterReveal) {
        expect(JSON.stringify(response.notifications)).not.toContain(
          'private-'
        );
      }
    }
  );

  it('leaves out a returned-credit notice with a reason this build does not know', async () => {
    const { service, notificationsReader, dropsService, identityFetcher } =
      createService();
    const data = (reason: string) => ({
      event_id: `release-${reason}`,
      reason,
      wave_id: 'wave',
      competition_id: 'competition',
      competition_title: 'Main Stage',
      entry_id: 'entry',
      drop_id: 'drop',
      submission_title: 'Freedom To Transcend',
      credit_type: 'TDH',
      amount: 500,
      released_at: 1000
    });
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 1,
          created_at: 2000,
          read_at: null,
          cause: IdentityNotificationCause.VOTING_CREDITS_RETURNED,
          data: data('A_FUTURE_REASON')
        },
        {
          id: 2,
          created_at: 2001,
          read_at: null,
          cause: IdentityNotificationCause.VOTING_CREDITS_RETURNED,
          data: data('AUTHOR_EDITED')
        }
      ],
      total_unread: 2
    });
    const authenticationContext = AuthenticationContext.fromProfileId('voter');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );
    // A rolled-back build skips the newer reason instead of failing the page.
    expect(result.notifications.map((item) => item.id)).toEqual([2]);
    // The V1 list does the same.
    (dropsService as any).findDropsByIds = jest.fn().mockResolvedValue([]);
    (identityFetcher as any).getOverviewsByIds = jest
      .fn()
      .mockResolvedValue({});
    const v1 = await service.getNotifications(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext
    );
    expect(v1.notifications.map((item) => item.id)).toEqual([2]);
  });

  it('maps returned-credit snapshots without loading deleted drops or an actor', async () => {
    const { service, notificationsReader, dropsService, identityFetcher } =
      createService();
    const data = {
      event_id: 'release',
      reason: 'AUTHOR_DELETED',
      wave_id: 'wave',
      competition_id: 'competition',
      competition_title: 'Main Stage',
      entry_id: 'entry',
      drop_id: 'deleted',
      submission_title: 'Freedom To Transcend',
      credit_type: 'TDH',
      amount: 500,
      released_at: 1000
    };
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 1,
          created_at: 2000,
          read_at: null,
          cause: IdentityNotificationCause.VOTING_CREDITS_RETURNED,
          data
        }
      ],
      total_unread: 1
    });
    const authenticationContext = AuthenticationContext.fromProfileId('voter');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );
    expect(result.notifications[0]).toMatchObject({
      cause: ApiNotificationCause.VotingCreditsReturned,
      related_identity: null,
      related_drops: [],
      additional_context: data
    });
    expect(dropsService.findDropsV2ByIds).toHaveBeenCalledWith(
      [],
      expect.anything()
    );
    expect(identityFetcher.getApiIdentityOverviewsByIds).toHaveBeenCalledWith(
      [],
      expect.anything()
    );
  });

  it('maps V2 notifications with ApiIdentityOverview and ApiDropV2', async () => {
    const { service, notificationsReader, identityFetcher, dropsService } =
      createService();
    const subscriber = makeIdentity(
      'subscriber-profile-1',
      'alice',
      'alice.png'
    );
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 1,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_SUBSCRIBED,
          data: {
            subscriber_id: 'subscriber-profile-1',
            subscribed_to: 'viewer-1'
          }
        }
      ],
      total_unread: 2
    });
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'subscriber-profile-1': subscriber
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    expect(dropsService.findDropsV2ByIds).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ authenticationContext })
    );
    expect(identityFetcher.getApiIdentityOverviewsByIds).toHaveBeenCalledWith(
      ['subscriber-profile-1'],
      expect.objectContaining({ authenticationContext })
    );
    expect(result).toEqual({
      notifications: [
        {
          id: 1,
          created_at: 1000,
          read_at: null,
          cause: ApiNotificationCause.IdentitySubscribed,
          related_identity: subscriber,
          related_drops: [],
          additional_context: {}
        }
      ],
      unread_count: 2
    });
  });

  it('names the proxy who set a REP or NIC rating in V2, when its identity is found', async () => {
    const { service, notificationsReader, identityFetcher } = createService();
    const rater = makeIdentity('rater-1', 'bob', 'bob.png');
    const proxy = makeIdentity('proxy-1', 'carol', 'carol.png');
    const change = {
      rater_id: 'rater-1',
      rated_id: 'viewer-1',
      amount: 5,
      rater_rating: 5,
      total: 50
    };
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 1,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_REP,
          data: { ...change, category: 'Memes', proxy_id: 'proxy-1' }
        },
        {
          id: 2,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_NIC,
          data: { ...change, proxy_id: 'proxy-1' }
        },
        {
          id: 3,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_NIC,
          data: change
        },
        {
          id: 4,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_NIC,
          data: { ...change, proxy_id: 'gone-1' }
        }
      ],
      total_unread: 4
    });
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'rater-1': rater,
      'proxy-1': proxy,
      // The fetcher's overview of an id with no identity found.
      'gone-1': {
        id: 'gone-1',
        primary_address: 'UNKNOWN',
        level: 0,
        classification: 'PSEUDONYM',
        badges: { artist_of_main_stage_submissions: 0, artist_of_memes: 0 }
      }
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    const [ids] = identityFetcher.getApiIdentityOverviewsByIds.mock.calls[0];
    expect(Array.from(new Set(ids)).sort()).toEqual([
      'gone-1',
      'proxy-1',
      'rater-1'
    ]);
    expect(
      result.notifications.map((it) => [
        it.id,
        it.related_identity,
        it.additional_context
      ])
    ).toEqual([
      [
        1,
        rater,
        { amount: 5, rater_rating: 5, total: 50, category: 'Memes', proxy }
      ],
      [2, rater, { amount: 5, rater_rating: 5, total: 50, proxy }],
      [3, rater, { amount: 5, rater_rating: 5, total: 50 }],
      // Its profile not found: the rater only.
      [4, rater, { amount: 5, rater_rating: 5, total: 50 }]
    ]);
    // A REP and a NIC notification in full.
    expect(result.notifications.slice(0, 2)).toEqual([
      {
        id: 1,
        created_at: 1000,
        read_at: null,
        cause: ApiNotificationCause.IdentityRep,
        related_identity: rater,
        related_drops: [],
        additional_context: {
          amount: 5,
          rater_rating: 5,
          total: 50,
          category: 'Memes',
          proxy
        }
      },
      {
        id: 2,
        created_at: 1000,
        read_at: null,
        cause: ApiNotificationCause.IdentityNic,
        related_identity: rater,
        related_drops: [],
        additional_context: { amount: 5, rater_rating: 5, total: 50, proxy }
      }
    ]);
    expect(result.notifications[2].additional_context).not.toHaveProperty(
      'proxy'
    );
    expect(result.notifications[3].additional_context).not.toHaveProperty(
      'proxy'
    );
  });

  it('leaves out a proxy the recipient muted or blocked in V2, keeping the rating by its rater', async () => {
    const { service, notificationsReader, identityFetcher } = createService();
    const rater = makeIdentity('rater-1', 'bob', 'bob.png');
    const shown = makeIdentity('proxy-1', 'carol', 'carol.png');
    const hidden = makeIdentity('muted-1', 'dave', 'dave.png');
    const change = {
      rater_id: 'rater-1',
      rated_id: 'viewer-1',
      amount: 5,
      rater_rating: 5,
      total: 50
    };
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 1,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_REP,
          data: { ...change, category: 'Memes', proxy_id: 'muted-1' }
        },
        {
          id: 2,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_NIC,
          data: { ...change, proxy_id: 'proxy-1' }
        },
        {
          id: 3,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_NIC,
          data: { ...change, proxy_id: 'muted-1' }
        }
      ],
      total_unread: 3
    });
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'rater-1': rater,
      'proxy-1': shown,
      'muted-1': hidden
    });
    const hiddenProxyIds = jest
      .mocked(ratingProxyVisibility.hiddenProxyIds)
      .mockResolvedValue(new Set(['muted-1']));

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    expect(hiddenProxyIds.mock.calls).toEqual([
      ['viewer-1', ['muted-1', 'proxy-1']]
    ]);
    expect(
      result.notifications.map((it) => [
        it.id,
        it.related_identity,
        it.additional_context
      ])
    ).toEqual([
      [1, rater, { amount: 5, rater_rating: 5, total: 50, category: 'Memes' }],
      [2, rater, { amount: 5, rater_rating: 5, total: 50, proxy: shown }],
      [3, rater, { amount: 5, rater_rating: 5, total: 50 }]
    ]);
    expect(result.notifications[0].additional_context).not.toHaveProperty(
      'proxy'
    );
    expect(result.notifications[2].additional_context).not.toHaveProperty(
      'proxy'
    );
  });

  it('names no proxy on a V2 page when it cannot read whether the recipient muted or blocked one, and returns the page', async () => {
    const { service, notificationsReader, identityFetcher } = createService();
    const rater = makeIdentity('rater-1', 'bob', 'bob.png');
    const change = {
      rater_id: 'rater-1',
      rated_id: 'viewer-1',
      amount: 5,
      rater_rating: 5,
      total: 50
    };
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 1,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_REP,
          data: { ...change, category: 'Memes', proxy_id: 'proxy-1' }
        },
        {
          id: 2,
          created_at: 1000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_NIC,
          data: { ...change, proxy_id: 'proxy-2' }
        }
      ],
      total_unread: 2
    });
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'rater-1': rater,
      'proxy-1': makeIdentity('proxy-1', 'carol', 'carol.png'),
      'proxy-2': makeIdentity('proxy-2', 'dave', 'dave.png')
    });
    jest
      .mocked(ratingProxyVisibility.hiddenProxyIds)
      .mockRejectedValue(new Error('db down'));
    const warn = jest.spyOn(Logger.get('NotificationsApiService'), 'warn');

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    expect(
      result.notifications.map((it) => [
        it.id,
        it.related_identity,
        it.additional_context
      ])
    ).toEqual([
      [1, rater, { amount: 5, rater_rating: 5, total: 50, category: 'Memes' }],
      [2, rater, { amount: 5, rater_rating: 5, total: 50 }]
    ]);
    expect(warn.mock.calls).toEqual([
      [
        '[PROXY MUTES NOT READ] [RECIPIENT viewer-1] Leaving out 2 proxies: Error: db down'
      ]
    ]);
  });

  it('adds related wave overview to V2 notifications with a wave id', async () => {
    const {
      service,
      notificationsReader,
      identityFetcher,
      wavesApiDb,
      apiWaveOverviewMapper
    } = createService();
    const creator = makeIdentity('creator-1', 'creator', 'creator.png');
    const waveEntity = { id: 'wave-1' };
    const waveOverview = {
      id: 'wave-1',
      name: 'Wave 1',
      last_drop_time: 3000,
      created_at: 1000,
      subscribers_count: 12,
      has_competition: false,
      is_dm_wave: false,
      links_disabled: false,
      description_drop: {},
      total_drops_count: 3,
      is_private: false
    };
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 3,
          created_at: 5000,
          read_at: null,
          cause: IdentityNotificationCause.WAVE_CREATED,
          data: {
            wave_id: 'wave-1',
            created_by: 'creator-1'
          }
        }
      ],
      total_unread: 1
    });
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'creator-1': creator
    });
    wavesApiDb.findWavesByIds.mockResolvedValue([waveEntity]);
    apiWaveOverviewMapper.mapWaves.mockResolvedValue({
      'wave-1': waveOverview
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    expect(wavesApiDb.findWavesByIds).toHaveBeenCalledWith(
      ['wave-1'],
      ['group-1'],
      undefined
    );
    expect(apiWaveOverviewMapper.mapWaves).toHaveBeenCalledWith(
      [waveEntity],
      expect.objectContaining({ authenticationContext })
    );
    expect(result).toEqual({
      notifications: [
        {
          id: 3,
          created_at: 5000,
          read_at: null,
          cause: ApiNotificationCause.WaveCreated,
          related_identity: creator,
          related_drops: [],
          related_wave: waveOverview,
          additional_context: {
            wave_id: 'wave-1'
          }
        }
      ],
      unread_count: 1
    });
  });

  it('adds matching reactors to DROP_REACTED additional context', async () => {
    const {
      service,
      notificationsReader,
      identityFetcher,
      dropsService,
      reactionsDb
    } = createService();
    const drop = { id: 'drop-1', content: 'v2 drop' };
    const reactorOne = makeIdentity('reactor-1', 'alice', 'alice.png', true);
    const reactorTwo = makeIdentity('reactor-2', 'bob', 'bob.png', false);
    const reactorForOtherReaction = makeIdentity(
      'reactor-3',
      'carol',
      'carol.png'
    );
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 7,
          created_at: 2000,
          read_at: null,
          cause: IdentityNotificationCause.DROP_REACTED,
          data: {
            profile_id: 'reactor-1',
            drop_id: 'drop-1',
            drop_author_id: 'author-1',
            reaction: 'LIKE',
            wave_id: 'wave-1'
          }
        }
      ],
      total_unread: 5
    });
    dropsService.findDropsV2ByIds.mockResolvedValue({
      'drop-1': drop
    });
    reactionsDb.getReactionProfilesByDropId.mockResolvedValue([
      { reaction: 'LIKE', profile_id: 'reactor-1' },
      { reaction: 'LIKE', profile_id: 'reactor-2' },
      { reaction: 'LOVE', profile_id: 'reactor-3' }
    ]);
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'reactor-1': reactorOne,
      'reactor-2': reactorTwo,
      'reactor-3': reactorForOtherReaction
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    expect(reactionsDb.getReactionProfilesByDropId).toHaveBeenCalledWith(
      'drop-1',
      'viewer-1',
      expect.objectContaining({ authenticationContext })
    );
    expect(dropsService.findDropsV2ByIds).toHaveBeenCalledWith(
      ['drop-1'],
      expect.objectContaining({ authenticationContext })
    );
    expect(identityFetcher.getApiIdentityOverviewsByIds).toHaveBeenCalledWith(
      ['reactor-1', 'reactor-2', 'reactor-3'],
      expect.objectContaining({ authenticationContext })
    );
    expect(result).toEqual({
      notifications: [
        {
          id: 7,
          created_at: 2000,
          read_at: null,
          cause: ApiNotificationCause.DropReacted,
          related_identity: reactorOne,
          related_drops: [drop],
          additional_context: {
            reaction: 'LIKE',
            reactors: [
              { handle: 'alice', pfp: 'alice.png', subscribed: true },
              { handle: 'bob', pfp: 'bob.png', subscribed: false }
            ]
          }
        }
      ],
      unread_count: 5
    });
    const reactors = result.notifications[0].additional_context.reactors ?? [];
    expect(reactors).toHaveLength(2);
    expect(Object.keys(reactors[0])).toEqual(['handle', 'pfp', 'subscribed']);
  });

  it('maps DROP_POLL_VOTED selected options into additional context', async () => {
    const { service, notificationsReader, identityFetcher, dropsService } =
      createService();
    const drop = { id: 'drop-1', content: 'poll drop' };
    const voter = makeIdentity('voter-1', 'alice', 'alice.png');
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 8,
          created_at: 2500,
          read_at: null,
          cause: IdentityNotificationCause.DROP_POLL_VOTED,
          data: {
            voter_id: 'voter-1',
            drop_id: 'drop-1',
            drop_author_id: 'author-1',
            poll_options: [
              { option_no: 1, option_string: 'First' },
              { option_no: 3, option_string: 'Third' }
            ],
            wave_id: 'wave-1'
          }
        }
      ],
      total_unread: 1
    });
    dropsService.findDropsV2ByIds.mockResolvedValue({
      'drop-1': drop
    });
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'voter-1': voter
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    expect(result).toEqual({
      notifications: [
        {
          id: 8,
          created_at: 2500,
          read_at: null,
          cause: ApiNotificationCause.DropPollVoted,
          related_identity: voter,
          related_drops: [drop],
          additional_context: {
            poll_options: [
              { option_no: 1, option_string: 'First' },
              { option_no: 3, option_string: 'Third' }
            ]
          }
        }
      ],
      unread_count: 1
    });
  });

  it('skips V2 notifications when a related drop is missing', async () => {
    const { service, notificationsReader, identityFetcher, dropsService } =
      createService();
    const subscriber = makeIdentity(
      'subscriber-profile-1',
      'alice',
      'alice.png'
    );
    const reactor = makeIdentity('reactor-1', 'bob', 'bob.png');
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 11,
          created_at: 3000,
          read_at: null,
          cause: IdentityNotificationCause.DROP_REACTED,
          data: {
            profile_id: 'reactor-1',
            drop_id: 'missing-drop',
            drop_author_id: 'author-1',
            reaction: 'LIKE',
            wave_id: 'wave-1'
          }
        },
        {
          id: 12,
          created_at: 4000,
          read_at: null,
          cause: IdentityNotificationCause.IDENTITY_SUBSCRIBED,
          data: {
            subscriber_id: 'subscriber-profile-1',
            subscribed_to: 'viewer-1'
          }
        }
      ],
      total_unread: 2
    });
    dropsService.findDropsV2ByIds.mockResolvedValue({});
    identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'reactor-1': reactor,
      'subscriber-profile-1': subscriber
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.getNotificationsV2(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext,
      { authenticationContext }
    );

    expect(dropsService.findDropsV2ByIds).toHaveBeenCalledWith(
      ['missing-drop'],
      expect.objectContaining({ authenticationContext })
    );
    expect(result).toEqual({
      notifications: [
        {
          id: 12,
          created_at: 4000,
          read_at: null,
          cause: ApiNotificationCause.IdentitySubscribed,
          related_identity: subscriber,
          related_drops: [],
          additional_context: {}
        }
      ],
      unread_count: 2
    });
  });

  it.each([
    ['v1', false],
    ['v1', true],
    ['v2', false],
    ['v2', true]
  ] as const)(
    'maps encrypted notifications in %s with sender present: %s',
    async (version, hasSender) => {
      const { service, notificationsReader, identityFetcher, dropsService } =
        createService();
      const sender = { id: 'sender-1', handle: 'alice' };
      const profiles = { [sender.id]: sender };
      identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue(profiles);
      Object.assign(identityFetcher, {
        getOverviewsByIds: jest.fn().mockResolvedValue(profiles)
      });
      Object.assign(dropsService, {
        findDropsByIds: jest.fn().mockResolvedValue({})
      });
      const data = {
        encrypted_group: `0x${'a'.repeat(64)}`,
        ...(hasSender ? { encrypted_message_seq: 2 } : {})
      };
      const notification = {
        id: 22,
        created_at: 6000,
        read_at: null,
        cause: IdentityNotificationCause.E2EE_MESSAGE,
        data: { ...data, ...(hasSender ? { sender_id: sender.id } : {}) }
      };
      notificationsReader.getNotificationsForIdentity.mockResolvedValue({
        notifications: [notification],
        total_unread: 1
      });
      const authenticationContext =
        AuthenticationContext.fromProfileId('viewer-1');
      const query = {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      };
      const result =
        version === 'v1'
          ? await service.getNotifications(query, authenticationContext)
          : await service.getNotificationsV2(query, authenticationContext, {
              authenticationContext
            });
      expect(result).toEqual({
        notifications: [
          {
            id: 22,
            created_at: 6000,
            read_at: null,
            cause: ApiNotificationCause.E2EeMessage,
            related_identity: hasSender ? sender : null,
            related_drops: [],
            additional_context: data
          }
        ],
        unread_count: 1
      });
    }
  );

  it('maps actorless subscription coverage notifications in V2', async () => {
    const { service, notificationsReader, identityFetcher, dropsService } =
      createService();
    const data = {
      recipient_profile_id: 'viewer-1',
      profile_handle: 'alice',
      status: 'RUNNING_LOW',
      consolidation_key: '0xabc',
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
    } as const;
    notificationsReader.getNotificationsForIdentity.mockResolvedValue({
      notifications: [
        {
          id: 20,
          created_at: 5000,
          read_at: null,
          cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE,
          data
        }
      ],
      total_unread: 1
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    await expect(
      service.getNotificationsV2(
        {
          id_less_than: null,
          limit: 10,
          cause: null,
          cause_exclude: null,
          unread_only: false
        },
        authenticationContext,
        { authenticationContext }
      )
    ).resolves.toEqual({
      notifications: [
        {
          id: 20,
          created_at: 5000,
          read_at: null,
          cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE,
          related_identity: null,
          related_drops: [],
          additional_context: {
            ...data,
            status: ApiSubscriptionCoverageStatus.RunningLow,
            funded_through: {
              ...data.funded_through,
              mint_at: new Date(data.funded_through.mint_at)
            },
            next_unfunded: {
              ...data.next_unfunded,
              mint_at: new Date(data.next_unfunded.mint_at)
            }
          }
        }
      ],
      unread_count: 1
    });
    expect(identityFetcher.getApiIdentityOverviewsByIds).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ authenticationContext })
    );
    expect(dropsService.findDropsV2ByIds).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ authenticationContext })
    );
  });
});

describe('NotificationsApiService V1 system notifications', () => {
  it('maps actorless subscription coverage notifications', async () => {
    const data = {
      recipient_profile_id: 'viewer-1',
      profile_handle: 'alice',
      status: 'ACTION_REQUIRED',
      consolidation_key: '0xabc',
      mint_capacity: 2,
      allocated_mints: 2,
      fully_funded_drops: 0,
      funded_through: null,
      next_unfunded: {
        token_id: 528,
        mint_at: '2026-08-03T00:00:00.000Z',
        requested_mints: 3,
        funded_mints: 2,
        missing_mints: 1
      },
      minimum_top_up_eth: '0.06529',
      top_up_deadline: null,
      calculation_version: 1,
      forecast_fingerprint: 'risk-528-x3'
    } as const;
    const notificationsReader = {
      getNotificationsForIdentity: jest.fn().mockResolvedValue({
        notifications: [
          {
            id: 21,
            created_at: 6000,
            read_at: null,
            cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE,
            data
          }
        ],
        total_unread: 1
      })
    };
    const userGroupsService = {
      getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
    };
    const identityFetcher = {
      getOverviewsByIds: jest.fn().mockResolvedValue({})
    };
    const dropsService = {
      findDropsByIds: jest.fn().mockResolvedValue({})
    };
    const service = new NotificationsApiService(
      notificationsReader as any,
      userGroupsService as any,
      identityFetcher as any,
      dropsService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');

    await expect(
      service.getNotifications(
        {
          id_less_than: null,
          limit: 10,
          cause: null,
          cause_exclude: null,
          unread_only: false
        },
        authenticationContext
      )
    ).resolves.toEqual({
      notifications: [
        {
          id: 21,
          created_at: 6000,
          read_at: null,
          cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE,
          related_identity: null,
          related_drops: [],
          additional_context: {
            ...data,
            status: ApiSubscriptionCoverageStatus.ActionRequired,
            next_unfunded: {
              ...data.next_unfunded,
              mint_at: new Date(data.next_unfunded.mint_at)
            }
          }
        }
      ],
      unread_count: 1
    });
    expect(identityFetcher.getOverviewsByIds).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ authenticationContext })
    );
    expect(dropsService.findDropsByIds).toHaveBeenCalledWith(
      [],
      authenticationContext
    );
  });

  it('names the proxy who set a REP or NIC rating in V1', async () => {
    const rater = { id: 'rater-1', handle: 'bob' };
    const proxy = { id: 'proxy-1', handle: 'carol' };
    const change = {
      rater_id: 'rater-1',
      rated_id: 'viewer-1',
      amount: 5,
      rater_rating: 5,
      total: 50,
      proxy_id: 'proxy-1'
    };
    const notificationsReader = {
      getNotificationsForIdentity: jest.fn().mockResolvedValue({
        notifications: [
          {
            id: 22,
            created_at: 7000,
            read_at: null,
            cause: IdentityNotificationCause.IDENTITY_REP,
            data: { ...change, category: 'Memes' }
          },
          {
            id: 23,
            created_at: 8000,
            read_at: 9000,
            cause: IdentityNotificationCause.IDENTITY_NIC,
            data: change
          }
        ],
        total_unread: 1
      })
    };
    const identityFetcher = {
      getOverviewsByIds: jest
        .fn()
        .mockResolvedValue({ 'rater-1': rater, 'proxy-1': proxy })
    };
    const service = new NotificationsApiService(
      notificationsReader as any,
      {
        getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
      } as any,
      identityFetcher as any,
      { findDropsByIds: jest.fn().mockResolvedValue({}) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');

    const result = await service.getNotifications(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext
    );

    expect(result.notifications).toEqual([
      {
        id: 22,
        created_at: 7000,
        read_at: null,
        cause: ApiNotificationCause.IdentityRep,
        related_identity: rater,
        related_drops: [],
        additional_context: {
          amount: 5,
          rater_rating: 5,
          total: 50,
          category: 'Memes',
          proxy
        }
      },
      {
        id: 23,
        created_at: 8000,
        read_at: 9000,
        cause: ApiNotificationCause.IdentityNic,
        related_identity: rater,
        related_drops: [],
        additional_context: { amount: 5, rater_rating: 5, total: 50, proxy }
      }
    ]);
    const [ids] = identityFetcher.getOverviewsByIds.mock.calls[0];
    expect(ids).toEqual(expect.arrayContaining(['rater-1', 'proxy-1']));
  });

  it('leaves out a proxy the recipient muted or blocked in V1', async () => {
    const rater = { id: 'rater-1', handle: 'bob' };
    const shown = { id: 'proxy-1', handle: 'carol' };
    const change = {
      rater_id: 'rater-1',
      rated_id: 'viewer-1',
      amount: 5,
      rater_rating: 5,
      total: 50
    };
    const notificationsReader = {
      getNotificationsForIdentity: jest.fn().mockResolvedValue({
        notifications: [
          {
            id: 22,
            created_at: 7000,
            read_at: null,
            cause: IdentityNotificationCause.IDENTITY_REP,
            data: { ...change, category: 'Memes', proxy_id: 'blocked-1' }
          },
          {
            id: 23,
            created_at: 8000,
            read_at: null,
            cause: IdentityNotificationCause.IDENTITY_NIC,
            data: { ...change, proxy_id: 'proxy-1' }
          }
        ],
        total_unread: 2
      })
    };
    const service = new NotificationsApiService(
      notificationsReader as any,
      {
        getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
      } as any,
      {
        getOverviewsByIds: jest.fn().mockResolvedValue({
          'rater-1': rater,
          'proxy-1': shown,
          'blocked-1': { id: 'blocked-1', handle: 'dave' }
        })
      } as any,
      { findDropsByIds: jest.fn().mockResolvedValue({}) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const hiddenProxyIds = jest
      .mocked(ratingProxyVisibility.hiddenProxyIds)
      .mockResolvedValue(new Set(['blocked-1']));
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');

    const result = await service.getNotifications(
      {
        id_less_than: null,
        limit: 10,
        cause: null,
        cause_exclude: null,
        unread_only: false
      },
      authenticationContext
    );

    expect(hiddenProxyIds.mock.calls).toEqual([
      ['viewer-1', ['blocked-1', 'proxy-1']]
    ]);
    expect(
      result.notifications.map((it) => [
        it.id,
        it.related_identity,
        it.additional_context
      ])
    ).toEqual([
      [22, rater, { amount: 5, rater_rating: 5, total: 50, category: 'Memes' }],
      [23, rater, { amount: 5, rater_rating: 5, total: 50, proxy: shown }]
    ]);
    expect(result.notifications[0].additional_context).not.toHaveProperty(
      'proxy'
    );
  });
});

describe('NotificationsApiService realtime invalidation', () => {
  beforeEach(() => jest.mocked(requestDeviceBadgeRefresh).mockClear());
  it('notifies the affected profile after read-state mutations succeed', async () => {
    const identityNotificationsDb = {
      updateNotificationReadAt: jest.fn().mockResolvedValue(undefined),
      markAllNotificationsAsRead: jest.fn().mockResolvedValue(undefined),
      markWaveNotificationsAsRead: jest.fn().mockResolvedValue(2)
    };
    const wavesApiDb = {
      findById: jest.fn().mockResolvedValue({ is_direct_message: false }),
      updateWaveReaderMetricLatestReadTimestamp: jest
        .fn()
        .mockResolvedValue(undefined)
    };
    const wsListenersNotifier = {
      notifyAboutIdentityNotificationsChanged: jest
        .fn()
        .mockResolvedValue(undefined)
    };
    const service = new NotificationsApiService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      identityNotificationsDb as any,
      {} as any,
      wavesApiDb as any,
      {} as any,
      {} as any,
      {} as any,
      wsListenersNotifier as any
    );

    await service.markNotificationAsRead({
      id: 1,
      identity_id: 'profile-1'
    });
    await service.markAllNotificationsAsRead('profile-1', {});
    await service.markWaveNotificationsAsRead(
      'wave-1',
      'profile-1',
      {},
      43,
      false
    );

    expect(requestDeviceBadgeRefresh).toHaveBeenCalledTimes(3);
    expect(jest.mocked(requestDeviceBadgeRefresh).mock.calls).toEqual([
      ['profile-1'],
      ['profile-1'],
      ['profile-1']
    ]);
    expect(
      jest.mocked(requestDeviceBadgeRefresh).mock.invocationCallOrder[0]
    ).toBeGreaterThan(
      identityNotificationsDb.updateNotificationReadAt.mock
        .invocationCallOrder[0]
    );
    expect(
      identityNotificationsDb.updateNotificationReadAt
    ).toHaveBeenCalledWith({
      id: 1,
      identity_id: 'profile-1',
      readAt: expect.any(Number)
    });
    expect(
      identityNotificationsDb.markWaveNotificationsAsRead
    ).toHaveBeenCalledWith('wave-1', 'profile-1', {});
    expect(wavesApiDb.findById).toHaveBeenCalledWith(
      'wave-1',
      undefined,
      DbPoolName.WRITE
    );
    expect(
      wavesApiDb.updateWaveReaderMetricLatestReadTimestamp
    ).toHaveBeenCalledWith('wave-1', 'profile-1', {});
    expect(
      wsListenersNotifier.notifyAboutIdentityNotificationsChanged
    ).toHaveBeenNthCalledWith(1, ['profile-1']);
    expect(
      wsListenersNotifier.notifyAboutIdentityNotificationsChanged
    ).toHaveBeenNthCalledWith(2, ['profile-1']);
    expect(
      wsListenersNotifier.notifyAboutIdentityNotificationsChanged
    ).toHaveBeenNthCalledWith(3, ['profile-1']);

    jest.mocked(requestDeviceBadgeRefresh).mockClear();
    identityNotificationsDb.updateNotificationReadAt.mockRejectedValueOnce(
      new Error('write failed')
    );
    await expect(
      service.markNotificationAsRead({ id: 3, identity_id: 'profile-1' })
    ).rejects.toThrow('write failed');
    expect(requestDeviceBadgeRefresh).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'rich',
      readThroughSerialNo: 43,
      requestDmUnreadState: true,
      expectedResponse: 'state'
    },
    {
      label: 'legacy bodyless',
      readThroughSerialNo: undefined,
      requestDmUnreadState: false,
      expectedResponse: 'null'
    }
  ] as const)(
    'persists and broadcasts an authoritative $label direct-message read',
    async ({ readThroughSerialNo, requestDmUnreadState, expectedResponse }) => {
      const dmUnreadState = {
        profile_id: 'profile-1',
        wave_id: 'wave-1',
        unread_count: 1,
        first_unread_drop_serial_no: 44,
        latest_drop_serial_no: 44,
        latest_read_serial_no: 43,
        version: 9
      };
      const identityNotificationsDb = {
        markWaveNotificationsAsRead: jest.fn().mockResolvedValue(1)
      };
      const wavesApiDb = {
        findById: jest.fn().mockResolvedValue({
          is_direct_message: true,
          visibility_group_id: 'dm-group',
          parent_wave_id: null
        }),
        markDirectMessageReadThroughSerial: jest
          .fn()
          .mockResolvedValue(undefined),
        findDmUnreadConversationStates: jest
          .fn()
          .mockResolvedValue([dmUnreadState])
      };
      const wsListenersNotifier = {
        findConnectedNotificationRecipients: jest
          .fn()
          .mockResolvedValue([
            { connectionId: 'connection-1', identityId: 'profile-1' }
          ]),
        notifyAboutDmUnreadStateChanged: jest.fn().mockResolvedValue(undefined),
        notifyAboutIdentityNotificationsChanged: jest
          .fn()
          .mockResolvedValue(undefined)
      };
      const userGroupsService = {
        getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue(['dm-group'])
      };
      const service = new NotificationsApiService(
        {} as any,
        userGroupsService as any,
        {} as any,
        {} as any,
        identityNotificationsDb as any,
        {} as any,
        wavesApiDb as any,
        {} as any,
        {} as any,
        {} as any,
        wsListenersNotifier as any
      );

      await expect(
        service.markWaveNotificationsAsRead(
          'wave-1',
          'profile-1',
          {},
          readThroughSerialNo,
          requestDmUnreadState
        )
      ).resolves.toEqual(expectedResponse === 'state' ? dmUnreadState : null);

      expect(
        wavesApiDb.markDirectMessageReadThroughSerial
      ).toHaveBeenCalledWith(
        {
          waveId: 'wave-1',
          readerId: 'profile-1',
          readThroughSerialNo
        },
        {}
      );
      expect(wavesApiDb.findDmUnreadConversationStates).toHaveBeenCalledWith(
        {
          identityId: 'profile-1',
          eligibleGroups: ['dm-group'],
          waveIds: ['wave-1']
        },
        {},
        DbPoolName.WRITE
      );
      expect(
        wsListenersNotifier.notifyAboutDmUnreadStateChanged
      ).toHaveBeenCalledWith(
        [dmUnreadState],
        [{ connectionId: 'connection-1', identityId: 'profile-1' }]
      );
      expect(
        wsListenersNotifier.notifyAboutIdentityNotificationsChanged
      ).toHaveBeenCalledWith(['profile-1']);
    }
  );

  it.each([
    ['an ordinary wave', false],
    ['a direct message', true]
  ])(
    'sends no notification-count frame for %s read that marks no notification',
    async (_label, isDirectMessage) => {
      const identityNotificationsDb = {
        markWaveNotificationsAsRead: jest.fn().mockResolvedValue(0)
      };
      const dmUnreadState = {
        profile_id: 'profile-1',
        wave_id: 'wave-1',
        unread_count: 0,
        first_unread_drop_serial_no: null,
        latest_drop_serial_no: 44,
        latest_read_serial_no: 44,
        version: 3
      };
      const wavesApiDb = {
        findById: jest.fn().mockResolvedValue({
          is_direct_message: isDirectMessage,
          visibility_group_id: isDirectMessage ? 'dm-group' : null,
          parent_wave_id: null
        }),
        updateWaveReaderMetricLatestReadTimestamp: jest
          .fn()
          .mockResolvedValue(undefined),
        markDirectMessageReadThroughSerial: jest
          .fn()
          .mockResolvedValue(undefined),
        findDmUnreadConversationStates: jest
          .fn()
          .mockResolvedValue([dmUnreadState])
      };
      const recipients = [
        { connectionId: 'connection-1', identityId: 'profile-1' }
      ];
      const wsListenersNotifier = {
        findConnectedNotificationRecipients: jest
          .fn()
          .mockResolvedValue(recipients),
        notifyAboutDmUnreadStateChanged: jest.fn().mockResolvedValue(undefined),
        notifyAboutIdentityNotificationsChanged: jest
          .fn()
          .mockResolvedValue(undefined)
      };
      const userGroupsService = {
        getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue(['dm-group'])
      };
      const service = new NotificationsApiService(
        {} as any,
        userGroupsService as any,
        {} as any,
        {} as any,
        identityNotificationsDb as any,
        {} as any,
        wavesApiDb as any,
        {} as any,
        {} as any,
        {} as any,
        wsListenersNotifier as any
      );

      await service.markWaveNotificationsAsRead(
        'wave-1',
        'profile-1',
        {},
        44,
        false
      );

      expect(
        wsListenersNotifier.notifyAboutIdentityNotificationsChanged
      ).not.toHaveBeenCalled();
      // The DM unread-state frame is unchanged: it carries the read position.
      if (isDirectMessage) {
        expect(
          wsListenersNotifier.notifyAboutDmUnreadStateChanged
        ).toHaveBeenCalledWith([dmUnreadState], recipients);
      }
    }
  );

  it('rejects a direct-message read before mutating state when the profile is not a member', async () => {
    const identityNotificationsDb = {
      markWaveNotificationsAsRead: jest.fn().mockResolvedValue(undefined)
    };
    const wavesApiDb = {
      findById: jest.fn().mockResolvedValue({
        is_direct_message: true,
        visibility_group_id: 'dm-group',
        parent_wave_id: null
      }),
      markDirectMessageReadThroughSerial: jest.fn()
    };
    const userGroupsService = {
      getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
    };
    const service = new NotificationsApiService(
      {} as any,
      userGroupsService as any,
      {} as any,
      {} as any,
      identityNotificationsDb as any,
      {} as any,
      wavesApiDb as any,
      {} as any
    );

    await expect(
      service.markWaveNotificationsAsRead(
        'wave-1',
        'profile-1',
        {},
        undefined,
        true
      )
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(
      identityNotificationsDb.markWaveNotificationsAsRead
    ).not.toHaveBeenCalled();
    expect(
      wavesApiDb.markDirectMessageReadThroughSerial
    ).not.toHaveBeenCalled();
  });
});

describe('NotificationsApiService wave notification preferences', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createService({
    subscriptionState = {
      is_following: true,
      subscribed_to_all_drops: false
    },
    enabledGroups = [] as DropGroupMention[]
  } = {}) {
    const connection = {} as any;
    const identitySubscriptionsDb = {
      executeNativeQueriesInTransaction: jest.fn(async (fn) => fn(connection)),
      getWaveSubscriptionState: jest.fn().mockResolvedValue(subscriptionState),
      subscribeToAllDrops: jest.fn().mockResolvedValue(undefined),
      unsubscribeFromAllDrops: jest.fn().mockResolvedValue(undefined)
    };
    const waveGroupNotificationSubscriptionsDb = {
      getEnabledGroups: jest.fn().mockResolvedValue(enabledGroups),
      replaceEnabledGroups: jest.fn().mockResolvedValue(undefined),
      deleteForWave: jest.fn().mockResolvedValue(undefined)
    };
    const service = new NotificationsApiService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      identitySubscriptionsDb as any,
      {} as any,
      waveGroupNotificationSubscriptionsDb as any
    );
    return {
      service,
      connection,
      identitySubscriptionsDb,
      waveGroupNotificationSubscriptionsDb
    };
  }

  it('returns both subscribed state and enabled group notifications', async () => {
    const { service } = createService({
      subscriptionState: {
        is_following: true,
        subscribed_to_all_drops: true
      },
      enabledGroups: [DropGroupMention.ALL]
    });

    await expect(
      service.getWaveSubscription('profile-1', 'wave-1')
    ).resolves.toEqual({
      subscribed: true,
      enabled_group_notifications: [ApiDropGroupMention.All]
    });
  });

  it('treats an empty update request as subscribed=true', async () => {
    const { service, connection, identitySubscriptionsDb } = createService();
    await expect(
      service.updateWaveSubscription('profile-1', 'wave-1', {})
    ).resolves.toEqual({
      subscribed: true,
      enabled_group_notifications: []
    });

    expect(identitySubscriptionsDb.subscribeToAllDrops).toHaveBeenCalledWith(
      'profile-1',
      'wave-1',
      connection
    );
  });

  it('replaces enabled group notifications for followers', async () => {
    const { service, connection, waveGroupNotificationSubscriptionsDb } =
      createService();
    await expect(
      service.updateWaveSubscription('profile-1', 'wave-1', {
        enabled_group_notifications: [ApiDropGroupMention.All]
      })
    ).resolves.toEqual({
      subscribed: false,
      enabled_group_notifications: [ApiDropGroupMention.All]
    });

    expect(
      waveGroupNotificationSubscriptionsDb.replaceEnabledGroups
    ).toHaveBeenCalledWith(
      {
        identityId: 'profile-1',
        waveId: 'wave-1',
        mentionedGroups: [DropGroupMention.ALL]
      },
      connection
    );
  });

  it('does not persist enabled group notifications for non-followers', async () => {
    const { service, waveGroupNotificationSubscriptionsDb } = createService({
      subscriptionState: {
        is_following: false,
        subscribed_to_all_drops: false
      }
    });
    await expect(
      service.updateWaveSubscription('profile-1', 'wave-1', {
        enabled_group_notifications: [ApiDropGroupMention.All]
      })
    ).resolves.toEqual({
      subscribed: false,
      enabled_group_notifications: []
    });

    expect(
      waveGroupNotificationSubscriptionsDb.replaceEnabledGroups
    ).not.toHaveBeenCalled();
  });

  it('does not resubscribe when the user is already subscribed', async () => {
    const { service, identitySubscriptionsDb } = createService({
      subscriptionState: {
        is_following: true,
        subscribed_to_all_drops: true
      }
    });

    await expect(
      service.updateWaveSubscription('profile-1', 'wave-1', {
        subscribed: true,
        enabled_group_notifications: [ApiDropGroupMention.All]
      })
    ).resolves.toEqual({
      subscribed: true,
      enabled_group_notifications: [ApiDropGroupMention.All]
    });

    expect(identitySubscriptionsDb.subscribeToAllDrops).not.toHaveBeenCalled();
  });

  it('returns the persisted subscribed state for non-followers', async () => {
    const { service, identitySubscriptionsDb } = createService({
      subscriptionState: {
        is_following: false,
        subscribed_to_all_drops: false
      }
    });

    await expect(
      service.updateWaveSubscription('profile-1', 'wave-1', {
        subscribed: true
      })
    ).resolves.toEqual({
      subscribed: false,
      enabled_group_notifications: []
    });

    expect(identitySubscriptionsDb.subscribeToAllDrops).not.toHaveBeenCalled();
  });

  it('skips drop notifications when a related drop is missing', async () => {
    const notificationsReader = {
      getNotificationsForIdentity: jest.fn().mockResolvedValue({
        notifications: [
          {
            id: 1,
            created_at: 1000,
            read_at: null,
            cause: IdentityNotificationCause.DROP_QUOTED,
            data: {
              quote_drop_id: 'quote-drop',
              quote_drop_part: 1,
              quote_drop_author_id: 'quote-author',
              quoted_drop_id: 'deleted-original-drop',
              quoted_drop_part: 1,
              quoted_drop_author_id: 'recipient',
              wave_id: 'wave-1'
            }
          }
        ],
        total_unread: 1
      })
    };
    const userGroupsService = {
      getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
    };
    const identityFetcher = {
      getOverviewsByIds: jest.fn().mockResolvedValue({
        'quote-author': { id: 'quote-author' }
      })
    };
    const dropsService = {
      findDropsByIds: jest.fn().mockResolvedValue({
        'quote-drop': { id: 'quote-drop' }
      })
    };
    const service = new NotificationsApiService(
      notificationsReader as any,
      userGroupsService as any,
      identityFetcher as any,
      dropsService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      service.getNotifications(
        {
          id_less_than: null,
          limit: 20,
          cause: null,
          cause_exclude: null,
          unread_only: false
        },
        {
          getActingAsId: () => 'recipient'
        } as any
      )
    ).resolves.toEqual({
      notifications: [],
      unread_count: 1
    });

    expect(dropsService.findDropsByIds).toHaveBeenCalledWith(
      ['deleted-original-drop', 'quote-drop'],
      expect.anything()
    );
  });
});

describe('NotificationsApiService wave read visibility', () => {
  function createService(
    wave: Record<string, unknown> | null,
    eligible: string[]
  ) {
    const identityNotificationsDb = {
      markWaveNotificationsAsRead: jest.fn().mockResolvedValue(0)
    };
    const wavesApiDb = {
      findById: jest.fn().mockResolvedValue(wave),
      findWaveById: jest.fn().mockResolvedValue({
        visibility_group_id: 'parent-group',
        parent_wave_id: null
      }),
      updateWaveReaderMetricLatestReadTimestamp: jest
        .fn()
        .mockResolvedValue(undefined)
    };
    const userGroupsService = {
      getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue(eligible)
    };
    const wsListenersNotifier = {
      findConnectedNotificationRecipients: jest.fn().mockResolvedValue([]),
      notifyAboutIdentityNotificationsChanged: jest
        .fn()
        .mockResolvedValue(undefined)
    };
    const service = new NotificationsApiService(
      {} as any,
      userGroupsService as any,
      {} as any,
      {} as any,
      identityNotificationsDb as any,
      {} as any,
      wavesApiDb as any,
      {} as any,
      {} as any,
      {} as any,
      wsListenersNotifier as any
    );
    return { service, identityNotificationsDb, wavesApiDb, userGroupsService };
  }

  it.each([
    ['a missing wave', null, []],
    [
      'a private wave the reader cannot see',
      {
        is_direct_message: false,
        visibility_group_id: 'group-1',
        parent_wave_id: null
      },
      []
    ],
    [
      'a public subwave of a hidden parent',
      {
        is_direct_message: false,
        visibility_group_id: null,
        parent_wave_id: 'parent'
      },
      []
    ]
  ])('rejects %s before writing read state', async (_label, wave, eligible) => {
    const { service, identityNotificationsDb, wavesApiDb } = createService(
      wave,
      eligible
    );

    await expect(
      service.markWaveNotificationsAsRead('wave-1', 'profile-1', {})
    ).rejects.toThrow(new NotFoundException('Wave wave-1 not found.'));

    expect(
      identityNotificationsDb.markWaveNotificationsAsRead
    ).not.toHaveBeenCalled();
    expect(
      wavesApiDb.updateWaveReaderMetricLatestReadTimestamp
    ).not.toHaveBeenCalled();
  });

  it('marks a private wave read for a member', async () => {
    const { service, wavesApiDb } = createService(
      {
        is_direct_message: false,
        visibility_group_id: 'group-1',
        parent_wave_id: null
      },
      ['group-1']
    );

    await service.markWaveNotificationsAsRead('wave-1', 'profile-1', {});

    expect(
      wavesApiDb.updateWaveReaderMetricLatestReadTimestamp
    ).toHaveBeenCalledWith('wave-1', 'profile-1', {});
  });
});
