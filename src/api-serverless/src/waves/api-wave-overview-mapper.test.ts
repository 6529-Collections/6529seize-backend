import { AuthenticationContext } from '@/auth-context';
import { ApiDropMediaStatus } from '@/api/generated/models/ApiDropMediaStatus';
import { ActivityEventAction } from '@/entities/IActivityEvent';
import {
  WaveCreditScope,
  WaveCreditType,
  WaveEntity,
  WaveType
} from '@/entities/IWave';
import {
  ApiWaveOverviewMapper,
  createUnknownWaveCreatorProfile
} from './api-wave-overview.mapper';
import * as staticOverviewCache from './wave-overview-static-cache';

function makeWave(overrides: Partial<WaveEntity> = {}): WaveEntity {
  return {
    id: 'wave-1',
    serial_no: 1,
    name: 'Wave 1',
    parent_wave_id: null,
    picture: null,
    description_drop_id: 'description-drop-1',
    created_at: 100,
    updated_at: null,
    created_by: 'creator-1',
    voting_group_id: null,
    admin_group_id: null,
    voting_credit_type: WaveCreditType.TDH,
    voting_credit_scope: WaveCreditScope.WAVE,
    voting_credit_category: null,
    voting_credit_creditor: null,
    voting_signature_required: false,
    voting_period_start: null,
    voting_period_end: null,
    visibility_group_id: null,
    participation_group_id: null,
    chat_enabled: true,
    chat_group_id: null,
    chat_slow_mode_cooldown_ms: null,
    chat_links_disabled: false,
    chat_replies_open: false,
    chat_replies_collapsed: false,
    participation_max_applications_per_participant: null,
    participation_required_metadata: [],
    participation_required_media: [],
    submission_type: null,
    identity_submission_strategy: null,
    identity_submission_duplicates: null,
    participation_period_start: null,
    participation_period_end: null,
    participation_signature_required: false,
    participation_terms: null,
    type: WaveType.CHAT,
    winning_min_threshold: null,
    winning_max_threshold: null,
    winning_threshold_min_duration_ms: 0,
    max_winners: null,
    max_votes_per_identity_to_drop: null,
    time_lock_ms: null,
    decisions_strategy: null,
    next_decision_time: null,
    forbid_negative_votes: false,
    admin_drop_deletion_enabled: false,
    is_direct_message: false,
    ...overrides
  };
}

function makeMetric(overrides: Record<string, unknown> = {}) {
  return {
    wave_id: 'wave-1',
    drops_count: 3,
    participatory_drops_count: 1,
    subscribers_count: 11,
    latest_drop_timestamp: 456,
    ...overrides
  };
}

function makeProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 'creator-1',
    handle: 'creator',
    pfp: 'creator.png',
    banner1_color: null,
    banner2_color: null,
    cic: 0,
    rep: 0,
    tdh: 0,
    tdh_rate: 0,
    xtdh: 0,
    xtdh_rate: 0,
    level: 42,
    classification: 'PSEUDONYM',
    sub_classification: null,
    primary_address: '0x0000000000000000000000000000000000000000',
    subscribed_actions: [],
    archived: false,
    active_main_stage_submission_ids: [],
    winner_main_stage_drop_ids: [],
    artist_of_prevote_cards: [],
    profile_wave_id: null,
    is_wave_creator: true,
    ...overrides
  };
}

