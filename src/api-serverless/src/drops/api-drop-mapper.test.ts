import { env } from '@/env';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { AuthenticationContext } from '@/auth-context';
import {
  AttachmentEntity,
  AttachmentKind,
  AttachmentStatus,
  DropAttachmentEntity
} from '@/entities/IAttachment';
import { DropEntity, DropType } from '@/entities/IDrop';
import { DropGroupMention } from '@/entities/IWaveGroupNotificationSubscription';
import { ApiDropGroupMention } from '@/api/generated/models/ApiDropGroupMention';
import { ApiDropMainType } from '@/api/generated/models/ApiDropMainType';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import { ApiSubmissionDropStatus } from '@/api/generated/models/ApiSubmissionDropStatus';
import { ApiDropMapper } from './api-drop.mapper';
import { ChainIdOutputs } from '@/chain-ids/chain-id-output';
import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import { stubWavesScope } from '@/tests/fixtures/waves-scope.fixture';

beforeEach(() => {
  jest.spyOn(memeCollaborationsDb, 'acceptedByDrops').mockResolvedValue({});
  jest.spyOn(memeCollaborationsDb, 'presentationByDrops').mockResolvedValue({});
  jest
    .spyOn(competitionAnonymityService, 'hiddenDropIds')
    .mockResolvedValue(new Set());
});
afterEach(() => jest.restoreAllMocks());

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

function makeIdentity(id: string) {
  return {
    id,
    primary_address: `${id}-wallet`,
    level: 1,
    classification: ApiProfileClassification.Pseudonym,
    badges: {
      artist_of_main_stage_submissions: 0,
      artist_of_memes: 0
    }
  };
}

function createMapper(mainStageWaveId: string | null = 'main-stage-wave') {
  let configuredMainStageWaveId = mainStageWaveId;
  const identityFetcher = {
    getApiIdentityOverviewsByIds: jest.fn().mockResolvedValue({
      'author-1': makeIdentity('author-1')
    })
  };
  const identitiesDb = {
    findProfileHandlesByIds: jest.fn().mockResolvedValue({})
  };
  const dropsDb = {
    findAuthorWaveParticipationByDropContexts: jest.fn().mockResolvedValue({}),
    getDropPartOnes: jest.fn().mockResolvedValue({}),
    getDropPartOneMedia: jest.fn().mockResolvedValue({}),
    findReferencedNftsByDropIds: jest.fn().mockResolvedValue([]),
    findMentionsByDropIds: jest.fn().mockResolvedValue([]),
    findDropGroupMentionsByDropIds: jest.fn().mockResolvedValue([]),
    findMentionedWavesByDropIds: jest.fn().mockResolvedValue([]),
    findDropIdsWithMetadata: jest.fn().mockResolvedValue(new Set<string>()),
    findMetadataByDropIds: jest.fn().mockResolvedValue([]),
    countBoostsOfGivenDrops: jest.fn().mockResolvedValue({}),
    countCollapsedRepliesOfGivenDrops: jest.fn().mockResolvedValue({}),
    findCollapsedReplyRoots: jest.fn().mockResolvedValue({}),
    whichOfGivenDropsAreBoostedByIdentity: jest
      .fn()
      .mockResolvedValue(new Set<string>()),
    getReplyPreviewsByDropIds: jest.fn().mockResolvedValue({}),
    getDropsByIds: jest.fn().mockResolvedValue([])
  };
  const attachmentsDb = {
    getDropPartOneAttachments: jest.fn().mockResolvedValue({}),
    findAttachmentsByIds: jest.fn().mockResolvedValue({})
  };
  const identitySubscriptionsDb = {
    findIdentitySubscriptionActionsOfTargets: jest.fn().mockResolvedValue({})
  };
  const userGroupsService = {
    getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
  };
  const wavesApiDb = {
    findWaveMentionOverviewsByIds: jest.fn().mockResolvedValue({})
  };
  const directMessageWaveDisplayService = {
    resolveWaveDisplayByWaveIdForContext: jest.fn().mockResolvedValue({})
  };
  const reactionsDb = {
    getCountersByDropIds: jest.fn().mockResolvedValue(new Map())
  };
  const dropBookmarksDb = {
    findBookmarkedDropIds: jest.fn().mockResolvedValue(new Set<string>())
  };
  const dropVotingDb = {
    getDropV2SubmissionVotingSummaries: jest.fn().mockResolvedValue({}),
    getWinningDropsRatingsByVoter: jest.fn().mockResolvedValue({})
  };
  const dropVotingService = {
    findCreditLeftForVotingForDrops: jest.fn().mockResolvedValue({})
  };
  const dropPollsDb = {
    findPollsByDropIds: jest.fn().mockResolvedValue({})
  };
  const dropNftLinksDb = {
    findByDropIds: jest.fn().mockResolvedValue([])
  };
  const nftLinksDb = {
    findByCanonicalIds: jest.fn().mockResolvedValue([])
  };
  const nftLinkResolvingService = {
    refreshStaleTrackingForUrls: jest.fn().mockResolvedValue(undefined)
  };
  const memeCardDropMappingsDb = {
    findMemeCardIdsByDropIds: jest.fn().mockResolvedValue({})
  };
  const authorSignaturesDb = {
    findAuthorSignedDropIds: jest.fn().mockResolvedValue(new Set<string>())
  };
  const entryChainIds = {
    toChainIds: jest.fn().mockResolvedValue(new Map<string, string>())
  };
  const moderationDb = {
    getPresentations: jest.fn().mockImplementation((drops: DropEntity[]) =>
      Promise.resolve(
        drops.reduce(
          (acc, drop) => {
            acc[drop.id] = {
              viewer: { author_blocked: false, drop_hidden: false },
              moderation: { status: 'VISIBLE', can_view: true }
            };
            return acc;
          },
          {} as Record<string, any>
        )
      )
    )
  };

  return {
    mapper: new ApiDropMapper(
      identityFetcher as any,
      identitiesDb as any,
      dropsDb as any,
      attachmentsDb as any,
      identitySubscriptionsDb as any,
      userGroupsService as any,
      wavesApiDb as any,
      directMessageWaveDisplayService as any,
      reactionsDb as any,
      dropBookmarksDb as any,
      dropVotingDb as any,
      dropVotingService as any,
      dropPollsDb as any,
      dropNftLinksDb as any,
      nftLinksDb as any,
      nftLinkResolvingService as any,
      memeCardDropMappingsDb as any,
      () => configuredMainStageWaveId,
      moderationDb as any,
      authorSignaturesDb,
      // As in production: the lenient output lookup around the resolver.
      new ChainIdOutputs(entryChainIds)
    ),
    setMainStageWaveId: (waveId: string | null) => {
      configuredMainStageWaveId = waveId;
    },
    deps: {
      identityFetcher,
      identitiesDb,
      dropsDb,
      attachmentsDb,
      identitySubscriptionsDb,
      userGroupsService,
      wavesApiDb,
      directMessageWaveDisplayService,
      reactionsDb,
      dropBookmarksDb,
      dropVotingDb,
      dropVotingService,
      dropPollsDb,
      dropNftLinksDb,
      nftLinksDb,
      nftLinkResolvingService,
      memeCardDropMappingsDb,
      moderationDb,
      authorSignaturesDb,
      entryChainIds
    }
  };
}

