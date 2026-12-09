import { AuthenticationContext } from '@/auth-context';
import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';
import {
  DropBoostEntity,
  DropEntity,
  DropMediaEntity,
  DropMetadataEntity,
  DropPartEntity,
  DropType
} from '@/entities/IDrop';
import {
  WaveCreditScope,
  WaveCreditType,
  WaveEntity,
  WaveType
} from '@/entities/IWave';
import { NotFoundException } from '@/exceptions';
import { ApiDropV2Service } from './api-drop-v2.service';
import {
  AttachmentEntity,
  AttachmentKind,
  AttachmentStatus,
  DropAttachmentEntity
} from '@/entities/IAttachment';
import {
  ProfileActivityLog,
  ProfileActivityLogType
} from '@/entities/IProfileActivityLog';
import { PageSortDirection } from '@/api/page-request';
import { ApiPageSortDirection } from '@/api/generated/models/ApiPageSortDirection';
import { Logger } from '@/logging';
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

function makeMetadata(
  overrides: Partial<DropMetadataEntity> = {}
): DropMetadataEntity {
  return {
    id: '1',
    drop_id: 'drop-1',
    data_key: 'season',
    data_value: '1',
    wave_id: 'wave-1',
    ...overrides
  };
}

function makePart(overrides: Partial<DropPartEntity> = {}): DropPartEntity {
  return {
    drop_id: 'drop-1',
    drop_part_id: 1,
    content: 'Part content',
    quoted_drop_id: null,
    quoted_drop_part_id: null,
    wave_id: 'wave-1',
    ...overrides
  };
}

function makeMedia(overrides: Partial<DropMediaEntity> = {}): DropMediaEntity {
  return {
    id: 'media-1',
    drop_id: 'drop-1',
    drop_part_id: 1,
    url: 'https://example.com/image.png',
    mime_type: 'image/png',
    media_upload_id: null,
    wave_id: 'wave-1',
    ...overrides
  };
}

function makeDropAttachment(
  overrides: Partial<DropAttachmentEntity> = {}
): DropAttachmentEntity {
  return {
    drop_id: 'drop-1',
    drop_part_id: 1,
    attachment_id: 'attachment-1',
    wave_id: 'wave-1',
    ...overrides
  };
}

function makeAttachment(
  overrides: Partial<AttachmentEntity> = {}
): AttachmentEntity {
  return {
    id: 'attachment-1',
    owner_profile_id: 'author-1',
    original_file_name: 'file.pdf',
    kind: AttachmentKind.PDF,
    declared_mime: 'application/pdf',
    detected_mime: null,
    status: AttachmentStatus.READY,
    original_bucket: null,
    original_key: null,
    size_bytes: null,
    sha256: null,
    guardduty_status: null,
    verdict: null,
    ipfs_cid: null,
    ipfs_url: 'https://example.com/file.pdf',
    error_reason: null,
    created_at: 100,
    updated_at: 100,
    ...overrides
  };
}

function makeBoost(overrides: Partial<DropBoostEntity> = {}): DropBoostEntity {
  return {
    drop_id: 'drop-1',
    booster_id: 'booster-1',
    boosted_at: 200,
    wave_id: 'wave-1',
    ...overrides
  };
}

function makeVoteEditLog(
  overrides: Partial<ProfileActivityLog> = {}
): ProfileActivityLog {
  return {
    id: 'log-1',
    profile_id: 'voter-1',
    target_id: 'drop-1',
    proxy_id: null,
    contents: JSON.stringify({
      oldVote: 1,
      newVote: 2
    }),
    type: ProfileActivityLogType.DROP_VOTE_EDIT,
    additional_data_1: 'author-1',
    additional_data_2: 'wave-1',
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides
  };
}

