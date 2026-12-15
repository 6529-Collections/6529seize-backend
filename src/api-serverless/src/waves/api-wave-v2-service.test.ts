import { encodeDropSearchCursor } from '@/drops/drop-search-cursor';
import { AuthenticationContext } from '@/auth-context';
import { DropEntity, DropType } from '@/entities/IDrop';
import {
  WaveCreditScope,
  WaveCreditType,
  WaveEntity,
  WaveType
} from '@/entities/IWave';
import { NotFoundException } from '@/exceptions';
import { ApiDropSearchStrategy } from '@/api/generated/models/ApiDropSearchStrategy';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { ApiWavesOverviewType } from '@/api/generated/models/ApiWavesOverviewType';
import { ApiWavesPinFilter } from '@/api/generated/models/ApiWavesPinFilter';
import { ApiWavesV2ListType } from '@/api/generated/models/ApiWavesV2ListType';
import { ApiWaveScoreSort } from '@/api/generated/models/ApiWaveScoreSort';
import { ApiWaveV2Service } from '@/api/waves/api-wave-v2.service';
import { competitionService } from '@/competitions/competition.service';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { DropModerationStatus } from '@/entities/IContentModeration';
import { ApiWaveOverviewMapper } from '@/api/waves/api-wave-overview.mapper';
import { waveOverviewMapperWithScope } from '@/tests/fixtures/api-wave-overview-mapper.fixture';

function makeDrop(overrides: Partial<DropEntity> = {}): DropEntity {
  return {
    serial_no: 1,
    id: 'drop-1',
    wave_id: 'wave-1',
    author_id: 'author-1',
    created_at: 100,
    updated_at: null,
    title: null,
    parts_count: 1,
    reply_to_drop_id: null,
    reply_to_part_id: null,
    drop_type: DropType.CHAT,
    signature: null,
    is_additional_action_promised: null,
    hide_link_preview: false,
    ...overrides
  };
}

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

const AUTHOR_CHAIN_ID = `0x${'ab'.repeat(32)}`;