function createMapper() {
  const wavesApiDb = {
    findWavesMetricsByWaveIds: jest.fn().mockResolvedValue({
      'wave-1': makeMetric()
    }),
    whichOfWavesArePinnedByGivenProfile: jest
      .fn()
      .mockResolvedValue(new Set<string>()),
    findWaveReaderMetricsByWaveIds: jest.fn().mockResolvedValue({}),
    findIdentityUnreadDropsSummaryByWaveId: jest.fn().mockResolvedValue({}),
    findIdentityUnreadDropsCountByWaveId: jest.fn().mockResolvedValue({}),
    findFirstUnreadDropSerialNoByWaveId: jest.fn().mockResolvedValue({}),
    findWaveChatDropCooldownsByWaveIds: jest.fn().mockResolvedValue({}),
    findVisibleParentWavesByChildWaveIds: jest.fn().mockResolvedValue({}),
    findWaveIdsWithVisibleSubwaves: jest
      .fn()
      .mockResolvedValue(new Set<string>()),
    findWaveIdsWithCompetitions: jest.fn().mockResolvedValue(new Set<string>()),
    findFollowedSubwaveOverviewContextsByParentWaveId: jest
      .fn()
      .mockResolvedValue({})
  };
  const dropsDb = {
    getDropPartOnes: jest.fn().mockResolvedValue({}),
    getDropPartOneMedia: jest.fn().mockResolvedValue({})
  };
  const identitySubscriptionsDb = {
    findIdentitySubscriptionActionsOfTargets: jest.fn().mockResolvedValue({})
  };
  const userGroupsService = {
    getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
  };
  const directMessageWaveDisplayService = {
    resolveWaveDisplayByWaveIdForContext: jest.fn().mockResolvedValue({})
  };
  const identityFetcher = {
    getOverviewsByIds: jest.fn().mockResolvedValue({
      'creator-1': makeProfile(),
      'parent-creator': makeProfile({
        id: 'parent-creator',
        handle: 'parentCreator'
      })
    })
  };
  // The waves that stay on 6529.io; every other wave moves.
  const staying = new Set<string>();
  const wavesScope = {
    staysForDisplay: jest.fn(
      async (waveIds: string[]) =>
        new Map(waveIds.map((id) => [id, staying.has(id)]))
    )
  };

  // Chain ids by wave id; a wave left out is not on the chain.
  const chainIdsByWaveId = new Map<string, string>();
  const chainIds = {
    toChainIds: jest.fn(
      async (_kind: string, waveIds: string[]) =>
        new Map(
          waveIds.flatMap((id): [string, string][] => {
            const chainId = chainIdsByWaveId.get(id);
            return chainId ? [[id, chainId]] : [];
          })
        )
    )
  };

  return {
    mapper: new ApiWaveOverviewMapper(
      wavesApiDb as any,
      dropsDb as any,
      identitySubscriptionsDb as any,
      userGroupsService as any,
      directMessageWaveDisplayService as any,
      identityFetcher as any,
      wavesScope,
      chainIds
    ),
    deps: {
      wavesApiDb,
      dropsDb,
      identitySubscriptionsDb,
      userGroupsService,
      directMessageWaveDisplayService,
      identityFetcher,
      wavesScope,
      chainIds
    },
    staying,
    chainIdsByWaveId
  };
}

