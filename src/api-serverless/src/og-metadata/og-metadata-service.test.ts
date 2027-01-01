import {
  apiDropV2Service,
  ApiDropWithWave
} from '@/api/drops/api-drop-v2.service';
import { ApiAttachmentKind } from '@/api/generated/models/ApiAttachmentKind';
import { ApiAttachmentStatus } from '@/api/generated/models/ApiAttachmentStatus';
import { ApiAttachmentUploadMimeType } from '@/api/generated/models/ApiAttachmentUploadMimeType';
import { ApiDropResolvedIdentityProfileV2 } from '@/api/generated/models/ApiDropResolvedIdentityProfileV2';
import { ApiDropMainType } from '@/api/generated/models/ApiDropMainType';
import { ApiSubmissionDropStatus } from '@/api/generated/models/ApiSubmissionDropStatus';
import { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { ApiOgMetadataEntityType } from '@/api/generated/models/ApiOgMetadataEntityType';
import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import { IdentityFetcher } from '@/api/identities/identity.fetcher';
import { IdentitySubscriptionsDb } from '@/api/identity-subscriptions/identity-subscriptions.db';
import { OgMetadataService } from '@/api/og-metadata/og-metadata.service';
import { ApiWaveOverviewMapper } from '@/api/waves/api-wave-overview.mapper';
import { WavesApiDb } from '@/api/waves/waves.api.db';
import { BadRequestException, NotFoundException } from '@/exceptions';
import { Profile } from '@/entities/IProfile';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { ProfilesDb } from '@/profiles/profiles.db';

const IPFS_CID = 'QmYwAPJzv5CZsnAzt8auVTL6rQJ8K8Y1YwecqHHU1Q6iCk';
const UUID_DROP_ID = '123e4567-e89b-12d3-a456-426614174000';

type IdentityFetcherMock = Pick<
  jest.Mocked<IdentityFetcher>,
  | 'getIdentityAndConsolidationsByIdentityKey'
  | 'getDropResolvedIdentityProfilesV2ByIds'
  | 'getOverviewsByIds'
>;
type WavesApiDbMock = Pick<
  jest.Mocked<WavesApiDb>,
  'findWavesByIdsEligibleForRead'
>;
type ApiWaveOverviewMapperMock = Pick<
  jest.Mocked<ApiWaveOverviewMapper>,
  'mapWaves'
>;
type DropV2ServiceMock = Pick<
  jest.Mocked<typeof apiDropV2Service>,
  'findWithWaveByIdOrThrow' | 'findDrops'
>;
type ProfilesDbMock = Pick<jest.Mocked<ProfilesDb>, 'getProfileById'>;
type IdentitySubscriptionsDbMock = Pick<
  jest.Mocked<IdentitySubscriptionsDb>,
  'countDistinctSubscriberIdsForTarget'
>;

function makeService() {
  const identityFetcher: IdentityFetcherMock = {
    getIdentityAndConsolidationsByIdentityKey: jest.fn(),
    getDropResolvedIdentityProfilesV2ByIds: jest.fn(),
    getOverviewsByIds: jest.fn()
  };
  const wavesApiDb: WavesApiDbMock = {
    findWavesByIdsEligibleForRead: jest.fn()
  };
  const apiWaveOverviewMapper: ApiWaveOverviewMapperMock = {
    mapWaves: jest.fn()
  };
  const dropV2Service: DropV2ServiceMock = {
    findWithWaveByIdOrThrow: jest.fn(),
    findDrops: jest.fn()
  };
  const profilesDb: ProfilesDbMock = {
    getProfileById: jest.fn()
  };
  const identitySubscriptionsDb: IdentitySubscriptionsDbMock = {
    countDistinctSubscriberIdsForTarget: jest.fn()
  };

  return {
    service: new OgMetadataService(
      identityFetcher,
      wavesApiDb,
      apiWaveOverviewMapper,
      dropV2Service,
      profilesDb,
      identitySubscriptionsDb
    ),
    identityFetcher,
    wavesApiDb,
    apiWaveOverviewMapper,
    dropV2Service,
    profilesDb,
    identitySubscriptionsDb
  };
}

function makeDropWithWave(id: string, serialNo: number): ApiDropWithWave {
  return {
    drop: {
      id,
      chain_id: null,
      serial_no: serialNo,
      created_at: 1,
      is_signed: false,
      hide_link_preview: false,
      content:
        'Drop content\n\nSecond paragraph\n\n\nThird paragraph\n\n![Inline image](https://example.com/inline.webp)',
      media: [{ url: `ipfs://${IPFS_CID}/drop.mp4`, mime_type: 'video/mp4' }],
      attachments: [
        {
          attachment_id: 'attachment-1',
          file_name: 'submission.pdf',
          mime_type: ApiAttachmentUploadMimeType.ApplicationPdf,
          kind: ApiAttachmentKind.Pdf,
          status: ApiAttachmentStatus.Ready,
          url: `ipfs://${IPFS_CID}/submission.pdf`
        },
        {
          attachment_id: 'attachment-2',
          file_name: 'processing.pdf',
          mime_type: ApiAttachmentUploadMimeType.ApplicationPdf,
          kind: ApiAttachmentKind.Pdf,
          status: ApiAttachmentStatus.Processing,
          url: `ipfs://${IPFS_CID}/processing.pdf`
        },
        {
          attachment_id: 'attachment-3',
          file_name: 'missing-url.pdf',
          mime_type: ApiAttachmentUploadMimeType.ApplicationPdf,
          kind: ApiAttachmentKind.Pdf,
          status: ApiAttachmentStatus.Ready
        }
      ],
      parts_count: 1,
      priority_metadata: [
        { data_key: 'title', data_value: 'Drop title' },
        { data_key: 'description', data_value: 'Drop description' },
        {
          data_key: 'additional_media',
          data_value: `{"preview_image":"ipfs://${IPFS_CID}/preview.png"}`
        }
      ],
      author: {
        id: 'author-1',
        chain_id: null,
        handle: 'artist',
        primary_address: '0xartist',
        pfp: `ipfs://${IPFS_CID}/artist.jpg`,
        level: 9,
        classification: ApiProfileClassification.Pseudonym,
        badges: {
          artist_of_main_stage_submissions: 0,
          artist_of_memes: 0
        }
      },
      drop_type: ApiDropMainType.Submission,
      boosts: 0,
      submission_context: {
        status: ApiSubmissionDropStatus.Active,
        has_metadata: true,
        is_additional_action_promised: true,
        voting: {
          is_open: true,
          total_votes_given: 11,
          current_calculated_vote: 9,
          predicted_final_vote: 10,
          voters_count: 3,
          place: 2
        }
      }
    },
    wave: {
      id: 'wave-1',
      chain_id: null,
      name: 'Wave',
      creator: makeApiProfileMin({
        id: 'creator-1',
        handle: 'creator',
        level: 7
      }),
      last_drop_time: 1,
      created_at: 1,
      subscribers_count: 12,
      has_competition: false,
      is_dm_wave: false,
      links_disabled: false,
      pfp: `ipfs://${IPFS_CID}/wave.jpg`,
      description_drop: {
        contents: 'Wave description',
        media: []
      },
      total_drops_count: 34,
      is_private: false,
      stays_on_site: false
    }
  };
}

function makeApiIdentity(overrides: Partial<ApiIdentity>): ApiIdentity {
  return {
    id: 'profile-1',
    chain_id: null,
    handle: null,
    normalised_handle: null,
    pfp: null,
    cic: 0,
    rep: 0,
    level: 0,
    tdh: 0,
    tdh_rate: 0,
    xtdh: 0,
    xtdh_rate: 0,
    consolidation_key: 'consolidation-key',
    display: 'display',
    primary_wallet: '0xabc',
    banner1: null,
    banner2: null,
    classification: ApiProfileClassification.Pseudonym,
    sub_classification: null,
    active_main_stage_submission_ids: [],
    winner_main_stage_drop_ids: [],
    artist_of_prevote_cards: [],
    profile_wave_id: null,
    is_wave_creator: false,
    ...overrides
  };
}

function makeApiProfileMin(overrides: Partial<ApiProfileMin>): ApiProfileMin {
  return {
    id: 'author-1',
    chain_id: null,
    handle: null,
    pfp: null,
    banner1_color: null,
    banner2_color: null,
    cic: 0,
    rep: 0,
    tdh: 0,
    tdh_rate: 0,
    xtdh: 0,
    xtdh_rate: 0,
    level: 0,
    classification: ApiProfileClassification.Pseudonym,
    sub_classification: null,
    primary_address: 'UNKNOWN',
    subscribed_actions: [],
    archived: false,
    active_main_stage_submission_ids: [],
    winner_main_stage_drop_ids: [],
    artist_of_prevote_cards: [],
    profile_wave_id: null,
    is_wave_creator: false,
    ...overrides
  };
}

function makeProfileRecord(createdAt: Date): Profile {
  return {
    external_id: 'profile-1',
    normalised_handle: 'alice',
    handle: 'alice',
    primary_wallet: '0xabc',
    created_at: createdAt,
    created_by_wallet: '0xabc'
  } as Profile;
}

function makeResolvedProfile(
  bio: string | null
): ApiDropResolvedIdentityProfileV2 {
  return {
    id: 'profile-1',
    primary_address: '0xabc',
    level: 0,
    classification: ApiProfileClassification.Pseudonym,
    badges: {
      artist_of_main_stage_submissions: 0,
      artist_of_memes: 0
    },
    bio
  } as ApiDropResolvedIdentityProfileV2;
}

function mockAuthorProfile(
  identityFetcher: IdentityFetcherMock,
  cic = 8,
  level = 9
): void {
  identityFetcher.getOverviewsByIds.mockResolvedValue({
    'author-1': makeApiProfileMin({
      id: 'author-1',
      handle: 'artist',
      primary_address: '0xartist',
      pfp: `ipfs://${IPFS_CID}/artist.jpg`,
      classification: ApiProfileClassification.Pseudonym,
      sub_classification: null,
      cic,
      level,
      active_main_stage_submission_ids: ['active-drop'],
      winner_main_stage_drop_ids: ['winning-drop']
    })
  });
}

describe('OgMetadataService', () => {
  beforeEach(() => {
    jest
      .spyOn(competitionAnonymityService, 'hiddenDropIds')
      .mockResolvedValue(new Set());
  });
  afterEach(() => jest.restoreAllMocks());

  it('uses an anonymous sharing author without resolving the real profile, even for owner previews', async () => {
    const { service, identityFetcher, dropV2Service, profilesDb } =
      makeService();
    dropV2Service.findWithWaveByIdOrThrow.mockResolvedValue(
      makeDropWithWave(UUID_DROP_ID, 42)
    );
    jest
      .mocked(competitionAnonymityService.hiddenDropIds)
      .mockResolvedValue(new Set([UUID_DROP_ID]));
    const result = await service.getDropMetadata(UUID_DROP_ID, {});
    expect(result.author).toMatchObject({ handle: 'Anonymous', media: [] });
    expect(result.author?.id).not.toBe('author-1');
    expect(identityFetcher.getOverviewsByIds).not.toHaveBeenCalled();
    expect(
      identityFetcher.getDropResolvedIdentityProfilesV2ByIds
    ).not.toHaveBeenCalled();
    expect(profilesDb.getProfileById).not.toHaveBeenCalled();
    expect(competitionAnonymityService.hiddenDropIds).toHaveBeenCalledWith(
      [UUID_DROP_ID],
      {},
      { includeOwner: true }
    );
  });

  it('returns rich profile metadata for resolved identity keys', async () => {
    const { service, identityFetcher, profilesDb, identitySubscriptionsDb } =
      makeService();
    profilesDb.getProfileById.mockResolvedValue(
      makeProfileRecord(new Date('2026-01-02T03:04:05.000Z'))
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockResolvedValue(
      42
    );
    identityFetcher.getIdentityAndConsolidationsByIdentityKey.mockResolvedValue(
      makeApiIdentity({
        id: 'profile-1',
        handle: 'alice',
        primary_wallet: '0xabc',
        pfp: `ipfs://${IPFS_CID}/alice.jpg`,
        banner1: '#0f3BAc',
        banner2: '#000000',
        cic: 10,
        rep: 100,
        level: 7,
        tdh: 1234.5,
        classification: ApiProfileClassification.Bot,
        sub_classification: 'assistant',
        active_main_stage_submission_ids: ['active-drop'],
        winner_main_stage_drop_ids: ['winning-drop']
      })
    );
    identityFetcher.getDropResolvedIdentityProfilesV2ByIds.mockResolvedValue({
      'profile-1': makeResolvedProfile('Alice bio with @[bob] and #[QUORUM]')
    });

    await expect(service.getProfileMetadata('alice', {})).resolves.toEqual({
      entity_type: ApiOgMetadataEntityType.Profile,
      entity_id: 'profile-1',
      profile: {
        id: 'profile-1',
        handle: 'alice',
        primary_address: '0xabc',
        profile_enabled_at: new Date('2026-01-02T03:04:05.000Z').getTime(),
        classification: ApiProfileClassification.Bot,
        sub_classification: 'assistant',
        followers_count: 42,
        has_active_submissions: true,
        has_winning_submissions: true,
        cic: 10,
        rep: 100,
        level: 7,
        tdh: 1234.5,
        description: 'Alice bio with @bob and #QUORUM',
        twitter_handle: null,
        media: [
          {
            url: `https://media.6529.io/ipfs/${IPFS_CID}/alice.jpg`,
            mime_type: null,
            width: null,
            height: null
          }
        ],
        banner: {
          primary: '#0f3BAc',
          secondary: '#000000',
          media: []
        }
      }
    });
    expect(
      identityFetcher.getIdentityAndConsolidationsByIdentityKey
    ).toHaveBeenCalledWith({ identityKey: 'alice' }, {});
    expect(
      identitySubscriptionsDb.countDistinctSubscriberIdsForTarget
    ).toHaveBeenCalledWith({
      target_id: 'profile-1',
      target_type: 'IDENTITY'
    });
  });

  it('returns profile banner image media when banner is stored as a URL', async () => {
    const { service, identityFetcher, profilesDb, identitySubscriptionsDb } =
      makeService();
    profilesDb.getProfileById.mockResolvedValue(
      makeProfileRecord(new Date('2026-01-02T03:04:05.000Z'))
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockResolvedValue(
      42
    );
    identityFetcher.getIdentityAndConsolidationsByIdentityKey.mockResolvedValue(
      makeApiIdentity({
        id: 'profile-1',
        handle: 'alice',
        primary_wallet: '0xabc',
        pfp: null,
        banner1: `ipfs://${IPFS_CID}/banner.jpg`,
        banner2: null,
        cic: 10,
        rep: 100,
        level: 7,
        tdh: 1234.5
      })
    );
    identityFetcher.getDropResolvedIdentityProfilesV2ByIds.mockResolvedValue({
      'profile-1': makeResolvedProfile(null)
    });

    await expect(
      service.getProfileMetadata('alice', {})
    ).resolves.toMatchObject({
      profile: {
        banner: {
          primary: null,
          secondary: null,
          media: [
            {
              url: `https://media.6529.io/ipfs/${IPFS_CID}/banner.jpg`,
              mime_type: null,
              width: null,
              height: null
            }
          ]
        }
      }
    });
  });

  it('returns 404 for waves hidden by existing public wave visibility', async () => {
    const { service, wavesApiDb } = makeService();
    wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue([]);

    await expect(service.getWaveMetadata('private-wave', {})).rejects.toThrow(
      NotFoundException
    );
    expect(wavesApiDb.findWavesByIdsEligibleForRead).toHaveBeenCalledWith(
      ['private-wave'],
      [],
      undefined
    );
  });

  it('removes square brackets from wave description tokens', async () => {
    const {
      service,
      identityFetcher,
      wavesApiDb,
      apiWaveOverviewMapper,
      profilesDb,
      identitySubscriptionsDb
    } = makeService();
    wavesApiDb.findWavesByIdsEligibleForRead.mockResolvedValue([
      { id: 'wave-1', created_by: 'author-1' } as any
    ]);
    apiWaveOverviewMapper.mapWaves.mockResolvedValue({
      'wave-1': {
        id: 'wave-1',
        name: 'Wave',
        pfp: null,
        subscribers_count: 12,
        total_drops_count: 34,
        description_drop: {
          contents: 'Wave description with @[alice] and #[QUORUM]',
          media: []
        }
      } as any
    });
    profilesDb.getProfileById.mockResolvedValue(
      makeProfileRecord(new Date('2026-01-02T03:04:05.000Z'))
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockResolvedValue(
      7
    );
    mockAuthorProfile(identityFetcher);

    await expect(service.getWaveMetadata('wave-1', {})).resolves.toMatchObject({
      wave: {
        description: 'Wave description with @alice and #QUORUM'
      }
    });
  });

  it('resolves numeric drops by serial number and returns lightweight author info', async () => {
    const {
      service,
      identityFetcher,
      dropV2Service,
      profilesDb,
      identitySubscriptionsDb
    } = makeService();
    profilesDb.getProfileById.mockResolvedValue(
      makeProfileRecord(new Date('2026-01-02T03:04:05.000Z'))
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockResolvedValue(
      7
    );
    dropV2Service.findDrops.mockResolvedValue({
      data: [
        {
          ...makeDropWithWave('drop-1', 42).drop,
          wave: makeDropWithWave('drop-1', 42).wave
        }
      ],
      page: 1,
      next: false
    });
    mockAuthorProfile(identityFetcher);

    await expect(service.getDropMetadata('42', {})).resolves.toMatchObject({
      entity_type: ApiOgMetadataEntityType.Drop,
      entity_id: 'drop-1',
      author: {
        id: 'author-1',
        handle: 'artist',
        profile_enabled_at: new Date('2026-01-02T03:04:05.000Z').getTime(),
        classification: ApiProfileClassification.Pseudonym,
        sub_classification: null,
        followers_count: 7,
        has_active_submissions: true,
        has_winning_submissions: true,
        cic: 8,
        level: 9,
        twitter_handle: null,
        media: [
          {
            url: `https://media.6529.io/ipfs/${IPFS_CID}/artist.jpg`,
            mime_type: null,
            width: null,
            height: null
          }
        ]
      },
      drop: {
        id: 'drop-1',
        serial_no: 42,
        drop_type: ApiDropMainType.Submission,
        submission_status: ApiSubmissionDropStatus.Active,
        created_at: 1,
        submitted_at: 1,
        won_at: null,
        is_additional_action_promised: true,
        title: 'Drop title',
        description: 'Drop description',
        content: 'Drop content\nSecond paragraph\n\nThird paragraph',
        votes: {
          is_open: true,
          total_votes_given: 11,
          current_calculated_vote: 9,
          predicted_final_vote: 10,
          voters_count: 3,
          place: 2
        },
        media: [
          {
            url: `https://media.6529.io/ipfs/${IPFS_CID}/preview.png`,
            mime_type: null,
            width: null,
            height: null
          },
          {
            url: 'https://example.com/inline.webp',
            mime_type: 'image/webp',
            width: null,
            height: null
          },
          {
            url: `https://media.6529.io/ipfs/${IPFS_CID}/drop.mp4`,
            mime_type: 'video/mp4',
            width: null,
            height: null
          }
        ],
        files: [
          {
            attachment_id: 'attachment-1',
            file_name: 'submission.pdf',
            mime_type: ApiAttachmentUploadMimeType.ApplicationPdf,
            kind: ApiAttachmentKind.Pdf,
            status: ApiAttachmentStatus.Ready,
            url: `https://media.6529.io/ipfs/${IPFS_CID}/submission.pdf`
          }
        ]
      },
      wave: {
        id: 'wave-1',
        name: 'Wave',
        description: 'Wave description',
        subscribers_count: 12,
        drops_count: 34,
        media: [
          {
            url: `https://media.6529.io/ipfs/${IPFS_CID}/wave.jpg`,
            mime_type: null,
            width: null,
            height: null
          }
        ]
      }
    });
    expect(dropV2Service.findDrops).toHaveBeenCalledWith(
      {
        parent_drop_id: null,
        serial_nos: [42],
        ids: null,
        page_size: 1,
        page: 1
      },
      {}
    );
  });

  it.each([ApiDropMainType.Chat, ApiDropMainType.Submission])(
    'returns the original publication timestamp for %s drops',
    async (dropType) => {
      const { service, identityFetcher, dropV2Service } = makeService();
      const createdAt = 1790634155501;
      const dropWithWave = makeDropWithWave(UUID_DROP_ID, 42);
      dropWithWave.drop.created_at = createdAt;
      dropWithWave.drop.drop_type = dropType;
      if (dropType === ApiDropMainType.Chat) {
        dropWithWave.drop.submission_context = undefined;
      }
      dropV2Service.findWithWaveByIdOrThrow.mockResolvedValue(dropWithWave);
      mockAuthorProfile(identityFetcher);

      await expect(
        service.getDropMetadata(UUID_DROP_ID, {})
      ).resolves.toMatchObject({
        drop: {
          created_at: createdAt,
          submitted_at:
            dropType === ApiDropMainType.Submission ? createdAt : null
        }
      });
    }
  );

  it('does not expose metadata when the existing visibility lookup denies a drop', async () => {
    const { service, identityFetcher, dropV2Service } = makeService();
    const ctx = { timer: undefined };
    dropV2Service.findWithWaveByIdOrThrow.mockRejectedValue(
      new NotFoundException('Drop not found')
    );

    await expect(service.getDropMetadata(UUID_DROP_ID, ctx)).rejects.toThrow(
      NotFoundException
    );
    expect(dropV2Service.findWithWaveByIdOrThrow).toHaveBeenCalledWith(
      UUID_DROP_ID,
      ctx
    );
    expect(identityFetcher.getOverviewsByIds).not.toHaveBeenCalled();
  });

  it('adds winner decision time for winner submission drops', async () => {
    const {
      service,
      identityFetcher,
      dropV2Service,
      profilesDb,
      identitySubscriptionsDb
    } = makeService();
    profilesDb.getProfileById.mockResolvedValue(
      makeProfileRecord(new Date('2026-01-02T03:04:05.000Z'))
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockResolvedValue(
      7
    );
    const dropWithWave = makeDropWithWave('winner-drop', 44);
    dropWithWave.drop.submission_context = {
      ...dropWithWave.drop.submission_context!,
      status: ApiSubmissionDropStatus.Winner,
      won_at: 1234567890
    };
    dropV2Service.findWithWaveByIdOrThrow.mockResolvedValue(dropWithWave);
    mockAuthorProfile(identityFetcher);

    await expect(
      service.getDropMetadata(UUID_DROP_ID, {})
    ).resolves.toMatchObject({
      drop: {
        id: 'winner-drop',
        serial_no: 44,
        submission_status: ApiSubmissionDropStatus.Winner,
        created_at: 1,
        submitted_at: 1,
        won_at: 1234567890,
        is_additional_action_promised: true
      }
    });
  });

  it('removes square brackets from drop content tokens', async () => {
    const {
      service,
      identityFetcher,
      dropV2Service,
      profilesDb,
      identitySubscriptionsDb
    } = makeService();
    profilesDb.getProfileById.mockResolvedValue(
      makeProfileRecord(new Date('2026-01-02T03:04:05.000Z'))
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockResolvedValue(
      7
    );
    const dropWithWave = makeDropWithWave(UUID_DROP_ID, 45);
    dropWithWave.drop.content =
      '@[sepicaso] just bumped your rep up to 50k so you can submit now #[QUORUM]';
    dropV2Service.findWithWaveByIdOrThrow.mockResolvedValue(dropWithWave);
    mockAuthorProfile(identityFetcher);

    await expect(
      service.getDropMetadata(UUID_DROP_ID, {})
    ).resolves.toMatchObject({
      drop: {
        content:
          '@sepicaso just bumped your rep up to 50k so you can submit now #QUORUM'
      }
    });
  });

  it('resolves UUID drops by id and returns metadata', async () => {
    const {
      service,
      identityFetcher,
      dropV2Service,
      profilesDb,
      identitySubscriptionsDb
    } = makeService();
    profilesDb.getProfileById.mockResolvedValue(
      makeProfileRecord(new Date('2026-01-02T03:04:05.000Z'))
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockResolvedValue(
      7
    );
    dropV2Service.findWithWaveByIdOrThrow.mockResolvedValue(
      makeDropWithWave(UUID_DROP_ID, 43)
    );
    mockAuthorProfile(identityFetcher);

    await expect(
      service.getDropMetadata(UUID_DROP_ID, {})
    ).resolves.toMatchObject({
      entity_type: ApiOgMetadataEntityType.Drop,
      entity_id: UUID_DROP_ID,
      author: {
        id: 'author-1',
        handle: 'artist',
        followers_count: 7,
        has_active_submissions: true,
        has_winning_submissions: true,
        cic: 8,
        level: 9
      },
      drop: {
        id: UUID_DROP_ID,
        serial_no: 43,
        drop_type: ApiDropMainType.Submission,
        submission_status: ApiSubmissionDropStatus.Active,
        title: 'Drop title',
        description: 'Drop description'
      },
      wave: {
        id: 'wave-1',
        name: 'Wave',
        description: 'Wave description'
      }
    });
    expect(dropV2Service.findWithWaveByIdOrThrow).toHaveBeenCalledWith(
      UUID_DROP_ID,
      {}
    );
  });

  it('falls back to safe profile enrichment defaults when enrichment reads fail', async () => {
    const { service, identityFetcher, profilesDb, identitySubscriptionsDb } =
      makeService();
    profilesDb.getProfileById.mockRejectedValue(
      new Error('profile read failed')
    );
    identitySubscriptionsDb.countDistinctSubscriberIdsForTarget.mockRejectedValue(
      new Error('followers read failed')
    );
    identityFetcher.getIdentityAndConsolidationsByIdentityKey.mockResolvedValue(
      makeApiIdentity({
        id: 'profile-1',
        handle: 'alice',
        primary_wallet: '0xabc',
        pfp: null,
        banner1: null,
        banner2: null,
        cic: 10,
        rep: 100,
        level: 7,
        tdh: 1234.5
      })
    );
    identityFetcher.getDropResolvedIdentityProfilesV2ByIds.mockRejectedValue(
      new Error('description read failed')
    );

    await expect(
      service.getProfileMetadata('alice', {})
    ).resolves.toMatchObject({
      profile: {
        id: 'profile-1',
        description: null,
        profile_enabled_at: null,
        followers_count: 0
      }
    });
  });

  it('rejects invalid drop identifiers', async () => {
    const { service } = makeService();

    await expect(service.getDropMetadata('not-a-drop', {})).rejects.toThrow(
      BadRequestException
    );
  });
});