function createService({
  waveOverviewMapper
}: {
  readonly waveOverviewMapper?: ApiWaveOverviewMapper;
} = {}) {
  const dropsDb = {
    findDropByIdWithEligibilityCheck: jest.fn().mockResolvedValue(makeDrop()),
    findWaveByIdOrNull: jest.fn().mockResolvedValue(makeWave()),
    findMetadataByDropId: jest.fn().mockResolvedValue([]),
    findDropPartByDropIdAndPartNo: jest.fn().mockResolvedValue(makePart()),
    findDropPartMedia: jest.fn().mockResolvedValue([]),
    findDropBoostsByDropId: jest.fn().mockResolvedValue([]),
    findVisibleDrops: jest.fn().mockResolvedValue([]),
    findCuratedProfileWaveDrops: jest.fn().mockResolvedValue([]),
    findBoostedDrops: jest.fn().mockResolvedValue([]),
    countBoostedDrops: jest.fn().mockResolvedValue(0),
    findDropVoteEditLogEntities: jest.fn().mockResolvedValue([]),
    findDropVotersByAbsoluteVote: jest.fn().mockResolvedValue([]),
    findAllDropVotersByVoteDesc: jest.fn().mockResolvedValue([]),
    countDropVotersByAbsoluteVote: jest.fn().mockResolvedValue(0),
    getWinnerDropVoters: jest.fn().mockResolvedValue([]),
    getAllWinnerDropVotersByVoteDesc: jest.fn().mockResolvedValue([]),
    countWinnerDropVoters: jest.fn().mockResolvedValue(0)
  };
  const userGroupsService = {
    getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue(['group-1'])
  };
  const wavesApiDb = {
    findWavesByIdsEligibleForRead: jest.fn().mockResolvedValue([makeWave()])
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
  const apiWaveOverviewMapper = {
    mapWaves: jest.fn().mockResolvedValue({
      'wave-1': { id: 'wave-1' }
    })
  };
  const identityFetcher = {
    getDropResolvedIdentityProfilesV2ByIds: jest.fn().mockResolvedValue({}),
    getApiIdentityOverviewsByIds: jest.fn().mockResolvedValue({}),
    getProfileIdByIdentityKeyOrThrow: jest
      .fn()
      .mockResolvedValue('resolved-profile-1')
  };
  const attachmentsDb = {
    getDropPartAttachments: jest.fn().mockResolvedValue([]),
    findAttachmentsByIds: jest.fn().mockResolvedValue({})
  };
  const reactionsDb = {
    getReactionProfilesByDropId: jest.fn().mockResolvedValue([])
  };
  const moderationDb = {
    getPresentations: jest.fn().mockImplementation((drops: DropEntity[]) =>
      Promise.resolve(
        Object.fromEntries(
          drops.map((drop) => [
            drop.id,
            {
              viewer: { author_blocked: false, drop_hidden: false },
              moderation: { status: 'VISIBLE', can_view: true }
            }
          ])
        )
      )
    )
  };
  const dropVotingDb = {
    getDropVoteDistribution: jest.fn().mockResolvedValue([])
  };

  return {
    service: new ApiDropV2Service(
      dropsDb as any,
      userGroupsService as any,
      wavesApiDb as any,
      apiDropMapper as any,
      (waveOverviewMapper ?? apiWaveOverviewMapper) as any,
      identityFetcher as any,
      attachmentsDb as any,
      reactionsDb as any,
      moderationDb as any,
      dropVotingDb as any
    ),
    deps: {
      dropsDb,
      userGroupsService,
      wavesApiDb,
      apiDropMapper,
      apiWaveOverviewMapper,
      identityFetcher,
      attachmentsDb,
      reactionsDb,
      moderationDb,
      dropVotingDb
    }
  };
}

describe('ApiDropV2Service', () => {
  describe('findVoteSummaryByDropIdOrThrow', () => {
    afterEach(() => jest.restoreAllMocks());

    const requestContext = {
      authenticationContext: AuthenticationContext.notAuthenticated()
    };
    const firstVoter = {
      id: 'voter-1',
      primary_address: '0x1',
      level: 1,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 0
      }
    };
    const secondVoter = {
      id: 'voter-2',
      primary_address: '0x2',
      level: 2,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 0
      }
    };

    function setParticipatoryDrop(
      deps: ReturnType<typeof createService>['deps']
    ) {
      deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(
        makeDrop({ drop_type: DropType.PARTICIPATORY })
      );
    }

    it.each([
      {
        name: 'positive-only',
        rows: [
          {
            drop_id: 'drop-1',
            voter_id: 'voter-1',
            vote: 10,
            positive_total: 10,
            negative_total: 0
          }
        ],
        identities: { 'voter-1': firstVoter },
        expectedPositiveVotes: [{ voter: firstVoter, vote: 10 }],
        expectedNegativeVotes: []
      },
      {
        name: 'negative-only',
        rows: [
          {
            drop_id: 'drop-1',
            voter_id: 'voter-1',
            vote: -7,
            positive_total: 0,
            negative_total: -7
          }
        ],
        identities: { 'voter-1': firstVoter },
        expectedPositiveVotes: [],
        expectedNegativeVotes: [{ voter: firstVoter, vote: -7 }]
      },
      {
        name: 'mixed',
        rows: [
          {
            drop_id: 'drop-1',
            voter_id: 'voter-1',
            vote: 10,
            positive_total: 10,
            negative_total: -7
          },
          {
            drop_id: 'drop-1',
            voter_id: 'voter-2',
            vote: -7,
            positive_total: 10,
            negative_total: -7
          }
        ],
        identities: { 'voter-1': firstVoter, 'voter-2': secondVoter },
        expectedPositiveVotes: [{ voter: firstVoter, vote: 10 }],
        expectedNegativeVotes: [{ voter: secondVoter, vote: -7 }]
      }
    ])(
      'returns authoritative totals for $name allocations',
      async (testCase) => {
        const { service, deps } = createService();
        setParticipatoryDrop(deps);
        deps.dropVotingDb.getDropVoteDistribution.mockResolvedValue(
          testCase.rows
        );
        deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue(
          testCase.identities
        );

        const result = await service.findVoteSummaryByDropIdOrThrow(
          'drop-1',
          requestContext
        );

        expect(result).toEqual({
          vote_distribution: {
            positive_total: testCase.rows[0].positive_total,
            negative_total: testCase.rows[0].negative_total,
            positive_votes: testCase.expectedPositiveVotes,
            negative_votes: testCase.expectedNegativeVotes
          }
        });
      }
    );

    it('retains totals and resolved voters when identity enrichment is partial', async () => {
      const { service, deps } = createService();
      setParticipatoryDrop(deps);
      deps.dropVotingDb.getDropVoteDistribution.mockResolvedValue([
        {
          drop_id: 'drop-1',
          voter_id: 'voter-1',
          vote: 10,
          positive_total: 15,
          negative_total: 0
        },
        {
          drop_id: 'drop-1',
          voter_id: 'voter-2',
          vote: 5,
          positive_total: 15,
          negative_total: 0
        }
      ]);
      deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
        'voter-2': secondVoter
      });

      const result = await service.findVoteSummaryByDropIdOrThrow(
        'drop-1',
        requestContext
      );

      expect(result).toEqual({
        vote_distribution: {
          positive_total: 15,
          negative_total: 0,
          positive_votes: [{ voter: secondVoter, vote: 5 }],
          negative_votes: []
        }
      });
    });

    it('retains totals when identity enrichment fails', async () => {
      const { service, deps } = createService();
      const warn = jest
        .spyOn(Logger.get('ApiDropV2Service'), 'warn')
        .mockImplementation();
      setParticipatoryDrop(deps);
      deps.dropVotingDb.getDropVoteDistribution.mockResolvedValue([
        {
          drop_id: 'drop-1',
          voter_id: 'voter-1',
          vote: 10,
          positive_total: 10,
          negative_total: 0
        }
      ]);
      deps.identityFetcher.getApiIdentityOverviewsByIds.mockRejectedValue(
        new Error('profile query unavailable')
      );

      const result = await service.findVoteSummaryByDropIdOrThrow(
        'drop-1',
        requestContext
      );

      expect(result).toEqual({
        vote_distribution: {
          positive_total: 10,
          negative_total: 0,
          positive_votes: [],
          negative_votes: []
        }
      });
      expect(warn).toHaveBeenCalledWith(
        'Drop vote summary identity enrichment unavailable',
        expect.any(Error)
      );
    });

    it('omits distributions for unsupported and zero-vote drops', async () => {
      const { service, deps } = createService();

      await expect(
        service.findVoteSummaryByDropIdOrThrow('drop-1', requestContext)
      ).resolves.toEqual({});
      expect(deps.dropVotingDb.getDropVoteDistribution).not.toHaveBeenCalled();

      setParticipatoryDrop(deps);
      await expect(
        service.findVoteSummaryByDropIdOrThrow('drop-1', requestContext)
      ).resolves.toEqual({});
      expect(deps.dropVotingDb.getDropVoteDistribution).toHaveBeenCalledTimes(
        1
      );
      expect(
        deps.identityFetcher.getApiIdentityOverviewsByIds
      ).not.toHaveBeenCalled();
    });

    it('omits distributions for moderated drops', async () => {
      const { service, deps } = createService();
      setParticipatoryDrop(deps);
      deps.moderationDb.getPresentations.mockResolvedValue({
        'drop-1': {
          viewer: { author_blocked: false, drop_hidden: false },
          moderation: { status: 'MODERATOR_REMOVED', can_view: false }
        }
      });

      await expect(
        service.findVoteSummaryByDropIdOrThrow('drop-1', requestContext)
      ).resolves.toEqual({});
      expect(deps.dropVotingDb.getDropVoteDistribution).not.toHaveBeenCalled();
    });

    it('does not publish invalid allocation totals', async () => {
      const { service, deps } = createService();
      setParticipatoryDrop(deps);
      deps.dropVotingDb.getDropVoteDistribution.mockResolvedValue([
        {
          drop_id: 'drop-1',
          voter_id: 'voter-1',
          vote: 10,
          positive_total: Number.MAX_SAFE_INTEGER,
          negative_total: -1
        }
      ]);

      await expect(
        service.findVoteSummaryByDropIdOrThrow('drop-1', requestContext)
      ).resolves.toEqual({});
      expect(
        deps.identityFetcher.getApiIdentityOverviewsByIds
      ).not.toHaveBeenCalled();
    });

    it('surfaces authoritative vote query failures for client retry', async () => {
      const { service, deps } = createService();
      setParticipatoryDrop(deps);
      const queryError = new Error('vote query unavailable');
      deps.dropVotingDb.getDropVoteDistribution.mockRejectedValue(queryError);

      await expect(
        service.findVoteSummaryByDropIdOrThrow('drop-1', requestContext)
      ).rejects.toBe(queryError);
      expect(
        deps.identityFetcher.getApiIdentityOverviewsByIds
      ).not.toHaveBeenCalled();
    });

    it('does not expose summaries for invisible drops', async () => {
      const { service, deps } = createService();
      deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

      await expect(
        service.findVoteSummaryByDropIdOrThrow('drop-1', requestContext)
      ).rejects.toThrow(NotFoundException);
      expect(deps.dropVotingDb.getDropVoteDistribution).not.toHaveBeenCalled();
    });
  });

  it('finds visible V2 drops by parent drop id', async () => {
    const { service, deps } = createService();
    const parentDrop = makeDrop({ id: 'parent-drop' });
    const firstReply = makeDrop({
      id: 'reply-1',
      reply_to_drop_id: 'parent-drop'
    });
    const secondReply = makeDrop({
      id: 'reply-2',
      reply_to_drop_id: 'parent-drop'
    });
    const overflowReply = makeDrop({
      id: 'reply-3',
      reply_to_drop_id: 'parent-drop'
    });
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    const ctx = { authenticationContext, connection };
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(parentDrop);
    deps.dropsDb.findVisibleDrops.mockResolvedValue([
      firstReply,
      secondReply,
      overflowReply
    ]);

    const result = await service.findDrops(
      {
        parent_drop_id: 'parent-drop',
        serial_nos: null,
        ids: null,
        page_size: 2,
        page: 2
      },
      ctx
    );

    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).toHaveBeenCalledWith('viewer-1', undefined);
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'parent-drop',
      ['group-1'],
      connection
    );
    expect(deps.dropsDb.findVisibleDrops).toHaveBeenCalledWith(
      {
        parent_drop_id: 'parent-drop',
        serial_nos: null,
        ids: null,
        group_ids_user_is_eligible_for: ['group-1'],
        limit: 3,
        offset: 2
      },
      ctx
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      [firstReply, secondReply],
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(deps.wavesApiDb.findWavesByIdsEligibleForRead).toHaveBeenCalledWith(
      ['wave-1'],
      ['group-1'],
      connection
    );
    expect(deps.apiWaveOverviewMapper.mapWaves).toHaveBeenCalledWith(
      [makeWave()],
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(result).toEqual({
      data: [
        { id: 'reply-1', wave: { id: 'wave-1' } },
        { id: 'reply-2', wave: { id: 'wave-1' } }
      ],
      page: 2,
      next: true
    });
  });

  it('throws when parent drop is missing or not visible', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findDrops(
        {
          parent_drop_id: 'missing-parent',
          serial_nos: null,
          ids: null,
          page_size: 50,
          page: 1
        },
        { authenticationContext: AuthenticationContext.notAuthenticated() }
      )
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findVisibleDrops).not.toHaveBeenCalled();
    expect(deps.apiDropMapper.mapDrops).not.toHaveBeenCalled();
  });

  it('finds visible V2 drops by serial numbers', async () => {
    const { service, deps } = createService();
    const firstDrop = makeDrop({ id: 'drop-1', serial_no: 10 });
    const secondDrop = makeDrop({
      id: 'drop-2',
      serial_no: 8,
      wave_id: 'wave-2'
    });
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const ctx = { authenticationContext };
    deps.dropsDb.findVisibleDrops.mockResolvedValue([firstDrop, secondDrop]);
    deps.wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue([
      makeWave(),
      makeWave({ id: 'wave-2', name: 'Wave 2' })
    ]);
    deps.apiWaveOverviewMapper.mapWaves.mockResolvedValue({
      'wave-1': { id: 'wave-1' },
      'wave-2': { id: 'wave-2' }
    });

    const result = await service.findDrops(
      {
        parent_drop_id: null,
        serial_nos: [10, 8],
        ids: null,
        page_size: 50,
        page: 1
      },
      ctx
    );

    expect(
      deps.dropsDb.findDropByIdWithEligibilityCheck
    ).not.toHaveBeenCalled();
    expect(deps.dropsDb.findVisibleDrops).toHaveBeenCalledWith(
      {
        parent_drop_id: null,
        serial_nos: [10, 8],
        ids: null,
        group_ids_user_is_eligible_for: ['group-1'],
        limit: 51,
        offset: 0
      },
      ctx
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      [firstDrop, secondDrop],
      ctx,
      {
        groupIdsUserIsEligibleFor: ['group-1'],
        includeWaveWideReplyRoots: true
      }
    );
    expect(deps.wavesApiDb.findWavesByIdsEligibleForRead).toHaveBeenCalledWith(
      ['wave-1', 'wave-2'],
      ['group-1'],
      undefined
    );
    expect(result).toEqual({
      data: [
        { id: 'drop-1', wave: { id: 'wave-1' } },
        { id: 'drop-2', wave: { id: 'wave-2' } }
      ],
      page: 1,
      next: false
    });
  });

  it('finds visible V2 drops by ids', async () => {
    const { service, deps } = createService();
    const firstDrop = makeDrop({ id: 'drop-1', serial_no: 10 });
    const secondDrop = makeDrop({
      id: 'drop-2',
      serial_no: 8,
      wave_id: 'wave-2'
    });
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const ctx = { authenticationContext };
    deps.dropsDb.findVisibleDrops.mockResolvedValue([firstDrop, secondDrop]);
    deps.wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue([
      makeWave(),
      makeWave({ id: 'wave-2', name: 'Wave 2' })
    ]);
    deps.apiWaveOverviewMapper.mapWaves.mockResolvedValue({
      'wave-1': { id: 'wave-1' },
      'wave-2': { id: 'wave-2' }
    });

    const result = await service.findDrops(
      {
        parent_drop_id: null,
        serial_nos: null,
        ids: ['drop-1', 'drop-2'],
        page_size: 50,
        page: 1
      },
      ctx
    );

    expect(deps.dropsDb.findVisibleDrops).toHaveBeenCalledWith(
      {
        parent_drop_id: null,
        serial_nos: null,
        ids: ['drop-1', 'drop-2'],
        group_ids_user_is_eligible_for: ['group-1'],
        limit: 51,
        offset: 0
      },
      ctx
    );
    expect(deps.wavesApiDb.findWavesByIdsEligibleForRead).toHaveBeenCalledWith(
      ['wave-1', 'wave-2'],
      ['group-1'],
      undefined
    );
    expect(result).toEqual({
      data: [
        { id: 'drop-1', wave: { id: 'wave-1' } },
        { id: 'drop-2', wave: { id: 'wave-2' } }
      ],
      page: 1,
      next: false
    });
  });

  it('finds curated profile wave drops and maps them with V2 models', async () => {
    const { service, deps } = createService();
    const firstDrop = makeDrop({ id: 'drop-1' });
    const secondDrop = makeDrop({ id: 'drop-2' });
    const overflowDrop = makeDrop({ id: 'drop-3' });
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    deps.dropsDb.findCuratedProfileWaveDrops.mockResolvedValue([
      firstDrop,
      secondDrop,
      overflowDrop
    ]);

    const result = await service.findCuratedProfileWaveDrops(
      {
        page_size: 2,
        page: 3
      },
      { authenticationContext, connection }
    );

    expect(deps.dropsDb.findCuratedProfileWaveDrops).toHaveBeenCalledWith(
      {
        limit: 3,
        offset: 4
      },
      { authenticationContext, connection }
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      [firstDrop, secondDrop],
      { authenticationContext, connection }
    );
    expect(result).toEqual({
      data: [{ id: 'drop-1' }, { id: 'drop-2' }],
      page: 3,
      next: true
    });
  });

  it('finds visible drop and maps it with wave overview', async () => {
    const { service, deps } = createService();
    const drop = makeDrop();
    const wave = makeWave();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    const ctx = { authenticationContext, connection };
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(drop);
    deps.dropsDb.findWaveByIdOrNull.mockResolvedValue(wave);

    const result = await service.findWithWaveByIdOrThrow('drop-1', ctx);

    expect(result).toEqual({
      drop: { id: 'drop-1' },
      wave: { id: 'wave-1' }
    });
    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).toHaveBeenCalledWith('viewer-1', undefined);
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'drop-1',
      ['group-1'],
      connection
    );
    expect(deps.dropsDb.findWaveByIdOrNull).toHaveBeenCalledWith(
      'wave-1',
      connection
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith([drop], ctx);
    expect(deps.apiWaveOverviewMapper.mapWaves).toHaveBeenCalledWith(
      [wave],
      ctx
    );
  });

  it('throws when drop is missing or not visible', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findWithWaveByIdOrThrow('missing-drop', {
        authenticationContext: AuthenticationContext.notAuthenticated()
      })
    ).rejects.toThrow(NotFoundException);

    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).not.toHaveBeenCalled();
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'missing-drop',
      [],
      undefined
    );
    expect(deps.dropsDb.findWaveByIdOrNull).not.toHaveBeenCalled();
    expect(deps.apiDropMapper.mapDrops).not.toHaveBeenCalled();
    expect(deps.apiWaveOverviewMapper.mapWaves).not.toHaveBeenCalled();
  });

  it('throws when owning wave is missing', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findWaveByIdOrNull.mockResolvedValue(null);

    await expect(
      service.findWithWaveByIdOrThrow('drop-1', {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      })
    ).rejects.toThrow(NotFoundException);

    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalled();
    expect(deps.apiWaveOverviewMapper.mapWaves).not.toHaveBeenCalled();
  });

  it('finds visible drop metadata and resolves identity metadata to V2 profile', async () => {
    const { service, deps } = createService();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    const resolvedProfile = {
      id: 'profile-1',
      primary_address: '0x1',
      handle: 'alice',
      pfp: 'pfp.png',
      level: 3,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 1,
        artist_of_memes: 2
      },
      bio: 'Bio',
      top_rep_categories: [{ category: 'Cool', rep: 10 }]
    };
    deps.dropsDb.findMetadataByDropId.mockResolvedValue([
      makeMetadata({ id: '1', data_key: 'season', data_value: '1' }),
      makeMetadata({ id: '2', data_key: 'identity', data_value: 'profile-1' })
    ]);
    deps.identityFetcher.getDropResolvedIdentityProfilesV2ByIds.mockResolvedValue(
      {
        'profile-1': resolvedProfile
      }
    );

    const result = await service.findMetadataByDropIdOrThrow('drop-1', {
      authenticationContext,
      connection
    });

    expect(result).toEqual([
      {
        data_key: 'season',
        data_value: '1'
      },
      {
        data_key: 'identity',
        data_value: 'profile-1',
        resolved_profile: resolvedProfile
      }
    ]);
    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).toHaveBeenCalledWith('viewer-1', undefined);
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'drop-1',
      ['group-1'],
      connection
    );
    expect(deps.dropsDb.findMetadataByDropId).toHaveBeenCalledWith('drop-1', {
      authenticationContext,
      connection
    });
    expect(
      deps.identityFetcher.getDropResolvedIdentityProfilesV2ByIds
    ).toHaveBeenCalledWith(
      {
        ids: ['profile-1']
      },
      {
        authenticationContext,
        connection
      }
    );
  });

  it('throws for hidden metadata drops without fetching metadata', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findMetadataByDropIdOrThrow('missing-drop', {
        authenticationContext: AuthenticationContext.notAuthenticated()
      })
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findMetadataByDropId).not.toHaveBeenCalled();
    expect(
      deps.identityFetcher.getDropResolvedIdentityProfilesV2ByIds
    ).not.toHaveBeenCalled();
  });

  it('returns empty metadata without resolving identities', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findMetadataByDropId.mockResolvedValue([]);

    const result = await service.findMetadataByDropIdOrThrow('drop-1', {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result).toEqual([]);
    expect(deps.dropsDb.findMetadataByDropId).toHaveBeenCalled();
    expect(
      deps.identityFetcher.getDropResolvedIdentityProfilesV2ByIds
    ).not.toHaveBeenCalled();
  });

  it.each([
    [null, 'ready'],
    [DropMediaUploadStatus.SANITIZING, 'processing'],
    [DropMediaUploadStatus.FAILED, 'failed']
  ])(
    'finds visible drop part and preserves media state %s',
    async (status, expectedStatus) => {
      const { service, deps } = createService();
      const authenticationContext =
        AuthenticationContext.fromProfileId('viewer-1');
      const connection = {} as any;
      deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(
        makeDrop({ parts_count: 2 })
      );
      deps.dropsDb.findDropPartByDropIdAndPartNo.mockResolvedValue(
        makePart({
          drop_part_id: 2,
          content: 'Second part',
          quoted_drop_id: 'quoted-drop',
          quoted_drop_part_id: 1
        })
      );
      deps.dropsDb.findDropPartMedia.mockResolvedValue([
        makeMedia({
          id: 'media-2',
          drop_part_id: 2,
          media_status: status,
          media_width: 927,
          media_height: 447
        })
      ]);
      deps.attachmentsDb.getDropPartAttachments.mockResolvedValue([
        makeDropAttachment({ drop_part_id: 2 })
      ]);
      deps.attachmentsDb.findAttachmentsByIds.mockResolvedValue({
        'attachment-1': makeAttachment()
      });

      const result = await service.findPartByDropIdOrThrow('drop-1', 2, {
        authenticationContext,
        connection
      });

      expect(result).toEqual({
        part_no: 2,
        viewer_context: {
          author_blocked: false,
          drop_hidden: false
        },
        moderation: {
          status: 'VISIBLE',
          can_view: true
        },
        content: 'Second part',
        media: [
          {
            url: 'https://example.com/image.png',
            mime_type: 'image/png',
            media_upload_id: null,
            media_status: expectedStatus,
            media_error: null,
            width: 927,
            height: 447
          }
        ],
        attachments: [
          {
            attachment_id: 'attachment-1',
            file_name: 'file.pdf',
            mime_type: 'application/pdf',
            kind: 'pdf',
            status: 'ready',
            url: 'https://example.com/file.pdf'
          }
        ],
        quoted_drop: {
          drop_id: 'quoted-drop',
          drop_part_id: 1
        }
      });
      expect(
        deps.dropsDb.findDropByIdWithEligibilityCheck
      ).toHaveBeenCalledWith('drop-1', ['group-1'], connection);
      expect(deps.dropsDb.findDropPartByDropIdAndPartNo).toHaveBeenCalledWith(
        'drop-1',
        2,
        {
          authenticationContext,
          connection
        }
      );
      expect(deps.dropsDb.findDropPartMedia).toHaveBeenCalledWith('drop-1', 2, {
        authenticationContext,
        connection
      });
      expect(deps.attachmentsDb.getDropPartAttachments).toHaveBeenCalledWith(
        'drop-1',
        2,
        {
          authenticationContext,
          connection
        }
      );
      expect(deps.attachmentsDb.findAttachmentsByIds).toHaveBeenCalledWith(
        ['attachment-1'],
        connection
      );
    }
  );

  it('returns a structural part tombstone without loading content or files', async () => {
    const { service, deps } = createService();
    deps.moderationDb.getPresentations.mockResolvedValue({
      'drop-1': {
        viewer: { author_blocked: false, drop_hidden: false },
        moderation: { status: 'AI_QUARANTINED', can_view: false }
      }
    });

    await expect(
      service.findPartByDropIdOrThrow('drop-1', 1, {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      })
    ).resolves.toEqual({
      part_no: 1,
      viewer_context: { author_blocked: false, drop_hidden: false },
      moderation: { status: 'AI_QUARANTINED', can_view: false }
    });

    expect(deps.dropsDb.findDropPartByDropIdAndPartNo).not.toHaveBeenCalled();
    expect(deps.dropsDb.findDropPartMedia).not.toHaveBeenCalled();
    expect(deps.attachmentsDb.getDropPartAttachments).not.toHaveBeenCalled();
  });

  it('throws for hidden drop part without fetching the part', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findPartByDropIdOrThrow('missing-drop', 1, {
        authenticationContext: AuthenticationContext.notAuthenticated()
      })
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findDropPartByDropIdAndPartNo).not.toHaveBeenCalled();
    expect(deps.dropsDb.findDropPartMedia).not.toHaveBeenCalled();
    expect(deps.attachmentsDb.getDropPartAttachments).not.toHaveBeenCalled();
  });

  it('throws when requested part is outside the drop part count', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(
      makeDrop({ parts_count: 1 })
    );

    await expect(
      service.findPartByDropIdOrThrow('drop-1', 2, {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      })
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findDropPartByDropIdAndPartNo).not.toHaveBeenCalled();
    expect(deps.dropsDb.findDropPartMedia).not.toHaveBeenCalled();
    expect(deps.attachmentsDb.getDropPartAttachments).not.toHaveBeenCalled();
  });

  it('finds visible drop boosts and maps boosters to identity overviews', async () => {
    const { service, deps } = createService();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    const boosterOne = {
      id: 'booster-1',
      primary_address: '0x1',
      handle: 'alice',
      level: 4,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 1
      }
    };
    const boosterTwo = {
      id: 'booster-2',
      primary_address: '0x2',
      level: 2,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 1,
        artist_of_memes: 0
      }
    };
    deps.dropsDb.findDropBoostsByDropId.mockResolvedValue([
      makeBoost({
        booster_id: 'booster-1',
        boosted_at: 300
      }),
      makeBoost({
        booster_id: 'booster-2',
        boosted_at: 200
      })
    ]);
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'booster-1': boosterOne,
      'booster-2': boosterTwo
    });

    const result = await service.findBoostsByDropIdOrThrow('drop-1', {
      authenticationContext,
      connection
    });

    expect(result).toEqual([
      {
        booster: boosterOne,
        boosted_at: 300
      },
      {
        booster: boosterTwo,
        boosted_at: 200
      }
    ]);
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'drop-1',
      ['group-1'],
      connection
    );
    expect(deps.dropsDb.findDropBoostsByDropId).toHaveBeenCalledWith('drop-1', {
      authenticationContext,
      connection
    });
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).toHaveBeenCalledWith(['booster-1', 'booster-2'], {
      authenticationContext,
      connection
    });
  });

  it('throws for hidden boost drops without fetching boosts', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findBoostsByDropIdOrThrow('missing-drop', {
        authenticationContext: AuthenticationContext.notAuthenticated()
      })
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findDropBoostsByDropId).not.toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('returns empty boosts without resolving booster identities', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropBoostsByDropId.mockResolvedValue([]);

    const result = await service.findBoostsByDropIdOrThrow('drop-1', {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result).toEqual([]);
    expect(deps.dropsDb.findDropBoostsByDropId).toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('finds boosted drops and maps them with V2 models', async () => {
    const { service, deps } = createService();
    const dropEntities = [
      makeDrop({ id: 'drop-1' }),
      makeDrop({ id: 'drop-2' })
    ];
    deps.dropsDb.findBoostedDrops.mockResolvedValue(dropEntities);
    deps.dropsDb.countBoostedDrops.mockResolvedValue(3);
    deps.identityFetcher.getProfileIdByIdentityKeyOrThrow
      .mockResolvedValueOnce('booster-profile-1')
      .mockResolvedValueOnce('author-profile-1');
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };

    const result = await service.findBoostedDrops(
      {
        author: 'alice',
        booster: 'bob',
        wave_id: 'wave-1',
        min_boosts: 2,
        count_only_boosts_after: 100,
        page_size: 2,
        page: 1,
        sort_direction: ApiPageSortDirection.Desc,
        sort: 'last_boosted_at'
      },
      ctx
    );

    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).toHaveBeenCalledWith('viewer-1', undefined);
    expect(
      deps.identityFetcher.getProfileIdByIdentityKeyOrThrow
    ).toHaveBeenNthCalledWith(1, { identityKey: 'bob' }, ctx);
    expect(
      deps.identityFetcher.getProfileIdByIdentityKeyOrThrow
    ).toHaveBeenNthCalledWith(2, { identityKey: 'alice' }, ctx);
    expect(deps.dropsDb.findBoostedDrops).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        eligibile_groups: ['group-1'],
        limit: 2,
        offset: 0,
        booster_id: 'booster-profile-1',
        author_id: 'author-profile-1',
        order_by: 'last_boosted_at',
        order: ApiPageSortDirection.Desc,
        min_boosts: 2,
        count_only_boosts_after: 100
      },
      ctx
    );
    expect(deps.dropsDb.countBoostedDrops).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        eligibile_groups: ['group-1'],
        booster_id: 'booster-profile-1',
        author_id: 'author-profile-1',
        min_boosts: 2,
        count_only_boosts_after: 100
      },
      ctx
    );
    expect(deps.apiDropMapper.mapDrops).toHaveBeenCalledWith(
      dropEntities,
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(
      deps.wavesApiDb.findWavesByIdsEligibleForRead
    ).not.toHaveBeenCalled();
    expect(deps.apiWaveOverviewMapper.mapWaves).not.toHaveBeenCalled();
    expect(result).toEqual({
      data: [{ id: 'drop-1' }, { id: 'drop-2' }],
      count: 3,
      page: 1,
      next: true
    });
  });

  it('fills wave overviews for global boosted drops', async () => {
    const { service, deps } = createService();
    const dropEntities = [
      makeDrop({ id: 'drop-1', wave_id: 'wave-1' }),
      makeDrop({ id: 'drop-2', wave_id: 'wave-2' })
    ];
    const waveEntities = [makeWave(), makeWave({ id: 'wave-2' })];
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };
    deps.dropsDb.findBoostedDrops.mockResolvedValue(dropEntities);
    deps.dropsDb.countBoostedDrops.mockResolvedValue(2);
    deps.wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue(
      waveEntities
    );
    deps.apiWaveOverviewMapper.mapWaves.mockResolvedValue({
      'wave-1': { id: 'wave-1' },
      'wave-2': { id: 'wave-2' }
    });

    const result = await service.findBoostedDrops(
      {
        author: null,
        booster: null,
        wave_id: null,
        min_boosts: null,
        count_only_boosts_after: 1,
        page_size: 2,
        page: 1,
        sort_direction: ApiPageSortDirection.Desc,
        sort: 'last_boosted_at'
      },
      ctx
    );

    expect(deps.wavesApiDb.findWavesByIdsEligibleForRead).toHaveBeenCalledWith(
      ['wave-1', 'wave-2'],
      ['group-1'],
      undefined
    );
    expect(deps.apiWaveOverviewMapper.mapWaves).toHaveBeenCalledWith(
      waveEntities,
      ctx,
      { groupIdsUserIsEligibleFor: ['group-1'] }
    );
    expect(result).toEqual({
      data: [
        { id: 'drop-1', wave: { id: 'wave-1' } },
        { id: 'drop-2', wave: { id: 'wave-2' } }
      ],
      count: 2,
      page: 1,
      next: false
    });
  });

  it('finds visible drop reactions and maps reactors to identity overviews', async () => {
    const { service, deps } = createService();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    const reactorOne = {
      id: 'reactor-1',
      primary_address: '0x1',
      handle: 'alice',
      level: 4,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 1
      }
    };
    const reactorTwo = {
      id: 'reactor-2',
      primary_address: '0x2',
      level: 2,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 1,
        artist_of_memes: 0
      }
    };
    deps.reactionsDb.getReactionProfilesByDropId.mockResolvedValue([
      {
        reaction: ':+1:',
        profile_id: 'reactor-1'
      },
      {
        reaction: ':fire:',
        profile_id: 'reactor-2'
      },
      {
        reaction: ':+1:',
        profile_id: 'reactor-2'
      }
    ]);
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'reactor-1': reactorOne,
      'reactor-2': reactorTwo
    });

    const result = await service.findReactionsByDropIdOrThrow('drop-1', {
      authenticationContext,
      connection
    });

    expect(result).toEqual([
      {
        reaction: ':+1:',
        reactors: [reactorOne, reactorTwo]
      },
      {
        reaction: ':fire:',
        reactors: [reactorTwo]
      }
    ]);
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'drop-1',
      ['group-1'],
      connection
    );
    expect(deps.reactionsDb.getReactionProfilesByDropId).toHaveBeenCalledWith(
      'drop-1',
      'viewer-1',
      {
        authenticationContext,
        connection
      }
    );
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).toHaveBeenCalledWith(['reactor-1', 'reactor-2'], {
      authenticationContext,
      connection
    });
  });

  it('throws for hidden reaction drops without fetching reactions', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findReactionsByDropIdOrThrow('missing-drop', {
        authenticationContext: AuthenticationContext.notAuthenticated()
      })
    ).rejects.toThrow(NotFoundException);

    expect(deps.reactionsDb.getReactionProfilesByDropId).not.toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('returns empty reactions without resolving reactor identities', async () => {
    const { service, deps } = createService();
    deps.reactionsDb.getReactionProfilesByDropId.mockResolvedValue([]);

    const result = await service.findReactionsByDropIdOrThrow('drop-1', {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result).toEqual([]);
    expect(deps.reactionsDb.getReactionProfilesByDropId).toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('finds visible drop vote edit logs and maps voters to identity overviews', async () => {
    const { service, deps } = createService();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    const voterOne = {
      id: 'voter-1',
      primary_address: '0x1',
      handle: 'alice',
      level: 4,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 1
      }
    };
    const voterTwo = {
      id: 'voter-2',
      primary_address: '0x2',
      level: 2,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 1,
        artist_of_memes: 0
      }
    };
    deps.dropsDb.findDropVoteEditLogEntities.mockResolvedValue([
      makeVoteEditLog({
        id: 'log-1',
        profile_id: 'voter-1',
        contents: JSON.stringify({
          oldVote: 5,
          newVote: 10
        }),
        created_at: new Date('2026-01-01T00:00:00.000Z')
      }),
      makeVoteEditLog({
        id: 'log-2',
        profile_id: 'voter-2',
        contents: JSON.stringify({
          newVote: -3
        }),
        created_at: new Date('2026-01-02T00:00:00.000Z')
      })
    ]);
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'voter-1': voterOne,
      'voter-2': voterTwo
    });

    const result = await service.findVoteEditLogsByDropIdOrThrow(
      'drop-1',
      {
        offset: 10,
        limit: 20,
        sort_direction: PageSortDirection.ASC
      },
      {
        authenticationContext,
        connection
      }
    );

    expect(result).toEqual([
      {
        id: 'log-1',
        old_vote: 5,
        new_vote: 10,
        created_at: new Date('2026-01-01T00:00:00.000Z').getTime(),
        voter: voterOne
      },
      {
        id: 'log-2',
        old_vote: 0,
        new_vote: -3,
        created_at: new Date('2026-01-02T00:00:00.000Z').getTime(),
        voter: voterTwo
      }
    ]);
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'drop-1',
      ['group-1'],
      connection
    );
    expect(deps.dropsDb.findDropVoteEditLogEntities).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        drop_id: 'drop-1',
        offset: 10,
        limit: 20,
        sort_direction: PageSortDirection.ASC
      },
      {
        authenticationContext,
        connection
      }
    );
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).toHaveBeenCalledWith(['voter-1', 'voter-2'], {
      authenticationContext,
      connection
    });
  });

  it('throws for hidden vote edit log drops without fetching logs', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findVoteEditLogsByDropIdOrThrow(
        'missing-drop',
        {
          offset: 0,
          limit: 20,
          sort_direction: PageSortDirection.DESC
        },
        {
          authenticationContext: AuthenticationContext.notAuthenticated()
        }
      )
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findDropVoteEditLogEntities).not.toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('returns empty vote edit logs without resolving voter identities', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropVoteEditLogEntities.mockResolvedValue([]);

    const result = await service.findVoteEditLogsByDropIdOrThrow(
      'drop-1',
      {
        offset: 0,
        limit: 20,
        sort_direction: PageSortDirection.DESC
      },
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result).toEqual([]);
    expect(deps.dropsDb.findDropVoteEditLogEntities).toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('finds visible drop voters sorted by absolute vote', async () => {
    const { service, deps } = createService();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    const voterOne = {
      id: 'voter-1',
      primary_address: '0x1',
      handle: 'alice',
      level: 4,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 1
      }
    };
    const voterTwo = {
      id: 'voter-2',
      primary_address: '0x2',
      level: 2,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 1,
        artist_of_memes: 0
      }
    };
    deps.dropsDb.findDropVotersByAbsoluteVote.mockResolvedValue([
      {
        voter_id: 'voter-1',
        vote: 7
      },
      {
        voter_id: 'voter-2',
        vote: -4
      }
    ]);
    deps.dropsDb.countDropVotersByAbsoluteVote.mockResolvedValue(42);
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'voter-1': voterOne,
      'voter-2': voterTwo
    });

    const result = await service.findVotersByDropIdOrThrow(
      'drop-1',
      {
        page_size: 20,
        page: 2,
        sort_direction: PageSortDirection.ASC
      },
      {
        authenticationContext,
        connection
      }
    );

    expect(result).toEqual({
      page: 2,
      count: 42,
      next: true,
      data: [
        {
          voter: voterOne,
          vote: 7
        },
        {
          voter: voterTwo,
          vote: -4
        }
      ]
    });
    expect(deps.dropsDb.findDropByIdWithEligibilityCheck).toHaveBeenCalledWith(
      'drop-1',
      ['group-1'],
      connection
    );
    expect(deps.dropsDb.findDropVotersByAbsoluteVote).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        drop_id: 'drop-1',
        page: 2,
        page_size: 20,
        sort_direction: PageSortDirection.ASC
      },
      {
        authenticationContext,
        connection
      }
    );
    expect(deps.dropsDb.countDropVotersByAbsoluteVote).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        drop_id: 'drop-1'
      },
      {
        authenticationContext,
        connection
      }
    );
    expect(deps.dropsDb.getWinnerDropVoters).not.toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).toHaveBeenCalledWith(['voter-1', 'voter-2'], {
      authenticationContext,
      connection
    });
  });

  it('finds visible winner drop voters using winner votes', async () => {
    const { service, deps } = createService();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const voter = {
      id: 'voter-1',
      primary_address: '0x1',
      level: 3,
      classification: 'PSEUDONYM',
      badges: {
        artist_of_main_stage_submissions: 0,
        artist_of_memes: 0
      }
    };
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(
      makeDrop({ drop_type: DropType.WINNER })
    );
    deps.dropsDb.getWinnerDropVoters.mockResolvedValue([
      {
        voter_id: 'voter-1',
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        votes: -9
      }
    ]);
    deps.dropsDb.countWinnerDropVoters.mockResolvedValue(1);
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'voter-1': voter
    });

    const result = await service.findVotersByDropIdOrThrow(
      'drop-1',
      {
        page_size: 20,
        page: 1,
        sort_direction: PageSortDirection.DESC
      },
      {
        authenticationContext
      }
    );

    expect(result).toEqual({
      page: 1,
      count: 1,
      next: false,
      data: [
        {
          voter,
          vote: -9
        }
      ]
    });
    expect(deps.dropsDb.getWinnerDropVoters).toHaveBeenCalledWith(
      {
        drop_id: 'drop-1',
        page: 1,
        page_size: 20,
        direction: PageSortDirection.DESC
      },
      {
        authenticationContext
      }
    );
    expect(deps.dropsDb.countWinnerDropVoters).toHaveBeenCalledWith('drop-1', {
      authenticationContext
    });
    expect(deps.dropsDb.findDropVotersByAbsoluteVote).not.toHaveBeenCalled();
    expect(deps.dropsDb.countDropVotersByAbsoluteVote).not.toHaveBeenCalled();
  });

  it('throws for hidden voter drops without fetching voters', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(null);

    await expect(
      service.findVotersByDropIdOrThrow(
        'missing-drop',
        {
          page_size: 20,
          page: 1,
          sort_direction: PageSortDirection.DESC
        },
        {
          authenticationContext: AuthenticationContext.notAuthenticated()
        }
      )
    ).rejects.toThrow(NotFoundException);

    expect(deps.dropsDb.findDropVotersByAbsoluteVote).not.toHaveBeenCalled();
    expect(deps.dropsDb.countDropVotersByAbsoluteVote).not.toHaveBeenCalled();
    expect(deps.dropsDb.getWinnerDropVoters).not.toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('returns an empty voter page without resolving identities', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropVotersByAbsoluteVote.mockResolvedValue([]);
    deps.dropsDb.countDropVotersByAbsoluteVote.mockResolvedValue(0);

    const result = await service.findVotersByDropIdOrThrow(
      'drop-1',
      {
        page_size: 20,
        page: 1,
        sort_direction: PageSortDirection.DESC
      },
      {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      }
    );

    expect(result).toEqual({
      page: 1,
      count: 0,
      next: false,
      data: []
    });
    expect(deps.dropsDb.findDropVotersByAbsoluteVote).toHaveBeenCalled();
    expect(deps.dropsDb.countDropVotersByAbsoluteVote).toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });

  it('exports all visible drop voters sorted by signed vote descending', async () => {
    const { service, deps } = createService();
    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const connection = {} as any;
    deps.dropsDb.findAllDropVotersByVoteDesc.mockResolvedValue([
      {
        voter_id: 'voter-1',
        vote: 12
      },
      {
        voter_id: 'voter-2',
        vote: -3
      }
    ]);
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'voter-1': {
        id: 'voter-1',
        handle: 'alice',
        primary_address: '0x1',
        level: 5,
        classification: 'PSEUDONYM',
        badges: {
          artist_of_main_stage_submissions: 0,
          artist_of_memes: 0
        }
      },
      'voter-2': {
        id: 'voter-2',
        handle: 'bob',
        primary_address: '0x2',
        level: 2,
        classification: 'PSEUDONYM',
        badges: {
          artist_of_main_stage_submissions: 0,
          artist_of_memes: 0
        }
      }
    });

    const result = await service.findVotersCsvByDropIdOrThrow('drop-1', {
      authenticationContext,
      connection
    });

    expect(result).toEqual([
      {
        handle: 'alice',
        level: 5,
        primary_address: '0x1',
        vote: 12
      },
      {
        handle: 'bob',
        level: 2,
        primary_address: '0x2',
        vote: -3
      }
    ]);
    expect(deps.dropsDb.findAllDropVotersByVoteDesc).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        drop_id: 'drop-1'
      },
      {
        authenticationContext,
        connection
      }
    );
    expect(
      deps.dropsDb.getAllWinnerDropVotersByVoteDesc
    ).not.toHaveBeenCalled();
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).toHaveBeenCalledWith(['voter-1', 'voter-2'], {
      authenticationContext,
      connection
    });
  });

  it('exports all visible winner drop voters from winner votes', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(
      makeDrop({ drop_type: DropType.WINNER })
    );
    deps.dropsDb.getAllWinnerDropVotersByVoteDesc.mockResolvedValue([
      {
        voter_id: 'voter-1',
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        votes: 8
      }
    ]);
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'voter-1': {
        id: 'voter-1',
        handle: 'alice',
        primary_address: '0x1',
        level: 5,
        classification: 'PSEUDONYM',
        badges: {
          artist_of_main_stage_submissions: 0,
          artist_of_memes: 0
        }
      }
    });

    const authenticationContext =
      AuthenticationContext.fromProfileId('viewer-1');
    const result = await service.findVotersCsvByDropIdOrThrow('drop-1', {
      authenticationContext
    });

    expect(result).toEqual([
      {
        handle: 'alice',
        level: 5,
        primary_address: '0x1',
        vote: 8
      }
    ]);
    expect(deps.dropsDb.getAllWinnerDropVotersByVoteDesc).toHaveBeenCalledWith(
      'drop-1',
      {
        authenticationContext
      }
    );
    expect(deps.dropsDb.findAllDropVotersByVoteDesc).not.toHaveBeenCalled();
  });

  it('exports empty voters without resolving identities', async () => {
    const { service, deps } = createService();
    deps.dropsDb.findAllDropVotersByVoteDesc.mockResolvedValue([]);

    const result = await service.findVotersCsvByDropIdOrThrow('drop-1', {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result).toEqual([]);
    expect(
      deps.identityFetcher.getApiIdentityOverviewsByIds
    ).not.toHaveBeenCalled();
  });
});