function createService({
  waveOverviewMapper
}: {
  readonly waveOverviewMapper?: ApiWaveOverviewMapper;
} = {}) {
  const wave = makeWave();
  const dropsDb = {
    findWaveByIdOrNull: jest.fn().mockResolvedValue(wave),
    findLatestDropsSimple: jest.fn().mockResolvedValue([makeDrop()]),
    findDropByIdWithEligibilityCheck: jest
      .fn()
      .mockResolvedValue(makeDrop({ id: 'root-drop' })),
    getTraceForDrop: jest
      .fn()
      .mockResolvedValue([{ drop_id: 'root-drop', is_deleted: false }]),
    findLatestDropRepliesSimple: jest
      .fn()
      .mockResolvedValue([
        makeDrop({ id: 'reply-1', reply_to_drop_id: 'root-drop' })
      ]),
    findWaveCompetitionDropsByAuthor: jest.fn().mockResolvedValue([]),
    findDropsByCurationPriorityOrder: jest.fn().mockResolvedValue([]),
    searchDropsInWave: jest
      .fn()
      .mockResolvedValue([
        makeDrop({ id: 'search-drop-1' }),
        makeDrop({ id: 'search-drop-2' }),
        makeDrop({ id: 'search-drop-3' })
      ]),
    searchWaveAuthors: jest
      .fn()
      .mockResolvedValue([{ id: 'author-1', handle: 'alice', pfp: null }])
  };
  const curationsDb = {
    findWaveCurationById: jest.fn().mockResolvedValue({
      id: 'curation-1',
      wave_id: 'wave-1'
    })
  };
  const userGroupsService = {
    getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue(['group-1'])
  };
  const wavesApiDb = {
    findWavesByIdsEligibleForRead: jest.fn().mockResolvedValue([wave]),
    searchWaves: jest.fn().mockResolvedValue([]),
    findMostSubscribedWaves: jest.fn().mockResolvedValue([]),
    findRecentlyDroppedToWaves: jest.fn().mockResolvedValue([]),
    findScoredRecentlyDroppedToWaves: jest.fn().mockResolvedValue([]),
    findHotWaves: jest.fn().mockResolvedValue([]),
    findFavouriteWavesOfIdentity: jest.fn().mockResolvedValue([]),
    findOfficialWaves: jest.fn().mockResolvedValue([])
  };
  const identityFetcher = {
    getProfileIdByIdentityKeyOrThrow: jest
      .fn()
      .mockResolvedValue('resolved-profile-1')
  };
  const apiDropMapper = {
    mapDrops: jest.fn().mockImplementation(async (drops: DropEntity[]) =>
      drops.reduce(
        (acc, drop) => ({
          ...acc,
          [drop.id]: { id: drop.id }
        }),
        {}
      )
    )
  };
  const identityChainIds = {
    findByProfileIds: jest
      .fn()
      .mockResolvedValue(new Map([['author-1', AUTHOR_CHAIN_ID]]))
  };
  const apiWaveOverviewMapper = {
    mapWaves: jest.fn().mockImplementation(async (waves: WaveEntity[]) =>
      waves.reduce(
        (acc, wave) => ({
          ...acc,
          [wave.id]: { id: wave.id }
        }),
        {}
      )
    )
  };

  return {
    service: new ApiWaveV2Service(
      dropsDb as any,
      curationsDb as any,
      userGroupsService as any,
      wavesApiDb as any,
      identityFetcher as any,
      apiDropMapper as any,
      (waveOverviewMapper ?? apiWaveOverviewMapper) as any,
      identityChainIds as any
    ),
    deps: {
      dropsDb,
      curationsDb,
      userGroupsService,
      wavesApiDb,
      identityFetcher,
      apiDropMapper,
      apiWaveOverviewMapper,
      identityChainIds
    },
    wave
  };
}