describe('private bookmark flags', () => {
  beforeEach(() => {
    jest.spyOn(memeCollaborationsDb, 'acceptedByDrops').mockResolvedValue({});
    jest
      .spyOn(memeCollaborationsDb, 'presentationByDrops')
      .mockResolvedValue({});
  });
  afterEach(() => jest.restoreAllMocks());
  it('looks up the authenticated owner independently of proxy wave read context', async () => {
    const { mapper, deps } = createMapper();
    const authenticationContext = new AuthenticationContext({
      authenticatedWallet: 'wallet',
      authenticatedProfileId: 'owner',
      roleProfileId: 'proxy',
      activeProxyActions: []
    });
    await mapper.mapDrops([makeDrop()], { authenticationContext });
    expect(deps.dropBookmarksDb.findBookmarkedDropIds).toHaveBeenCalledWith(
      { identity_id: 'owner', drop_ids: ['drop-1'] },
      undefined
    );
  });
});

describe('ApiDropMapper', () => {
  describe('reply previews', () => {
    beforeEach(() => {
      jest.spyOn(memeCollaborationsDb, 'acceptedByDrops').mockResolvedValue({});
      jest
        .spyOn(memeCollaborationsDb, 'presentationByDrops')
        .mockResolvedValue({});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    const replyDrop = makeDrop({
      reply_to_drop_id: 'parent-1',
      reply_to_part_id: 1
    });
    const parentPreview = {
      id: 'parent-1',
      serial_no: 42,
      content: 'parent text',
      author_handle: 'parent-author',
      author_pfp: null
    };

    it.each([null, 'parent.png'])(
      'keeps the author when their picture is %s',
      async (pfp) => {
        const { mapper, deps } = createMapper();
        deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
          'parent-1': { ...parentPreview, author_pfp: pfp }
        });

        const result = await mapper.mapDrops([replyDrop], {});
        const preview = result[replyDrop.id].reply_to_drop;

        expect(preview).toMatchObject({
          id: 'parent-1',
          serial_no: 42,
          content: 'parent text',
          author: { handle: 'parent-author' }
        });
        if (pfp === null) {
          expect(preview?.author).not.toHaveProperty('pfp');
        } else {
          expect(preview?.author?.pfp).toBe(pfp);
        }
      }
    );

    it('omits the author when their handle is unavailable', async () => {
      const { mapper, deps } = createMapper();
      deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
        'parent-1': {
          ...parentPreview,
          author_handle: null,
          author_pfp: 'p.png'
        }
      });

      const result = await mapper.mapDrops([replyDrop], {});

      expect(result[replyDrop.id].reply_to_drop?.author).toBeUndefined();
    });

    it('keeps a missing parent as a structural reference', async () => {
      const { mapper } = createMapper();

      const result = await mapper.mapDrops([replyDrop], {});

      expect(result[replyDrop.id].reply_to_drop).toEqual({
        id: 'parent-1',
        chain_id: null,
        viewer_context: { author_blocked: false, drop_hidden: false },
        moderation: { status: 'VISIBLE', can_view: true }
      });
    });

    it.each([null, 'parent.png'])(
      'redacts an unavailable parent when their picture is %s',
      async (pfp) => {
        const { mapper, deps } = createMapper();
        deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
          'parent-1': { ...parentPreview, author_pfp: pfp }
        });
        deps.moderationDb.getPresentations.mockResolvedValue({
          'parent-1': {
            viewer: { author_blocked: false, drop_hidden: false },
            moderation: { status: 'MODERATOR_REMOVED', can_view: false }
          }
        });

        const result = await mapper.mapDrops([replyDrop], {});

        expect(result[replyDrop.id].reply_to_drop).toEqual({
          id: 'parent-1',
          chain_id: null,
          serial_no: 42,
          viewer_context: { author_blocked: false, drop_hidden: false },
          moderation: { status: 'MODERATOR_REMOVED', can_view: false }
        });
      }
    );
  });

  it('maps native competition content without running legacy voting or credit reads', async () => {
    const { mapper, deps } = createMapper();
    const drop = makeDrop({ drop_type: DropType.PARTICIPATORY });
    const result = await mapper.mapDrops(
      [drop],
      {},
      { includeSubmissionVoting: false }
    );
    expect(result[drop.id].id).toBe(drop.id);
    expect(
      deps.dropVotingDb.getDropV2SubmissionVotingSummaries
    ).not.toHaveBeenCalled();
    expect(
      deps.dropVotingDb.getWinningDropsRatingsByVoter
    ).not.toHaveBeenCalled();
    expect(
      deps.dropVotingService.findCreditLeftForVotingForDrops
    ).not.toHaveBeenCalled();
  });

  it('attaches participation for the author in the drop wave', async () => {
    const { mapper, deps } = createMapper();
    const drop = makeDrop();
    deps.dropsDb.findAuthorWaveParticipationByDropContexts.mockResolvedValue({
      'wave-1': {
        'author-1': {
          is_participant: true,
          is_winner: true
        }
      }
    });

    const result = await mapper.mapDrops([drop], {});

    expect(result['drop-1']?.author.wave_participation).toEqual({
      is_participant: true,
      is_winner: true
    });
    expect(
      deps.dropsDb.findAuthorWaveParticipationByDropContexts
    ).toHaveBeenCalledWith([drop], {});
  });

  it('omits wave participation metadata and its query context in Main Stage', async () => {
    const { mapper, deps } = createMapper('wave-1');

    const result = await mapper.mapDrops([makeDrop()], {});

    expect(result['drop-1']?.author.wave_participation).toBeUndefined();
    expect(
      deps.dropsDb.findAuthorWaveParticipationByDropContexts
    ).toHaveBeenCalledWith([], {});
  });

  it('reports the edit deadline from the last change', async () => {
    jest.spyOn(env, 'getIntOrNull').mockReturnValue(300_000);
    const { mapper } = createMapper();
    const result = await mapper.mapDrops([makeDrop({ updated_at: 500 })], {});
    expect(result['drop-1'].editable_until).toBe(300_500);
  });

  it('maps part one content and omits missing optional fields', async () => {
    const { mapper, deps } = createMapper();
    const drop = makeDrop({ hide_link_preview: true });
    deps.dropsDb.getDropPartOnes.mockResolvedValue({
      'drop-1': {
        drop_id: 'drop-1',
        drop_part_id: 1,
        content: 'part one text',
        quoted_drop_id: null,
        quoted_drop_part_id: null,
        wave_id: 'wave-1'
      }
    });
    deps.dropsDb.getDropPartOneMedia.mockResolvedValue({
      'drop-1': [
        {
          id: 'media-1',
          drop_id: 'drop-1',
          drop_part_id: 1,
          url: 'https://example.test/image.png',
          mime_type: 'image/png',
          media_upload_id: 'upload-1',
          media_status: DropMediaUploadStatus.SANITIZING,
          media_width: 927,
          media_height: 447,
          media_thumbhash: 'placeholder',
          wave_id: 'wave-1'
        }
      ]
    });
    deps.reactionsDb.getCountersByDropIds.mockResolvedValue(
      new Map([
        [
          'drop-1',
          {
            reactions: [{ reaction: ':+1:', count: 3 }],
            context_profile_reaction: ':+1:'
          }
        ]
      ])
    );
    deps.dropsDb.countBoostsOfGivenDrops.mockResolvedValue({ 'drop-1': 2 });
    deps.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTargets.mockResolvedValue(
      { 'drop-1': ['DROP_REPLIED'] }
    );

    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };
    const result = await mapper.mapDrops([drop], ctx);

    expect(result['drop-1']).toMatchObject({
      id: 'drop-1',
      serial_no: 1,
      created_at: 100,
      is_signed: false,
      hide_link_preview: true,
      content: 'part one text',
      media: [
        {
          url: 'https://example.test/image.png',
          mime_type: 'image/png',
          media_upload_id: 'upload-1',
          media_status: 'processing',
          media_error: null,
          width: 927,
          height: 447,
          thumbhash: 'placeholder'
        }
      ],
      parts_count: 1,
      author: makeIdentity('author-1'),
      drop_type: ApiDropMainType.Chat,
      reactions: [{ reaction: ':+1:', count: 3 }],
      boosts: 2,
      context_profile_context: {
        reaction: ':+1:',
        boosted: false,
        bookmarked: false,
        subscribed: true
      }
    });
    expect(result['drop-1']).not.toHaveProperty('title');
    expect(result['drop-1']).not.toHaveProperty('updated_at');
    expect(result['drop-1']).not.toHaveProperty('attachments');
    expect(result['drop-1']).not.toHaveProperty('referenced_nfts');
    expect(result['drop-1']).not.toHaveProperty('has_metadata');
    expect(deps.dropsDb.findDropIdsWithMetadata).not.toHaveBeenCalled();
  });

  it('maps thread sizes for drops in collapsed-reply waves', async () => {
    const { mapper, deps } = createMapper();
    deps.dropsDb.countCollapsedRepliesOfGivenDrops.mockResolvedValue({
      'drop-1': 4
    });

    const result = await mapper.mapDrops([makeDrop()], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(result['drop-1']?.replies_count).toBe(4);
    expect(deps.dropsDb.countCollapsedRepliesOfGivenDrops).toHaveBeenCalledWith(
      ['drop-1'],
      expect.anything()
    );
  });

  it('maps chat poll details', async () => {
    const { mapper, deps } = createMapper();
    deps.dropsDb.getDropPartOnes.mockResolvedValue({
      'drop-1': {
        drop_id: 'drop-1',
        drop_part_id: 1,
        content: 'poll text',
        quoted_drop_id: null,
        quoted_drop_part_id: null,
        wave_id: 'wave-1'
      }
    });
    deps.dropPollsDb.findPollsByDropIds.mockResolvedValue({
      'drop-1': {
        id: 'poll-1',
        wave_id: 'wave-1',
        drop_id: 'drop-1',
        closing_time: Date.now() + 10_000,
        multichoice: true,
        voted: [2],
        options: [
          {
            poll_id: 'poll-1',
            wave_id: 'wave-1',
            drop_id: 'drop-1',
            option_no: 2,
            option_string: 'Second',
            votes: 3
          },
          {
            poll_id: 'poll-1',
            wave_id: 'wave-1',
            drop_id: 'drop-1',
            option_no: 1,
            option_string: 'First',
            votes: 5
          }
        ]
      }
    });

    const result = await mapper.mapDrops([makeDrop()], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(result['drop-1'].poll).toMatchObject({
      id: 'poll-1',
      multichoice: true,
      is_open: true,
      voted: [2],
      options: [
        { option_no: 1, option_string: 'First', votes: 5 },
        { option_no: 2, option_string: 'Second', votes: 3 }
      ]
    });
  });

  it("shows a moved wave's poll still open at the freeze closed at the freeze, from the switch-on", async () => {
    const names = ['WAVES_FREEZE_AT', 'WAVES_SWITCH_ON_AT'];
    const original = names.map((name) => process.env[name]);
    const freeze = Date.now() - 2 * 86_400_000;
    process.env.WAVES_FREEZE_AT = String(freeze);
    process.env.WAVES_SWITCH_ON_AT = String(freeze + 86_400_000);
    stubWavesScope({ staying: ['staying-wave'] });
    try {
      const { mapper, deps } = createMapper();
      const poll = (dropId: string, waveId: string) => ({
        id: `poll-${dropId}`,
        wave_id: waveId,
        drop_id: dropId,
        closing_time: Date.now() + 86_400_000,
        created_at: freeze - 60_000,
        multichoice: false,
        voted: [],
        options: []
      });
      deps.dropPollsDb.findPollsByDropIds.mockResolvedValue({
        'drop-1': poll('drop-1', 'moved-wave'),
        'drop-2': poll('drop-2', 'staying-wave')
      });

      const result = await mapper.mapDrops(
        [makeDrop(), makeDrop({ id: 'drop-2', serial_no: 2 })],
        { authenticationContext: AuthenticationContext.notAuthenticated() }
      );

      expect(result['drop-1'].poll).toMatchObject({
        closing_time: freeze,
        is_open: false
      });
      expect(result['drop-2'].poll).toMatchObject({ is_open: true });
    } finally {
      names.forEach((name, i) => {
        if (original[i] === undefined) delete process.env[name];
        else process.env[name] = original[i];
      });
    }
  });

  it('uses provided eligible groups for mentioned wave overviews', async () => {
    const { mapper, deps } = createMapper();
    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };
    deps.dropsDb.findMentionedWavesByDropIds.mockResolvedValue([
      {
        id: 'mention-1',
        drop_id: 'drop-1',
        wave_id: 'mentioned-wave-1',
        wave_name_in_content: 'wave-name'
      }
    ]);
    deps.wavesApiDb.findWaveMentionOverviewsByIds.mockResolvedValue({
      'mentioned-wave-1': {
        id: 'mentioned-wave-1',
        name: 'Mentioned Wave',
        picture: null,
        visibility_group_id: null,
        participation_group_id: null,
        chat_group_id: null,
        admin_group_id: null,
        voting_group_id: null,
        is_direct_message: false
      }
    });

    await mapper.mapDrops([makeDrop()], ctx, {
      groupIdsUserIsEligibleFor: ['visible-group']
    });

    expect(
      deps.userGroupsService.getGroupsUserIsEligibleFor
    ).not.toHaveBeenCalled();
    expect(deps.wavesApiDb.findWaveMentionOverviewsByIds).toHaveBeenCalledWith(
      ['mentioned-wave-1'],
      ['visible-group'],
      ctx
    );
  });

  it('maps attachments, mentions, replies, and submission voting context', async () => {
    const { mapper, deps } = createMapper();
    const drop = makeDrop({
      id: 'drop-2',
      serial_no: 2,
      drop_type: DropType.PARTICIPATORY,
      is_additional_action_promised: true,
      title: 'Title',
      updated_at: 120,
      reply_to_drop_id: 'reply-1',
      reply_to_part_id: 1,
      signature: 'signature'
    });
    const dropAttachment: DropAttachmentEntity = {
      drop_id: 'drop-2',
      drop_part_id: 1,
      attachment_id: 'attachment-1',
      wave_id: 'wave-1'
    };
    const attachment: AttachmentEntity = {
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
      ipfs_url: 'ipfs://file',
      error_reason: null,
      created_at: 1,
      updated_at: 2
    };
    deps.identityFetcher.getApiIdentityOverviewsByIds.mockResolvedValue({
      'author-1': makeIdentity('author-1')
    });
    deps.dropsDb.getDropPartOnes.mockResolvedValue({
      'drop-2': {
        drop_id: 'drop-2',
        drop_part_id: 1,
        content: 'submission text',
        quoted_drop_id: null,
        quoted_drop_part_id: null,
        wave_id: 'wave-1'
      }
    });
    deps.attachmentsDb.getDropPartOneAttachments.mockResolvedValue({
      'drop-2': [dropAttachment]
    });
    deps.attachmentsDb.findAttachmentsByIds.mockResolvedValue({
      'attachment-1': attachment
    });
    deps.dropsDb.findReferencedNftsByDropIds.mockResolvedValue([
      {
        id: 'ref-1',
        drop_id: 'drop-2',
        contract: '0xcontract',
        token: '1',
        name: 'NFT',
        wave_id: 'wave-1'
      }
    ]);
    deps.dropsDb.findMentionsByDropIds.mockResolvedValue([
      {
        id: 'mention-1',
        drop_id: 'drop-2',
        mentioned_profile_id: 'mentioned-1',
        handle_in_content: 'old-handle',
        wave_id: 'wave-1'
      }
    ]);
    deps.identitiesDb.findProfileHandlesByIds.mockResolvedValue({
      'mentioned-1': 'new-handle'
    });
    deps.dropsDb.findDropGroupMentionsByDropIds.mockResolvedValue([
      {
        drop_id: 'drop-2',
        mentioned_group: DropGroupMention.ALL
      }
    ]);
    deps.dropsDb.findMentionedWavesByDropIds.mockResolvedValue([
      {
        id: 'wave-mention-1',
        drop_id: 'drop-2',
        wave_id: 'mentioned-wave-1',
        wave_name_in_content: 'wave-name'
      }
    ]);
    deps.userGroupsService.getGroupsUserIsEligibleFor.mockResolvedValue([
      'group-1'
    ]);
    deps.wavesApiDb.findWaveMentionOverviewsByIds.mockResolvedValue({
      'mentioned-wave-1': {
        id: 'mentioned-wave-1',
        name: 'Mentioned Wave',
        picture: 'wave.png'
      }
    });
    deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
      'reply-1': {
        id: 'reply-1',
        serial_no: 1,
        content: 'reply text',
        author_handle: 'reply-author',
        author_pfp: 'reply.png'
      }
    });
    deps.dropVotingDb.getDropV2SubmissionVotingSummaries.mockResolvedValue({
      'drop-2': {
        drop_id: 'drop-2',
        status: DropType.PARTICIPATORY,
        is_open: true,
        total_votes_given: 7,
        current_calculated_vote: 8,
        predicted_final_vote: 9,
        voters_count: 3,
        place: 4,
        over_threshold_since_ms: 1_234,
        won_at: null,
        forbid_negative_votes: true
      }
    });
    deps.dropVotingService.findCreditLeftForVotingForDrops.mockResolvedValue({
      'drop-2': {
        min: -5,
        current: 1,
        max: 10
      }
    });
    deps.dropsDb.findDropIdsWithMetadata.mockResolvedValue(new Set(['drop-2']));

    const ctx = {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    };
    const result = await mapper.mapDrops([drop], ctx);

    expect(result['drop-2']).toMatchObject({
      id: 'drop-2',
      title: 'Title',
      updated_at: 120,
      is_signed: true,
      content: 'submission text',
      attachments: [
        {
          attachment_id: 'attachment-1',
          file_name: 'file.pdf',
          url: 'ipfs://file'
        }
      ],
      referenced_nfts: [
        {
          contract: '0xcontract',
          token: '1',
          name: 'NFT'
        }
      ],
      mentioned_users: [
        {
          mentioned_profile_id: 'mentioned-1',
          handle_in_content: 'old-handle',
          current_handle: 'new-handle'
        }
      ],
      mentioned_groups: [ApiDropGroupMention.All],
      mentioned_waves: [
        {
          id: 'mentioned-wave-1',
          in_content: 'wave-name',
          name: 'Mentioned Wave',
          pfp: 'wave.png'
        }
      ],
      reply_to_drop: {
        id: 'reply-1',
        serial_no: 1,
        content: 'reply text',
        author: {
          handle: 'reply-author',
          pfp: 'reply.png'
        }
      },
      submission_context: {
        status: ApiSubmissionDropStatus.Active,
        has_metadata: true,
        is_additional_action_promised: true,
        over_threshold_since_ms: 1_234,
        voting: {
          is_open: true,
          total_votes_given: 7,
          current_calculated_vote: 8,
          predicted_final_vote: 9,
          voters_count: 3,
          place: 4,
          context_profile_context: {
            can_vote: true,
            min: 0,
            current: 1,
            max: 10
          }
        }
      }
    });
    expect(deps.dropsDb.findDropIdsWithMetadata).toHaveBeenCalledWith(
      ['drop-2'],
      ctx
    );
  });

  it('omits additional action promise from submission context when null', async () => {
    const { mapper, deps } = createMapper();
    const drop = makeDrop({
      id: 'drop-null',
      drop_type: DropType.PARTICIPATORY,
      is_additional_action_promised: null
    });
    deps.dropsDb.getDropPartOnes.mockResolvedValue({
      'drop-null': {
        drop_id: 'drop-null',
        drop_part_id: 1,
        content: 'submission text',
        quoted_drop_id: null,
        quoted_drop_part_id: null,
        wave_id: 'wave-1'
      }
    });
    deps.dropVotingDb.getDropV2SubmissionVotingSummaries.mockResolvedValue({
      'drop-null': {
        drop_id: 'drop-null',
        status: DropType.PARTICIPATORY,
        is_open: false,
        total_votes_given: 0,
        current_calculated_vote: 0,
        predicted_final_vote: 0,
        voters_count: 0,
        place: 1,
        over_threshold_since_ms: null,
        won_at: null,
        forbid_negative_votes: false
      }
    });

    const result = await mapper.mapDrops([drop], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(result['drop-null'].submission_context).toMatchObject({
      status: ApiSubmissionDropStatus.Active,
      has_metadata: false,
      voting: {
        is_open: false,
        total_votes_given: 0,
        current_calculated_vote: 0,
        predicted_final_vote: 0,
        voters_count: 0,
        place: 1
      }
    });
    expect(result['drop-null'].submission_context).not.toHaveProperty(
      'is_additional_action_promised'
    );
  });

  it('resolves Main Stage configuration after mapper construction', async () => {
    const { mapper, deps, setMainStageWaveId } = createMapper(null);
    setMainStageWaveId('main-stage-wave');
    const mainStageWinner = makeDrop({
      id: 'main-stage-winner',
      wave_id: 'main-stage-wave',
      drop_type: DropType.WINNER
    });
    const otherWinner = makeDrop({
      id: 'other-winner',
      wave_id: 'other-wave',
      drop_type: DropType.WINNER
    });
    deps.dropVotingDb.getDropV2SubmissionVotingSummaries.mockResolvedValue({
      'main-stage-winner': {
        drop_id: 'main-stage-winner',
        status: DropType.WINNER,
        is_open: false,
        total_votes_given: 10,
        current_calculated_vote: 10,
        predicted_final_vote: 10,
        voters_count: 2,
        place: 1,
        over_threshold_since_ms: null,
        won_at: 1_000,
        forbid_negative_votes: false
      },
      'other-winner': {
        drop_id: 'other-winner',
        voters_count_available: false,
        status: DropType.WINNER,
        is_open: false,
        total_votes_given: 5,
        current_calculated_vote: 5,
        predicted_final_vote: 5,
        voters_count: 1,
        place: 1,
        over_threshold_since_ms: null,
        won_at: 2_000,
        forbid_negative_votes: false
      }
    });
    deps.memeCardDropMappingsDb.findMemeCardIdsByDropIds.mockResolvedValue({
      'main-stage-winner': 521
    });

    const result = await mapper.mapDrops([mainStageWinner, otherWinner], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(
      deps.memeCardDropMappingsDb.findMemeCardIdsByDropIds
    ).toHaveBeenCalledWith(
      ['main-stage-winner'],
      'main-stage-wave',
      expect.any(Object)
    );
    expect(result['main-stage-winner'].submission_context).toMatchObject({
      status: ApiSubmissionDropStatus.Winner,
      meme_card_id: 521
    });
    expect(result['other-winner'].submission_context?.voting).toMatchObject({
      voters_count_available: false,
      current_calculated_vote: 5
    });
    expect(result['other-winner'].submission_context).not.toHaveProperty(
      'meme_card_id'
    );
  });

  it('does not query or expose Meme card mappings without Main Stage configuration', async () => {
    const { mapper, deps } = createMapper(null);
    const winner = makeDrop({
      id: 'winner',
      wave_id: 'main-stage-wave',
      drop_type: DropType.WINNER
    });
    deps.memeCardDropMappingsDb.findMemeCardIdsByDropIds.mockResolvedValue({
      winner: 521
    });

    const result = await mapper.mapDrops([winner], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(
      deps.memeCardDropMappingsDb.findMemeCardIdsByDropIds
    ).not.toHaveBeenCalled();
    expect(result.winner.submission_context?.meme_card_id).toBeUndefined();
  });

  it('maps priority metadata whenever additional media metadata exists', async () => {
    const { mapper, deps } = createMapper();
    const drop = makeDrop({
      id: 'drop-3',
      wave_id: 'other-wave',
      drop_type: DropType.WINNER
    });
    deps.dropsDb.findMetadataByDropIds.mockResolvedValue([
      {
        id: 'metadata-1',
        drop_id: 'drop-3',
        data_key: 'additional_media',
        data_value: '{"preview_image":"https://example.com/image.png"}',
        wave_id: 'other-wave'
      },
      {
        id: 'metadata-2',
        drop_id: 'drop-3',
        data_key: 'artist',
        data_value: 'Artist',
        wave_id: 'other-wave'
      }
    ]);

    const result = await mapper.mapDrops([drop], {
      authenticationContext: AuthenticationContext.notAuthenticated()
    });

    expect(deps.dropsDb.findMetadataByDropIds).toHaveBeenCalledWith(
      ['drop-3'],
      undefined
    );
    expect(result['drop-3']).toMatchObject({
      drop_type: ApiDropMainType.Submission,
      priority_metadata: [
        {
          data_key: 'additional_media',
          data_value: '{"preview_image":"https://example.com/image.png"}'
        }
      ]
    });
  });

  it('hides the managed submission artist in a moderated tombstone', async () => {
    const presentation = jest
      .spyOn(memeCollaborationsDb, 'presentationByDrops')
      .mockResolvedValue({
        'drop-1': {
          submission_artist: 'private artist',
          credit: {
            artist: 'private artist',
            artist_profiles: 'author-1',
            collab: false
          }
        }
      });
    try {
      const { mapper, deps } = createMapper();
      deps.moderationDb.getPresentations.mockResolvedValue({
        'drop-1': {
          viewer: { author_blocked: false, drop_hidden: false },
          moderation: { status: 'MODERATOR_REMOVED', can_view: false }
        }
      });
      const result = await mapper.mapDrops([makeDrop()], {
        authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
      });
      expect(result['drop-1'].submission_artist).toBeUndefined();
    } finally {
      presentation.mockRestore();
    }
  });

  it('returns a structural tombstone without content for a globally unavailable drop', async () => {
    const { mapper, deps } = createMapper();
    const drop = makeDrop({ title: 'private title' });
    deps.dropsDb.getDropPartOnes.mockResolvedValue({
      'drop-1': {
        drop_id: 'drop-1',
        drop_part_id: 1,
        content: 'private content',
        quoted_drop_id: null,
        quoted_drop_part_id: null,
        wave_id: 'wave-1'
      }
    });
    deps.moderationDb.getPresentations.mockResolvedValue({
      'drop-1': {
        viewer: { author_blocked: false, drop_hidden: false },
        moderation: { status: 'MODERATOR_REMOVED', can_view: false }
      }
    });

    const result = await mapper.mapDrops([drop], {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result['drop-1']).toMatchObject({
      id: 'drop-1',
      viewer_context: { author_blocked: false, drop_hidden: false },
      moderation: { status: 'MODERATOR_REMOVED', can_view: false }
    });
    expect(result['drop-1'].title).toBeUndefined();
    expect(result['drop-1'].content).toBeUndefined();
  });

  it('keeps content available with viewer context for a personally blocked author', async () => {
    const { mapper, deps } = createMapper();
    deps.dropsDb.getDropPartOnes.mockResolvedValue({
      'drop-1': {
        drop_id: 'drop-1',
        drop_part_id: 1,
        content: 'content can be revealed by the viewer',
        quoted_drop_id: null,
        quoted_drop_part_id: null,
        wave_id: 'wave-1'
      }
    });
    deps.moderationDb.getPresentations.mockResolvedValue({
      'drop-1': {
        viewer: { author_blocked: true, drop_hidden: false },
        moderation: { status: 'VISIBLE', can_view: true }
      }
    });

    const result = await mapper.mapDrops([makeDrop()], {
      authenticationContext: AuthenticationContext.fromProfileId('viewer-1')
    });

    expect(result['drop-1'].viewer_context).toEqual({
      author_blocked: true,
      drop_hidden: false
    });
    expect(result['drop-1'].content).toBe(
      'content can be revealed by the viewer'
    );
  });
});

describe('anonymous competition authors', () => {
  beforeEach(() => {
    jest.spyOn(memeCollaborationsDb, 'acceptedByDrops').mockResolvedValue({});
    jest
      .spyOn(memeCollaborationsDb, 'presentationByDrops')
      .mockResolvedValue({});
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(Object.values(DropType))(
    'conceals an entry presented as %s and its compact reply without changing submitted content',
    async (dropType) => {
      const { mapper, deps } = createMapper();
      jest
        .spyOn(competitionAnonymityService, 'hiddenDropIds')
        .mockImplementation(
          async (ids) =>
            new Set(ids.filter((id) => ['drop-1', 'parent-1'].includes(id)))
        );
      deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
        'parent-1': {
          id: 'parent-1',
          serial_no: 9,
          content: 'submitted content',
          author_handle: 'private-handle',
          author_pfp: 'private-avatar'
        }
      });
      const result = await mapper.mapDrops(
        [
          makeDrop({
            drop_type: dropType,
            reply_to_drop_id: 'parent-1'
          })
        ],
        {}
      );
      expect(result['drop-1'].author).toMatchObject({
        handle: 'Anonymous',
        primary_address: '',
        is_anonymous: true
      });
      expect(result['drop-1'].author.id).not.toBe('author-1');
      expect(result['drop-1'].reply_to_drop).toMatchObject({
        content: 'submitted content',
        author: { handle: 'Anonymous', is_anonymous: true }
      });
      expect(JSON.stringify(result)).not.toContain('private-handle');
      expect(JSON.stringify(result)).not.toContain('author-1-wallet');
    }
  );
});

describe('author signed drops', () => {
  it('marks only drops whose current content is author signed, with one lookup per page', async () => {
    const { mapper, deps } = createMapper();
    deps.authorSignaturesDb.findAuthorSignedDropIds.mockResolvedValue(
      new Set(['signed-drop'])
    );
    const ctx = {};

    const result = await mapper.mapDrops(
      [
        makeDrop({ id: 'signed-drop' }),
        makeDrop({ id: 'unsigned-drop', serial_no: 2 }),
        makeDrop({ id: 'signed-drop' })
      ],
      ctx
    );

    expect(result['signed-drop'].is_author_signed).toBe(true);
    expect(result['unsigned-drop'].is_author_signed).toBe(false);
    expect(
      deps.authorSignaturesDb.findAuthorSignedDropIds
    ).toHaveBeenCalledTimes(1);
    expect(
      deps.authorSignaturesDb.findAuthorSignedDropIds
    ).toHaveBeenCalledWith(['signed-drop', 'unsigned-drop'], ctx);
  });

  it('does not mark a drop whose content the viewer cannot see', async () => {
    const { mapper, deps } = createMapper();
    deps.authorSignaturesDb.findAuthorSignedDropIds.mockResolvedValue(
      new Set(['drop-1'])
    );
    deps.moderationDb.getPresentations.mockResolvedValue({
      'drop-1': {
        viewer: { author_blocked: false, drop_hidden: false },
        moderation: { status: 'MODERATOR_REMOVED', can_view: false }
      }
    });

    const result = await mapper.mapDrops([makeDrop()], {});

    expect(result['drop-1'].is_author_signed).toBe(false);
  });

  it('does not mark a drop whose author is anonymous', async () => {
    const { mapper, deps } = createMapper();
    deps.authorSignaturesDb.findAuthorSignedDropIds.mockResolvedValue(
      new Set(['drop-1'])
    );
    jest
      .spyOn(competitionAnonymityService, 'hiddenDropIds')
      .mockResolvedValue(new Set(['drop-1']));

    const result = await mapper.mapDrops([makeDrop()], {});

    expect(result['drop-1'].author).toMatchObject({ is_anonymous: true });
    expect(result['drop-1'].is_author_signed).toBe(false);
  });
});

describe('entry chain ids', () => {
  const ENTRY_CHAIN_ID = `0x${'c'.repeat(64)}`;
  const REPLIED_CHAIN_ID = `0x${'d'.repeat(64)}`;

  function replyPreview(id: string, dropType: DropType) {
    return {
      id,
      serial_no: 9,
      drop_type: dropType,
      content: 'replied',
      author_handle: 'someone',
      author_pfp: null
    };
  }

  it('gives entries and the entries they reply to their chain id, from one lookup', async () => {
    const { mapper, deps } = createMapper(null);
    deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
      'replied-entry': replyPreview('replied-entry', DropType.WINNER),
      'replied-chat': replyPreview('replied-chat', DropType.CHAT)
    });
    deps.entryChainIds.toChainIds.mockResolvedValue(
      new Map([
        ['entry-1', ENTRY_CHAIN_ID],
        ['replied-entry', REPLIED_CHAIN_ID]
      ])
    );

    const result = await mapper.mapDrops(
      [
        makeDrop({ id: 'entry-1', drop_type: DropType.PARTICIPATORY }),
        makeDrop({
          id: 'chat-1',
          serial_no: 2,
          reply_to_drop_id: 'replied-entry',
          reply_to_part_id: 1
        }),
        makeDrop({
          id: 'chat-2',
          serial_no: 3,
          reply_to_drop_id: 'replied-chat',
          reply_to_part_id: 1
        })
      ],
      {}
    );

    expect(result['entry-1'].chain_id).toBe(ENTRY_CHAIN_ID);
    expect(result['chat-1'].chain_id).toBeNull();
    expect(result['chat-1'].reply_to_drop?.chain_id).toBe(REPLIED_CHAIN_ID);
    expect(result['chat-2'].reply_to_drop?.chain_id).toBeNull();
    expect(deps.entryChainIds.toChainIds).toHaveBeenCalledTimes(1);
    const [kind, ids] = deps.entryChainIds.toChainIds.mock.calls[0];
    expect(kind).toBe('entry');
    expect([...ids].sort((a: string, b: string) => a.localeCompare(b))).toEqual(
      ['entry-1', 'replied-entry']
    );
  });

  it('hides the chain id of an entry the viewer may not see', async () => {
    const { mapper, deps } = createMapper(null);
    deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
      'replied-entry': replyPreview('replied-entry', DropType.PARTICIPATORY)
    });
    deps.entryChainIds.toChainIds.mockResolvedValue(
      new Map([
        ['entry-1', ENTRY_CHAIN_ID],
        ['replied-entry', REPLIED_CHAIN_ID]
      ])
    );
    const removed = {
      viewer: { author_blocked: false, drop_hidden: false },
      moderation: { status: 'MODERATOR_REMOVED', can_view: false }
    };
    deps.moderationDb.getPresentations.mockResolvedValue({
      'entry-1': removed,
      'replied-entry': removed
    });

    const result = await mapper.mapDrops(
      [
        makeDrop({ id: 'entry-1', drop_type: DropType.PARTICIPATORY }),
        makeDrop({
          id: 'chat-1',
          serial_no: 2,
          reply_to_drop_id: 'replied-entry',
          reply_to_part_id: 1
        })
      ],
      {}
    );

    expect(result['entry-1'].moderation?.can_view).toBe(false);
    expect(result['entry-1'].chain_id).toBeNull();
    expect(result['chat-1'].reply_to_drop?.moderation?.can_view).toBe(false);
    expect(result['chat-1'].reply_to_drop?.chain_id).toBeNull();
  });

  describe('when the chain id lookup fails', () => {
    function mapEntryAndReply(ctx: Parameters<ApiDropMapper['mapDrops']>[1]) {
      const { mapper, deps } = createMapper(null);
      deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
        'replied-entry': replyPreview('replied-entry', DropType.PARTICIPATORY)
      });
      deps.entryChainIds.toChainIds.mockRejectedValue(
        new Error('lookup failed')
      );
      return mapper.mapDrops(
        [
          makeDrop({ id: 'entry-1', drop_type: DropType.PARTICIPATORY }),
          makeDrop({
            id: 'chat-1',
            serial_no: 2,
            reply_to_drop_id: 'replied-entry',
            reply_to_part_id: 1
          })
        ],
        ctx
      );
    }

    it('answers chain_id null on drops and reply previews', async () => {
      const result = await mapEntryAndReply({});

      expect(result['entry-1'].chain_id).toBeNull();
      expect(result['chat-1'].reply_to_drop?.chain_id).toBeNull();
    });

    it('fails the read under a strict context', async () => {
      await expect(
        mapEntryAndReply({ strictChainIdOutputs: true } as Parameters<
          ApiDropMapper['mapDrops']
        >[1])
      ).rejects.toThrow('lookup failed');
    });
  });

  it('makes no lookup when no drop is an entry', async () => {
    const { mapper, deps } = createMapper(null);

    const result = await mapper.mapDrops([makeDrop()], {});

    expect(result['drop-1'].chain_id).toBeNull();
    expect(deps.entryChainIds.toChainIds).not.toHaveBeenCalled();
  });

  it('hides the chain id of an entry whose author is anonymous', async () => {
    const { mapper, deps } = createMapper(null);
    deps.dropsDb.getReplyPreviewsByDropIds.mockResolvedValue({
      'replied-entry': replyPreview('replied-entry', DropType.PARTICIPATORY)
    });
    deps.entryChainIds.toChainIds.mockResolvedValue(
      new Map([
        ['entry-1', ENTRY_CHAIN_ID],
        ['replied-entry', REPLIED_CHAIN_ID]
      ])
    );
    jest
      .spyOn(competitionAnonymityService, 'hiddenDropIds')
      .mockResolvedValue(new Set(['entry-1', 'replied-entry']));

    const result = await mapper.mapDrops(
      [
        makeDrop({ id: 'entry-1', drop_type: DropType.PARTICIPATORY }),
        makeDrop({
          id: 'chat-1',
          serial_no: 2,
          reply_to_drop_id: 'replied-entry',
          reply_to_part_id: 1
        })
      ],
      {}
    );

    expect(result['entry-1'].chain_id).toBeNull();
    expect(result['chat-1'].reply_to_drop?.chain_id).toBeNull();
  });
});