describe('ApiDropV2Service wave stays_on_site', () => {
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
    deps.wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue([
      makeWave({ id: 'moved-wave' }),
      makeWave({ id: 'staying-wave' })
    ]);
    return { service, deps, staysForDisplay: overviews.staysForDisplay };
  }

  const drops = [
    makeDrop({ id: 'moved-drop', wave_id: 'moved-wave' }),
    makeDrop({ id: 'staying-drop', wave_id: 'staying-wave' })
  ];

  it('marks each drop wave in GET /v2/drops, from one lookup', async () => {
    const { service, deps, staysForDisplay } = setup();
    deps.dropsDb.findVisibleDrops.mockResolvedValue(drops);

    const result = await service.findDrops(
      {
        parent_drop_id: null,
        serial_nos: null,
        ids: ['moved-drop', 'staying-drop'],
        page_size: 50,
        page: 1
      },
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

  it.each([
    ['moved-wave', false],
    ['staying-wave', true]
  ])(
    'marks the wave of GET /v2/drops/{id} in %s',
    async (waveId, staysOnSite) => {
      const { service, deps } = setup();
      deps.dropsDb.findDropByIdWithEligibilityCheck.mockResolvedValue(
        makeDrop({ id: 'drop-1', wave_id: waveId })
      );
      deps.dropsDb.findWaveByIdOrNull.mockResolvedValue(
        makeWave({ id: waveId })
      );

      const result = await service.findWithWaveByIdOrThrow('drop-1', ctx());

      expect(result.wave.id).toBe(waveId);
      expect(result.wave.stays_on_site).toBe(staysOnSite);
    }
  );

  it('marks each drop wave in global boosted drops', async () => {
    const { service, deps, staysForDisplay } = setup();
    deps.dropsDb.findBoostedDrops.mockResolvedValue(drops);
    deps.dropsDb.countBoostedDrops.mockResolvedValue(2);

    const result = await service.findBoostedDrops(
      {
        author: null,
        booster: null,
        wave_id: null,
        min_boosts: null,
        count_only_boosts_after: 1,
        page_size: 2,
        page: 1,
        sort_direction: ApiPageSortDirection.Desc,
        sort: 'last_boosted_at'
      },
      ctx()
    );

    expect(
      result.data.map((drop) => [drop.id, drop.wave?.stays_on_site])
    ).toEqual([
      ['moved-drop', false],
      ['staying-drop', true]
    ]);
    expect(staysForDisplay).toHaveBeenCalledTimes(1);
  });
});