describe('ApiWaveV2Service', () => {
  it('searches waves with V2 overview pagination', async () => {
    const { service, deps } = createService();
    const waveEntities = [
      makeWave({ id: 'wave-1' }),
      makeWave({ id: 'wave-2' }),
      makeWave({ id: 'wave-3' })
    ];
    deps.wavesApiDb.searchWaves.mockResolvedValue(waveEntities);
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findWaves(
      {
        view: ApiWavesV2ListType.Search,
        page: 2,
        page_size: 2,
        name: 'art',
        author: 'alice',
        direct_message: false
      },
      ctx
    );

    expect(
      deps.identityFetcher.getProfileIdByIdentityKeyOrThrow
    ).toHaveBeenCalledWith({ identityKey: 'alice' }, ctx);
    expect(deps.wavesApiDb.searchWaves).toHaveBeenCalledWith(
      {
        author: 'resolved-profile-1',
        name: 'art',
        limit: 3,
        offset: 2,
        serial_no_less_than: undefined,
        group_id: undefined,
        direct_message: false
      },
      ['group-1'],
      ctx
    );
    expect(deps.apiWaveOverviewMapper.mapWaves).toHaveBeenCalledWith(
      waveEntities.slice(0, 2),
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(result).toEqual({
      data: [{ id: 'wave-1' }, { id: 'wave-2' }],
      page: 2,
      next: true
    });
  });

  it('gets overview waves with V2 overview pagination', async () => {
    const { service, deps } = createService();
    const waveEntities = [
      makeWave({ id: 'wave-1' }),
      makeWave({ id: 'wave-2' })
    ];
    deps.wavesApiDb.findMostSubscribedWaves.mockResolvedValue(waveEntities);
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findWaves(
      {
        view: ApiWavesV2ListType.Overview,
        page: 1,
        page_size: 1,
        overview_type: ApiWavesOverviewType.MostSubscribed,
        only_waves_followed_by_authenticated_user: true,
        direct_message: true,
        pinned: ApiWavesPinFilter.Pinned
      },
      ctx
    );

    expect(deps.wavesApiDb.findMostSubscribedWaves).toHaveBeenCalledWith({
      authenticated_user_id: 'viewer-1',
      only_waves_followed_by_authenticated_user: true,
      offset: 0,
      limit: 2,
      eligibleGroups: ['group-1'],
      direct_message: true,
      pinned: ApiWavesPinFilter.Pinned
    });
    expect(result).toEqual({
      data: [{ id: 'wave-1' }],
      page: 1,
      next: true
    });
  });

  it('gets favourite waves for an identity with V2 overview pagination', async () => {
    const { service, deps } = createService();
    const waveEntities = [
      makeWave({ id: 'wave-1' }),
      makeWave({ id: 'wave-2' }),
      makeWave({ id: 'wave-3' })
    ];
    deps.wavesApiDb.findFavouriteWavesOfIdentity.mockResolvedValue(
      waveEntities
    );
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findWaves(
      {
        view: ApiWavesV2ListType.Favourites,
        page: 2,
        page_size: 2,
        identity: 'bob'
      },
      ctx
    );

    expect(
      deps.identityFetcher.getProfileIdByIdentityKeyOrThrow
    ).toHaveBeenCalledWith({ identityKey: 'bob' }, ctx);
    expect(deps.wavesApiDb.findFavouriteWavesOfIdentity).toHaveBeenCalledWith(
      {
        identityId: 'resolved-profile-1',
        eligibleGroups: ['group-1'],
        limit: 3,
        offset: 2
      },
      ctx
    );
    expect(result).toEqual({
      data: [{ id: 'wave-1' }, { id: 'wave-2' }],
      page: 2,
      next: true
    });
  });

  it('gets hot waves with V2 overview pagination', async () => {
    const { service, deps } = createService();
    const waveEntities = [
      makeWave({ id: 'wave-1' }),
      makeWave({ id: 'wave-2' })
    ];
    deps.wavesApiDb.findHotWaves.mockResolvedValue(waveEntities);
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findWaves(
      {
        view: ApiWavesV2ListType.Hot,
        page: 2,
        page_size: 1,
        exclude_followed: false
      },
      ctx
    );

    expect(deps.wavesApiDb.findHotWaves).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 2,
        offset: 1,
        authenticated_user_id: 'viewer-1',
        exclude_followed: false
      }),
      ctx
    );
    expect(result).toEqual({
      data: [{ id: 'wave-1' }],
      page: 2,
      next: true
    });
  });

  it('gets scored overview waves excluding followed waves', async () => {
    const { service, deps } = createService();
    const waveEntities = [
      makeWave({ id: 'wave-1' }),
      makeWave({ id: 'wave-2' })
    ];
    deps.wavesApiDb.findScoredRecentlyDroppedToWaves.mockResolvedValue(
      waveEntities
    );
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findWaves(
      {
        view: ApiWavesV2ListType.Overview,
        overview_type: ApiWavesOverviewType.ScoredRecentlyDroppedTo,
        page: 2,
        page_size: 1,
        score_sort: ApiWaveScoreSort.Rep,
        exclude_followed: true
      },
      ctx
    );

    expect(
      deps.wavesApiDb.findScoredRecentlyDroppedToWaves
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 2,
        offset: 1,
        authenticated_user_id: 'viewer-1',
        score_sort: ApiWaveScoreSort.Rep,
        exclude_followed: true
      })
    );
    expect(result).toEqual({
      data: [{ id: 'wave-1' }],
      page: 2,
      next: true
    });
  });

  it('gets official waves visible to the caller', async () => {
    const { service, deps } = createService();
    const waveEntities = [
      makeWave({ id: 'wave-1' }),
      makeWave({ id: 'wave-2' })
    ];
    deps.wavesApiDb.findOfficialWaves.mockResolvedValue(waveEntities);
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findOfficialWaves(ctx);

    expect(deps.wavesApiDb.findOfficialWaves).toHaveBeenCalledWith(
      ['group-1'],
      ctx
    );
    expect(deps.apiWaveOverviewMapper.mapWaves).toHaveBeenCalledWith(
      waveEntities,
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(result).toEqual([{ id: 'wave-1' }, { id: 'wave-2' }]);
  });

  it('finds a visible wave feed and maps drops with V2 models', async () => {
    const { service, deps, wave } = createService();
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1'),
      connection: {} as any
    };

    const result = await service.findDropsFeed(
      {
        wave_id: 'wave-1',
        drop_id: null,
        amount: 10,
        serial_no_limit: 99,
        search_strategy: ApiDropSearchStrategy.Older,
        drop_type: ApiDropType.Chat,
        curation_id: 'curation-1'
      },
      ctx
    );

    expect(result).toEqual({
      drops: [{ id: 'drop-1' }],
      wave: { id: 'wave-1' }
    });
    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).toHaveBeenCalledWith('viewer-1', undefined);
    expect(deps.curationsDb.findWaveCurationById).toHaveBeenCalledWith(
      { id: 'curation-1' },
      ctx.connection
    );
    expect(deps.dropsDb.findLatestDropsSimple).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        amount: 10,
        serial_no_limit: 99,
        search_strategy: ApiDropSearchStrategy.Older,
        curation_id: 'curation-1',
        drop_type: DropType.CHAT,
        exclude_replies: false
      },
      ctx
    );
    expect(deps.apiWaveOverviewMapper.mapWaves).toHaveBeenCalledWith(
      [wave],
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      [makeDrop()],
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
  });

  it.each([false, true])(
    'adds only visible feed references (restricted proxy: %s)',
    async (restrictedProxy) => {
      const { service, deps } = createService();
      const dropIds = [
        'entry-drop',
        'ordinary-drop',
        'hidden-drop',
        'blocked-drop'
      ];
      deps.dropsDb.findLatestDropsSimple.mockResolvedValue(
        dropIds.map((id) => makeDrop({ id }))
      );
      deps.apiWaveOverviewMapper.mapWaves.mockResolvedValue({
        'wave-1': { id: 'wave-1', has_competition: true }
      });
      deps.apiDropMapper.mapDrops.mockResolvedValue({
        'entry-drop': { id: 'entry-drop', drop_type: 'CHAT' },
        'ordinary-drop': { id: 'ordinary-drop', drop_type: 'CHAT' },
        'hidden-drop': {
          id: 'hidden-drop',
          moderation: { can_view: false }
        },
        'blocked-drop': {
          id: 'blocked-drop',
          viewer_context: { author_blocked: true }
        }
      });
      const findReferences = jest
        .spyOn(competitionService, 'findFeedEntryReferences')
        .mockResolvedValue(
          ['entry-drop', 'hidden-drop', 'blocked-drop'].map((drop_id) => ({
            drop_id,
            competition_id: 'competition-1',
            entry_id: 'entry-1'
          }))
        );
      const proxyPresentation = jest
        .spyOn(contentModerationDb, 'getPresentations')
        .mockResolvedValue({
          'entry-drop': {
            viewer: { author_blocked: false, drop_hidden: true },
            moderation: { can_view: true, status: DropModerationStatus.VISIBLE }
          }
        });
      const ctx = restrictedProxy
        ? {
            authenticationContext: new AuthenticationContext({
              authenticatedWallet: null,
              authenticatedProfileId: 'delegate',
              roleProfileId: 'viewer',
              activeProxyActions: []
            })
          }
        : {};
      try {
        const result = await service.findDropsFeed(
          {
            wave_id: 'wave-1',
            drop_id: null,
            amount: 10,
            serial_no_limit: null,
            search_strategy: ApiDropSearchStrategy.Older,
            drop_type: null,
            curation_id: null
          },
          ctx
        );
        expect(findReferences).toHaveBeenCalledTimes(1);
        expect(findReferences.mock.calls[0][1]).toEqual(dropIds);
        if (restrictedProxy) {
          expect(proxyPresentation).toHaveBeenCalledWith(
            [
              makeDrop({ id: 'entry-drop' }),
              makeDrop({ id: 'hidden-drop' }),
              makeDrop({ id: 'blocked-drop' })
            ],
            'viewer',
            undefined
          );
        } else {
          expect(proxyPresentation).not.toHaveBeenCalled();
        }
        expect(result.drops.map((drop) => drop.competition_entry)).toEqual([
          restrictedProxy
            ? null
            : { competition_id: 'competition-1', entry_id: 'entry-1' },
          null,
          null,
          null
        ]);
      } finally {
        findReferences.mockRestore();
        proxyPresentation.mockRestore();
      }
    }
  );

  it('leaves replies out of the main feed of collapsed-reply waves', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findWaveByIdOrNull.mockResolvedValue(
      makeWave({ chat_replies_collapsed: true })
    );
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1'),
      connection: {} as any
    };

    await service.findDropsFeed(
      {
        wave_id: 'wave-1',
        drop_id: null,
        amount: 10,
        serial_no_limit: 99,
        search_strategy: ApiDropSearchStrategy.Older,
        drop_type: ApiDropType.Chat,
        curation_id: null
      },
      ctx
    );

    expect(deps.dropsDb.findLatestDropsSimple).toHaveBeenCalledWith(
      expect.objectContaining({ wave_id: 'wave-1', exclude_replies: true }),
      ctx
    );
  });

  it('finds curation drops and maps them with V2 models', async () => {
    const { service, deps } = createService();
    const curationDrops = [
      makeDrop({ id: 'curated-drop-1' }),
      makeDrop({ id: 'curated-drop-2' }),
      makeDrop({ id: 'curated-drop-3' })
    ];
    deps.dropsDb.findDropsByCurationPriorityOrder.mockResolvedValue(
      curationDrops
    );
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findWaveCurationDrops(
      {
        wave_id: 'wave-1',
        curation_id: 'curation-1',
        page: 2,
        page_size: 2
      },
      ctx
    );

    expect(deps.curationsDb.findWaveCurationById).toHaveBeenCalledWith(
      { id: 'curation-1' },
      undefined
    );
    expect(deps.dropsDb.findDropsByCurationPriorityOrder).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        curation_id: 'curation-1',
        limit: 3,
        offset: 2
      },
      ctx
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      curationDrops.slice(0, 2),
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(result).toEqual({
      data: [{ id: 'curated-drop-1' }, { id: 'curated-drop-2' }],
      page: 2,
      next: true
    });
  });

  it('pages one author competition drops after checking wave visibility', async () => {
    const { service, deps } = createService();
    const competitionDrops = [
      makeDrop({ id: 'entry-1', drop_type: DropType.PARTICIPATORY }),
      makeDrop({ id: 'entry-2', drop_type: DropType.PARTICIPATORY }),
      makeDrop({ id: 'entry-3', drop_type: DropType.PARTICIPATORY })
    ];
    deps.dropsDb.findWaveCompetitionDropsByAuthor.mockResolvedValue(
      competitionDrops
    );
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findWaveCompetitionDrops(
      {
        wave_id: 'wave-1',
        author_id: 'author-1',
        drop_type: DropType.PARTICIPATORY,
        page: 2,
        page_size: 2
      },
      ctx
    );

    expect(deps.dropsDb.findWaveCompetitionDropsByAuthor).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        author_id: 'author-1',
        drop_type: DropType.PARTICIPATORY,
        limit: 3,
        offset: 2
      },
      ctx
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      competitionDrops.slice(0, 2),
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(result).toEqual({
      data: [{ id: 'entry-1' }, { id: 'entry-2' }],
      page: 2,
      next: true
    });
  });

  it('finds reply feeds with a V2 root drop and trace', async () => {
    const { service, deps } = createService();
    const rootDrop = makeDrop({ id: 'root-drop' });
    const reply = makeDrop({ id: 'reply-1', reply_to_drop_id: 'root-drop' });
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(rootDrop);
    deps.dropsDb.findLatestDropRepliesSimple.mockResolvedValue([reply]);

    const result = await service.findDropsFeed(
      {
        wave_id: 'wave-1',
        drop_id: 'root-drop',
        amount: 5,
        serial_no_limit: null,
        search_strategy: ApiDropSearchStrategy.Newer,
        drop_type: null,
        curation_id: null
      },
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result).toEqual({
      drops: [{ id: 'reply-1' }],
      wave: { id: 'wave-1' },
      trace: [{ drop_id: 'root-drop', is_deleted: false }],
      root_drop: { id: 'root-drop' }
    });
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'root-drop',
      ['group-1'],
      undefined
    );
    expect(deps.dropsDb.findLatestDropRepliesSimple).toHaveBeenCalledWith(
      {
        drop_id: 'root-drop',
        amount: 5,
        serial_no_limit: null,
        search_strategy: ApiDropSearchStrategy.Newer,
        curation_id: null,
        drop_type: null
      },
      expect.any(Object)
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      [rootDrop, reply],
      expect.any(Object),
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
  });

  it('finds reply feeds by drop id and resolves the owning visible wave', async () => {
    const { service, deps } = createService();
    const rootDrop = makeDrop({ id: 'root-drop', wave_id: 'wave-1' });
    const reply = makeDrop({ id: 'reply-1', reply_to_drop_id: 'root-drop' });
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(rootDrop);
    deps.dropsDb.findLatestDropRepliesSimple.mockResolvedValue([reply]);

    const result = await service.findDropRepliesFeed(
      {
        drop_id: 'root-drop',
        amount: 5,
        serial_no_limit: null,
        search_strategy: ApiDropSearchStrategy.Newer,
        drop_type: null
      },
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result).toEqual({
      drops: [{ id: 'reply-1' }],
      wave: { id: 'wave-1' },
      trace: [{ drop_id: 'root-drop', is_deleted: false }],
      root_drop: { id: 'root-drop' }
    });
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledTimes(
      1
    );
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'root-drop',
      ['group-1'],
      undefined
    );
    expect(deps.dropsDb.findWaveByIdOrNull).toHaveBeenCalledWith(
      'wave-1',
      undefined
    );
    expect(deps.dropsDb.findLatestDropRepliesSimple).toHaveBeenCalledWith(
      {
        drop_id: 'root-drop',
        amount: 5,
        serial_no_limit: null,
        search_strategy: ApiDropSearchStrategy.Newer,
        curation_id: null,
        drop_type: null
      },
      expect.any(Object)
    );
  });

  it('hides curation feeds when the wave is not visible', async () => {
    const { service, deps } = createService();
    deps.userGroupsService.getGroupsUserIsEligibleFor.mockResolvedValue([]);
    deps.dropsDb.findWaveByIdOrNull.mockResolvedValue(
      makeWave({ visibility_group_id: 'group-1' })
    );

    await expect(
      service.findDropsFeed(
        {
          wave_id: 'wave-1',
          drop_id: null,
          amount: 10,
          serial_no_limit: null,
          search_strategy: ApiDropSearchStrategy.Older,
          drop_type: null,
          curation_id: 'curation-1'
        },
        {
          authenticationContext: AuthenticationContext.notAuthenticated()
        }
      )
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findLatestDropsSimple).not.toHaveBeenCalled();
    expect(deps.apiDropMapper.mapDrops).not.toHaveBeenCalled();
  });

  it('searches a visible wave and maps V2 drops with no-count pagination', async () => {
    const { service, deps } = createService();
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.searchDropsInWave(
      {
        wave_id: 'wave-1',
        term: 'matching text',
        page: 2,
        size: 2
      },
      ctx
    );

    expect(deps.dropsDb.searchDropsInWave).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        term: 'matching text',
        author_id: undefined,
        after: undefined,
        before: undefined,
        limit: 3,
        offset: 2
      },
      ctx
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      [makeDrop({ id: 'search-drop-1' }), makeDrop({ id: 'search-drop-2' })],
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(result).toEqual({
      data: [{ id: 'search-drop-1' }, { id: 'search-drop-2' }],
      next: true,
      page: 2
    });
  });

  it('returns no results without revealing whether an author posted in the wave', async () => {
    const { service, deps } = createService();
    deps.dropsDb.searchDropsInWave.mockResolvedValue([]);
    deps.apiDropMapper.mapDrops.mockResolvedValue({});

    await expect(
      service.searchDropsInWave(
        {
          wave_id: 'wave-1',
          author_id: 'outsider',
          page: 1,
          size: 20
        },
        { authenticationContext: AuthenticationContext.notAuthenticated() }
      )
    ).resolves.toEqual({ data: [], next: false, page: 1 });
    expect(deps.dropsDb.searchDropsInWave).toHaveBeenCalledWith(
      expect.objectContaining({ author_id: 'outsider' }),
      expect.any(Object)
    );
  });

  it('returns author candidates only after applying wave visibility', async () => {
    const { service, deps } = createService();
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    await expect(
      service.searchWaveAuthors(
        { wave_id: 'wave-1', handle: 'ali', limit: 10 },
        ctx
      )
    ).resolves.toEqual([
      { id: 'author-1', chain_id: AUTHOR_CHAIN_ID, handle: 'alice', pfp: null }
    ]);
    expect(deps.dropsDb.searchWaveAuthors).toHaveBeenCalledWith(
      { wave_id: 'wave-1', handle: 'ali', limit: 10 },
      ctx
    );
    expect(deps.identityChainIds.findByProfileIds).toHaveBeenCalledTimes(1);
    expect(deps.identityChainIds.findByProfileIds).toHaveBeenCalledWith(
      ['author-1'],
      ctx
    );
  });

  it('gives an author whose identity is not on the chain a null chain id', async () => {
    const { service, deps } = createService();
    deps.identityChainIds.findByProfileIds.mockResolvedValue(new Map());

    await expect(
      service.searchWaveAuthors(
        { wave_id: 'wave-1', handle: 'ali', limit: 10 },
        { authenticationContext: AuthenticationContext.fromProfileId('v-1') }
      )
    ).resolves.toEqual([
      { id: 'author-1', chain_id: null, handle: 'alice', pfp: null }
    ]);
  });

  it('does not expose author candidates when the wave is not visible', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findWaveByIdOrNull.mockResolvedValue(
      makeWave({ visibility_group_id: 'private-group' })
    );

    await expect(
      service.searchWaveAuthors(
        { wave_id: 'wave-1', handle: '', limit: 10 },
        { authenticationContext: AuthenticationContext.notAuthenticated() }
      )
    ).rejects.toThrow(NotFoundException);
    expect(deps.dropsDb.searchWaveAuthors).not.toHaveBeenCalled();
  });
  it('searches all readable waves and embeds wave context with bounded pagination', async () => {
    const { service, deps } = createService();
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };
    const result = await service.searchDrops(
      { term: 'hello', author_id: 'author-1', page: 2, size: 2 },
      ctx
    );
    expect(deps.dropsDb.searchDropsInWave).toHaveBeenCalledWith(
      {
        term: 'hello',
        author_id: 'author-1',
        group_ids_user_is_eligible_for: ['group-1'],
        limit: 3,
        offset: 0,
        cursor: undefined
      },
      ctx
    );
    expect(deps.wavesApiDb.findWavesByIdsEligibleForRead).toHaveBeenCalledWith(
      ['wave-1'],
      ['group-1'],
      undefined
    );
    expect(result).toEqual({
      data: [
        { id: 'search-drop-1', wave: { id: 'wave-1' } },
        { id: 'search-drop-2', wave: { id: 'wave-1' } }
      ],
      page: 2,
      next: true,
      cursor: encodeDropSearchCursor({ created_at: 100, id: 'search-drop-2' })
    });
  });

  it('does not emit a cross-wave result if its wave loses visibility during mapping', async () => {
    const { service, deps } = createService();
    deps.wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue([]);
    const result = await service.searchDrops(
      { term: 'hello', page: 1, size: 2 },
      {}
    );
    expect(result.data).toEqual([]);
    expect(result.next).toBe(true);
    expect(result.cursor).toBe(
      encodeDropSearchCursor({ created_at: 100, id: 'search-drop-2' })
    );
  });
});