describe('ApiWaveOverviewMapper', () => {
  it('marks old competitive waves and chat waves with competitions in a mixed list', async () => {
    const { mapper, deps } = createMapper();
    const waves = [
      makeWave({ id: 'rank', type: WaveType.RANK }),
      makeWave({ id: 'approve', type: WaveType.APPROVE }),
      makeWave({ id: 'chat-with-competition' }),
      makeWave({ id: 'chat-without-competition' })
    ];
    deps.wavesApiDb.findWaveIdsWithCompetitions.mockResolvedValue(
      new Set(['chat-with-competition'])
    );
    const ctx = {
      authenticationContext: AuthenticationContext.notAuthenticated()
    };

    const result = await mapper.mapWaves(waves, ctx);

    expect(waves.map((wave) => result[wave.id].has_competition)).toEqual([
      true,
      true,
      true,
      false
    ]);
    expect(deps.wavesApiDb.findWaveIdsWithCompetitions).toHaveBeenCalledTimes(
      1
    );
    expect(deps.wavesApiDb.findWaveIdsWithCompetitions).toHaveBeenCalledWith(
      waves.map((wave) => wave.id),
      ctx
    );
  });

  it('maps minimal overview and omits missing optional fields', async () => {
    const { mapper, deps } = createMapper();
    const ctx = {
      authenticationContext: AuthenticationContext.notAuthenticated()
    };

    const result = await mapper.mapWaves([makeWave()], ctx);

    expect(result['wave-1']).toEqual({
      id: 'wave-1',
      name: 'Wave 1',
      creator: makeProfile(),
      last_drop_time: 456,
      created_at: 100,
      subscribers_count: 11,
      has_competition: false,
      is_dm_wave: false,
      links_disabled: false,
      replies_collapsed: false,
      description_drop: {},
      total_drops_count: 3,
      is_private: false,
      stays_on_site: false,
      chain_id: null,
      ...expectedNeutralWaveRepAndScore()
    });
    expect(result['wave-1']).not.toHaveProperty('pfp');
    expect(result['wave-1']).not.toHaveProperty('context_profile_context');
    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).not.toHaveBeenCalled();
    expect(
      deps.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTargets
    ).not.toHaveBeenCalled();
    expect(
      deps.directMessageWaveDisplayService.resolveWaveDisplayByWaveIdForContext
    ).not.toHaveBeenCalled();
    expect(deps.dropsDb.getDropPartOnes).toHaveBeenCalledWith(
      ['description-drop-1'],
      ctx
    );
    expect(deps.dropsDb.getDropPartOneMedia).toHaveBeenCalledWith(
      ['description-drop-1'],
      ctx
    );
    expect(deps.identityFetcher.getOverviewsByIds).toHaveBeenCalledWith(
      ['creator-1'],
      ctx
    );
  });

  it('loads creator profiles per request even when the static overview is cached', async () => {
    const { mapper, deps } = createMapper();
    const read = jest
      .spyOn(staticOverviewCache, 'readWaveOverviewStaticCache')
      .mockResolvedValue({
        cachedByWaveId: {
          'wave-1': {
            descriptionDropPartOne: null,
            descriptionDropPartOneMedia: []
          }
        },
        uncachedWaveIds: [],
        cacheKeysByWaveId: {},
        versionedKeysByWaveId: {}
      });
    const viewerCreator = makeProfile({ handle: 'seen-by-this-viewer' });
    deps.identityFetcher.getOverviewsByIds.mockResolvedValue({
      'creator-1': viewerCreator
    });
    const ctx = {
      authenticationContext: AuthenticationContext.notAuthenticated()
    };

    try {
      const result = await mapper.mapWaves([makeWave()], ctx);

      expect(result['wave-1'].creator).toEqual(viewerCreator);
      expect(deps.dropsDb.getDropPartOnes).not.toHaveBeenCalled();
      expect(deps.identityFetcher.getOverviewsByIds).toHaveBeenCalledWith(
        ['creator-1'],
        ctx
      );
    } finally {
      read.mockRestore();
    }
  });

  it('maps disabled links flag from wave settings', async () => {
    const { mapper } = createMapper();

    const result = await mapper.mapWaves(
      [makeWave({ chat_links_disabled: true })],
      {
        authenticationContext: AuthenticationContext.notAuthenticated()
      }
    );

    expect(result['wave-1']?.links_disabled).toBe(true);
  });

  it('maps collapsed replies and open reply eligibility for outsiders', async () => {
    const { mapper } = createMapper();

    const result = await mapper.mapWaves(
      [
        makeWave({
          chat_group_id: 'dev-team',
          chat_replies_open: true,
          chat_replies_collapsed: true
        })
      ],
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result['wave-1']?.replies_collapsed).toBe(true);
    expect(result['wave-1']?.context_profile_context).toMatchObject({
      can_chat: false,
      can_reply: true,
      can_delete_replies: false
    });
  });

  it('keeps replies closed to outsiders unless the wave opens them', async () => {
    const { mapper } = createMapper();

    const result = await mapper.mapWaves(
      [makeWave({ chat_group_id: 'dev-team' })],
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result['wave-1']?.context_profile_context).toMatchObject({
      can_chat: false,
      can_reply: false
    });
  });

  it('maps a level zero creator fallback when the profile is missing', async () => {
    const { mapper, deps } = createMapper();
    deps.identityFetcher.getOverviewsByIds.mockResolvedValue({});

    const result = await mapper.mapWaves([makeWave()], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(result['wave-1'].creator).toEqual(
      createUnknownWaveCreatorProfile({
        profileId: 'creator-1',
        waveId: 'wave-1'
      })
    );
  });

  it('does not fetch a malformed creator id when created_by is missing', async () => {
    const { mapper, deps } = createMapper();
    const waveWithoutCreator = makeWave({
      created_by: undefined as unknown as string
    });

    const result = await mapper.mapWaves([waveWithoutCreator], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(deps.identityFetcher.getOverviewsByIds).not.toHaveBeenCalled();
    expect(result['wave-1'].creator).toEqual(
      createUnknownWaveCreatorProfile({ waveId: 'wave-1' })
    );
  });

  it('maps visible parent wave and visible child presence', async () => {
    const { mapper, deps } = createMapper();
    const parentWave = makeWave({
      id: 'parent-wave',
      name: 'Parent Wave',
      created_by: 'parent-creator',
      description_drop_id: 'parent-description-drop'
    });
    const subwave = makeWave({
      id: 'subwave-1',
      name: 'Subwave',
      parent_wave_id: parentWave.id
    });
    deps.wavesApiDb.findVisibleParentWavesByChildWaveIds.mockResolvedValue({
      [subwave.id]: parentWave
    });
    deps.wavesApiDb.findWaveIdsWithVisibleSubwaves.mockResolvedValue(
      new Set([parentWave.id])
    );
    deps.wavesApiDb.findWavesMetricsByWaveIds.mockImplementation(
      async (waveIds: string[]) =>
        waveIds.reduce(
          (acc, waveId) => ({
            ...acc,
            [waveId]: makeMetric({ wave_id: waveId })
          }),
          {} as Record<string, ReturnType<typeof makeMetric>>
        )
    );

    const result = await mapper.mapWaves([subwave], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(result[subwave.id]).toEqual(
      expect.objectContaining({
        id: subwave.id,
        parent_wave: expect.objectContaining({
          id: parentWave.id,
          name: parentWave.name,
          creator: makeProfile({
            id: 'parent-creator',
            handle: 'parentCreator'
          }),
          has_subwaves: true
        })
      })
    );
  });

  it('says whether each wave stays on 6529.io, from one lookup for the response', async () => {
    const { mapper, deps, staying } = createMapper();
    staying.add('staying-wave');
    const ctx = {
      authenticationContext: AuthenticationContext.notAuthenticated()
    };

    const result = await mapper.mapWaves(
      [makeWave({ id: 'moved-wave' }), makeWave({ id: 'staying-wave' })],
      ctx
    );

    expect(result['moved-wave'].stays_on_site).toBe(false);
    expect(result['staying-wave'].stays_on_site).toBe(true);
    expect(deps.wavesScope.staysForDisplay).toHaveBeenCalledTimes(1);
    expect(deps.wavesScope.staysForDisplay).toHaveBeenCalledWith(
      ['moved-wave', 'staying-wave'],
      ctx
    );
  });

  it('gives a parent wave its own stays_on_site from the same lookup', async () => {
    const { mapper, deps, staying } = createMapper();
    const parentWave = makeWave({
      id: 'moved-parent',
      description_drop_id: 'parent-description-drop'
    });
    const subwave = makeWave({
      id: 'staying-subwave',
      parent_wave_id: parentWave.id
    });
    staying.add(subwave.id);
    deps.wavesApiDb.findVisibleParentWavesByChildWaveIds.mockResolvedValue({
      [subwave.id]: parentWave
    });
    const ctx = {
      authenticationContext: AuthenticationContext.notAuthenticated()
    };

    const result = await mapper.mapWaves([subwave], ctx);

    expect(result[subwave.id].stays_on_site).toBe(true);
    expect(result[subwave.id].parent_wave?.stays_on_site).toBe(false);
    expect(deps.wavesScope.staysForDisplay).toHaveBeenCalledTimes(1);
    expect(deps.wavesScope.staysForDisplay).toHaveBeenCalledWith(
      [subwave.id, parentWave.id],
      ctx
    );
  });

  it('says a wave moves when the stays_on_site lookup leaves it out', async () => {
    const { mapper, deps } = createMapper();
    deps.wavesScope.staysForDisplay.mockResolvedValueOnce(
      new Map([['listed-wave', true]])
    );

    const result = await mapper.mapWaves(
      [makeWave({ id: 'listed-wave' }), makeWave({ id: 'unlisted-wave' })],
      { authenticationContext: AuthenticationContext.notAuthenticated() }
    );

    expect(result['listed-wave'].stays_on_site).toBe(true);
    expect(result['unlisted-wave'].stays_on_site).toBe(false);
  });

  it('rejects with no partial result when the stays_on_site lookup fails', async () => {
    const { mapper, deps } = createMapper();
    const failure = new Error('scope lookup failed');
    deps.wavesScope.staysForDisplay.mockRejectedValueOnce(failure);
    let result: Awaited<ReturnType<typeof mapper.mapWaves>> | undefined;
    let error: unknown;

    try {
      result = await mapper.mapWaves([makeWave({ id: 'moved-wave' })], {
        authenticationContext: AuthenticationContext.notAuthenticated()
      });
    } catch (e) {
      error = e;
    }

    expect(error).toBe(failure);
    expect(result).toBeUndefined();
    expect(deps.wavesScope.staysForDisplay).toHaveBeenCalledTimes(1);
  });

  it('gives each wave its chain id from one lookup, parents included', async () => {
    const { mapper, deps, chainIdsByWaveId } = createMapper();
    const parentWave = makeWave({
      id: 'imported-parent',
      description_drop_id: 'parent-description-drop'
    });
    const subwave = makeWave({
      id: 'site-only-subwave',
      parent_wave_id: parentWave.id
    });
    const parentChainId = `0x${'ab'.repeat(32)}`;
    chainIdsByWaveId.set(parentWave.id, parentChainId);
    deps.wavesApiDb.findVisibleParentWavesByChildWaveIds.mockResolvedValue({
      [subwave.id]: parentWave
    });
    const ctx = {
      authenticationContext: AuthenticationContext.notAuthenticated()
    };

    const result = await mapper.mapWaves([subwave], ctx);

    expect(result[subwave.id].chain_id).toBeNull();
    expect(result[subwave.id].parent_wave?.chain_id).toBe(parentChainId);
    expect(deps.chainIds.toChainIds).toHaveBeenCalledTimes(1);
    expect(deps.chainIds.toChainIds).toHaveBeenCalledWith(
      'wave',
      [subwave.id, parentWave.id],
      ctx
    );
  });

  it('maps part-one description drop content, media, total drops count and privacy', async () => {
    const { mapper, deps } = createMapper();
    deps.dropsDb.getDropPartOnes.mockResolvedValue({
      'description-drop-1': {
        drop_id: 'description-drop-1',
        drop_part_id: 1,
        content: 'Wave description',
        quoted_drop_id: null,
        quoted_drop_part_id: null,
        wave_id: 'wave-1'
      }
    });
    deps.dropsDb.getDropPartOneMedia.mockResolvedValue({
      'description-drop-1': [
        {
          id: '1',
          drop_id: 'description-drop-1',
          drop_part_id: 1,
          url: 'https://example.com/image.png',
          mime_type: 'image/png',
          wave_id: 'wave-1'
        }
      ]
    });

    const result = await mapper.mapWaves(
      [makeWave({ visibility_group_id: 'viewer-group' })],
      {
        authenticationContext: AuthenticationContext.notAuthenticated()
      }
    );

    expect(result['wave-1']).toEqual(
      expect.objectContaining({
        description_drop: {
          contents: 'Wave description',
          media: [
            {
              url: 'https://example.com/image.png',
              mime_type: 'image/png',
              media_upload_id: undefined,
              media_status: ApiDropMediaStatus.Ready,
              media_error: null
            }
          ]
        },
        total_drops_count: 3,
        is_private: true
      })
    );
  });

  it('maps authenticated context and direct-message display overrides', async () => {
    const { mapper, deps, staying } = createMapper();
    staying.add('wave-1');
    const wave = makeWave({
      type: WaveType.RANK,
      picture: 'original.png',
      chat_group_id: 'chat-group',
      is_direct_message: true
    });
    deps.directMessageWaveDisplayService.resolveWaveDisplayByWaveIdForContext.mockResolvedValue(
      {
        'wave-1': {
          name: 'Direct Chat',
          picture: 'display.png',
          contributors: [
            {
              handle: 'alice',
              pfp: 'alice.png'
            },
            {
              handle: 'bob',
              pfp: null
            }
          ]
        }
      }
    );
    deps.userGroupsService.getGroupsUserIsEligibleFor.mockResolvedValue([
      'chat-group'
    ]);
    deps.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTargets.mockResolvedValue(
      {
        'wave-1': [ActivityEventAction.DROP_CREATED]
      }
    );
    deps.wavesApiDb.whichOfWavesArePinnedByGivenProfile.mockResolvedValue(
      new Set(['wave-1'])
    );
    deps.wavesApiDb.findWaveReaderMetricsByWaveIds.mockResolvedValue({
      'wave-1': {
        wave_id: 'wave-1',
        reader_id: 'viewer-1',
        latest_read_timestamp: 200,
        muted: true
      }
    });
    deps.wavesApiDb.findIdentityUnreadDropsSummaryByWaveId.mockResolvedValue({
      'wave-1': {
        unread_drops_count: 7,
        first_unread_drop_serial_no: 19
      }
    });

    const result = await mapper.mapWaves([wave], {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result['wave-1']).toEqual({
      id: 'wave-1',
      name: 'Direct Chat',
      creator: makeProfile(),
      pfp: 'display.png',
      last_drop_time: 456,
      created_at: 100,
      subscribers_count: 11,
      has_competition: true,
      is_dm_wave: true,
      links_disabled: false,
      replies_collapsed: false,
      description_drop: {},
      total_drops_count: 3,
      is_private: false,
      stays_on_site: true,
      chain_id: null,
      contributors: [
        {
          handle: 'alice',
          pfp: 'alice.png'
        },
        {
          handle: 'bob',
          pfp: null
        }
      ],
      context_profile_context: {
        subscribed: true,
        pinned: true,
        can_chat: true,
        can_reply: true,
        can_delete_replies: false,
        unread_drops: 7,
        first_unread_drop_serial_no: 19,
        subwave_unread_drops: 0,
        followed_subwaves_count: 0,
        hidden_followed_subwave_unread_drops: 0,
        muted: true
      },
      ...expectedNeutralWaveRepAndScore()
    });
    expect(
      deps.directMessageWaveDisplayService.resolveWaveDisplayByWaveIdForContext
    ).toHaveBeenCalledWith(
      {
        waveEntities: [wave],
        contextProfileId: 'viewer-1'
      },
      undefined
    );
  });

  it('uses provided eligible groups instead of loading them again', async () => {
    const { mapper, deps } = createMapper();
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    await mapper.mapWaves([makeWave()], ctx, {
      groupIdsUserIsEligibleFor: ['visible-group']
    });

    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).not.toHaveBeenCalled();
    expect(
      deps.wavesApiDb.findVisibleParentWavesByChildWaveIds
    ).toHaveBeenCalledWith(['wave-1'], ['visible-group'], ctx);
  });

  it('maps active chat slow mode cooldown in context profile context', async () => {
    const { mapper, deps } = createMapper();
    const nextDropTimestamp = Date.now() + 60000;
    deps.wavesApiDb.findWaveChatDropCooldownsByWaveIds.mockResolvedValue({
      'wave-1': {
        wave_id: 'wave-1',
        profile_id: 'viewer-1',
        next_drop_timestamp: nextDropTimestamp,
        created_at: 1,
        updated_at: 1
      }
    });

    const result = await mapper.mapWaves(
      [
        makeWave({
          chat_slow_mode_cooldown_ms: 60000
        })
      ],
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result['wave-1']?.context_profile_context).toEqual({
      subscribed: false,
      pinned: false,
      can_chat: false,
      can_reply: false,
      can_delete_replies: false,
      next_drop_allowed: nextDropTimestamp,
      unread_drops: 0,
      subwave_unread_drops: 0,
      followed_subwaves_count: 0,
      hidden_followed_subwave_unread_drops: 0,
      muted: false
    });
  });

  it('maps followed subwave aggregate context without changing parent state', async () => {
    const { mapper, deps } = createMapper();
    deps.wavesApiDb.findWavesMetricsByWaveIds.mockResolvedValue({
      'wave-1': makeMetric({
        wave_id: 'wave-1',
        latest_drop_timestamp: 111
      })
    });
    deps.wavesApiDb.findFollowedSubwaveOverviewContextsByParentWaveId.mockResolvedValue(
      {
        'wave-1': {
          followed_subwaves_count: 2,
          latest_followed_subwave_activity_timestamp: 999,
          subwave_unread_drops: 9,
          hidden_followed_subwave_unread_drops: 5,
          first_hidden_followed_subwave_unread_drop_serial_no: 77
        }
      }
    );

    const result = await mapper.mapWaves([makeWave()], {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(
      deps.wavesApiDb.findFollowedSubwaveOverviewContextsByParentWaveId
    ).toHaveBeenCalledWith(
      {
        identityId: 'viewer-1',
        parentWaveIds: ['wave-1'],
        eligibleGroups: []
      },
      expect.any(Object)
    );
    expect(result['wave-1']).toEqual(
      expect.objectContaining({
        last_drop_time: 111,
        context_profile_context: expect.objectContaining({
          subscribed: false,
          pinned: false,
          unread_drops: 0,
          subwave_unread_drops: 9,
          followed_subwaves_count: 2,
          latest_followed_subwave_activity_timestamp: 999,
          hidden_followed_subwave_unread_drops: 5,
          first_hidden_followed_subwave_unread_drop_serial_no: 77,
          muted: false
        })
      })
    );
  });
});

function expectedNeutralWaveRepAndScore() {
  return {
    wave_rep: {
      total_rep: 0,
      positive_rep: 0,
      negative_rep: 0,
      contributor_count: 0,
      positive_contributor_count: 0,
      negative_contributor_count: 0,
      authenticated_user_contribution: null,
      categories: []
    },
    wave_score: {
      score_version: 'wave-score-v1',
      visibility_tier: 'EXPLORATION_NEUTRAL',
      quality_score: 0,
      hotness_score: 0,
      rep_sort_score: 50,
      visibility_score: 0,
      components: {
        creator_score: 0,
        level_weighted_participation_score: 0,
        trusted_diversity_score: 0,
        wave_rep_component_score: 50,
        trusted_subscription_score: 0,
        recent_trusted_activity_score: 0
      },
      penalties: {
        single_actor_penalty: 0,
        low_trust_flood_penalty: 0,
        cross_post_pressure: 0,
        cross_post_penalty: 0,
        negative_rep_penalty: 0,
        safety_multiplier: 1
      },
      quality_gate: {
        threshold: 25,
        multiplier: 0,
        gated_hotness_score: 0
      },
      formula: {
        max_level_raw_for_score: 25000000,
        max_wave_rep_for_score: 200000000,
        trusted_level_raw: 1000,
        low_trust_level_raw: 25,
        recent_activity_window_ms: 604800000,
        recent_activity_half_life_ms: 172800000,
        participation_saturation_scale: 600,
        trusted_diversity_saturation_scale: 8,
        trusted_subscription_saturation_scale: 30,
        recent_activity_saturation_scale: 250,
        trusted_visible_min_visibility_score: 55,
        exploration_neutral_min_visibility_score: 25,
        demoted_min_visibility_score: 10,
        quality_component_weights: {
          creator_score: 0.2,
          level_weighted_participation_score: 0.2,
          trusted_diversity_score: 0.15,
          trusted_subscription_score: 0.1,
          wave_rep_component_score: 0.35
        },
        hotness_component_weights: {
          recent_trusted_activity_score: 0.65,
          quality_score: 0.35
        },
        visibility_component_weights: {
          quality_score: 0.65,
          gated_hotness_score: 0.35
        }
      },
      calculated_at: 0
    }
  };
}