describe('ApiWaveV2Service wave stays_on_site', () => {
  const ctx = () => ({
    authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
  });

  function setup() {
    const overviews = waveOverviewMapperWithScope({
      staying: ['staying-wave']
    });
    const { service, deps } = createService({
      waveOverviewMapper: overviews.mapper
    });
    return { service, deps, staysForDisplay: overviews.staysForDisplay };
  }

  it.each([
    ['moved-wave', false],
    ['staying-wave', true]
  ])(
    'marks the wave of a drops feed and a reply feed in %s',
    async (waveId, staysOnSite) => {
      const { service, deps } = setup();
      deps.dropsDb.findWaveByIdOrNull.mockResolvedValue(
        makeWave({ id: waveId })
      );
      deps.dropsDb.findLatestDropsSimple.mockResolvedValue([
        makeDrop({ wave_id: waveId })
      ]);
      deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(
        makeDrop({ id: 'root-drop', wave_id: waveId })
      );
      deps.dropsDb.findLatestDropRepliesSimple.mockResolvedValue([
        makeDrop({
          id: 'reply-1',
          wave_id: waveId,
          reply_to_drop_id: 'root-drop'
        })
      ]);
      const request = {
        wave_id: waveId,
        amount: 10,
        serial_no_limit: null,
        search_strategy: ApiDropSearchStrategy.Older,
        drop_type: null,
        curation_id: null
      };

      const feed = await service.findDropsFeed(
        { ...request, drop_id: null },
        ctx()
      );
      const replies = await service.findDropsFeed(
        { ...request, drop_id: 'root-drop' },
        ctx()
      );

      expect(feed.wave.id).toBe(waveId);
      expect(feed.wave.stays_on_site).toBe(staysOnSite);
      expect(replies.wave.id).toBe(waveId);
      expect(replies.wave.stays_on_site).toBe(staysOnSite);
    }
  );

  it('marks each result wave in a drop search across waves, from one lookup', async () => {
    const { service, deps, staysForDisplay } = setup();
    deps.dropsDb.searchDropsInWave.mockResolvedValue([
      makeDrop({ id: 'moved-drop', wave_id: 'moved-wave' }),
      makeDrop({ id: 'staying-drop', wave_id: 'staying-wave' })
    ]);
    deps.wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue([
      makeWave({ id: 'moved-wave' }),
      makeWave({ id: 'staying-wave' })
    ]);

    const result = await service.searchDrops(
      { term: 'hello', page: 1, size: 2 },
      ctx()
    );

    expect(
      result.data.map((drop) => [drop.id, drop.wave?.stays_on_site])
    ).toEqual([
      ['moved-drop', false],
      ['staying-drop', true]
    ]);
    expect(staysForDisplay).toHaveBeenCalledTimes(1);
    expect(staysForDisplay).toHaveBeenCalledWith(
      ['moved-wave', 'staying-wave'],
      expect.anything()
    );
  });
});
