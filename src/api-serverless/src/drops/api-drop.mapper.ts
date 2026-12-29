import { getDropEditableUntil } from '@/drops/drop-editability';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import { mapDropMedia } from './drop-media.mapper';
import {
  anonymousCompetitionAuthor,
  competitionAnonymityService
} from '@/competitions/competition-anonymity';
import { collaborationMetadataValues } from '@/meme-collaborations/meme-collaboration-credit';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '@/entities/IActivityEvent';
import { AttachmentEntity, DropAttachmentEntity } from '@/entities/IAttachment';
import {
  DropEntity,
  DropMediaEntity,
  DropGroupMentionEntity,
  DropMentionedWaveEntity,
  DropMentionEntity,
  DropMetadataEntity,
  DropReferencedNftEntity,
  DropType
} from '@/entities/IDrop';
import { NftLinkEntity } from '@/entities/INftLink';
import { identitiesDb, IdentitiesDb } from '@/identities/identities.db';
import { RequestContext } from '@/request.context';
import { Logger } from '@/logging';
import { collections } from '@/collections';
import { enums } from '@/enums';
import { env } from '@/env';
import { numbers } from '@/numbers';
import { DropReplyPreview, dropsDb, DropsDb } from '@/drops/drops.db';
import {
  EntryChainIdLookup,
  findEntryChainIds
} from '@/api/drops/drop-entry-chain-ids';
import { chainIdOutputs } from '@/chain-ids/chain-id-output';
import { dropNftLinksDb, DropNftLinksDb } from '@/drops/drop-nft-links.db';
import { attachmentsDb, AttachmentsDb } from '@/attachments/attachments.db';
import { mapAttachmentToApiAttachment } from '@/api/attachments/attachments.mappers';
import { ApiAttachment } from '@/api/generated/models/ApiAttachment';
import { ApiDropGroupMention } from '@/api/generated/models/ApiDropGroupMention';
import { ApiDropMainType } from '@/api/generated/models/ApiDropMainType';
import { ApiDropMentionedUser } from '@/api/generated/models/ApiDropMentionedUser';
import { ApiDropMetadataV2 } from '@/api/generated/models/ApiDropMetadataV2';
import { ApiDropNftLink } from '@/api/generated/models/ApiDropNftLink';
import { ApiDropReactionCounter } from '@/api/generated/models/ApiDropReactionCounter';
import { ApiDropReferencedNFT } from '@/api/generated/models/ApiDropReferencedNFT';
import { ApiDropV2 } from '@/api/generated/models/ApiDropV2';
import { ApiIdentityOverview } from '@/api/generated/models/ApiIdentityOverview';
import { ApiDropV2ContextProfileContext } from '@/api/generated/models/ApiDropV2ContextProfileContext';
import { ApiDropModerationStatus } from '@/api/generated/models/ApiDropModerationStatus';
import { ApiIdentityWaveParticipation } from '@/api/generated/models/ApiIdentityWaveParticipation';
import { ApiMentionedWaveV2 } from '@/api/generated/models/ApiMentionedWaveV2';
import { ApiReplyToDropV2 } from '@/api/generated/models/ApiReplyToDropV2';
import { ApiSubmissionDropContext } from '@/api/generated/models/ApiSubmissionDropContext';
import { ApiSubmissionDropStatus } from '@/api/generated/models/ApiSubmissionDropStatus';
import { ApiSubmissionDropVoting } from '@/api/generated/models/ApiSubmissionDropVoting';
import { ApiSubmissionDropVotingContextProfileContext } from '@/api/generated/models/ApiSubmissionDropVotingContextProfileContext';
import {
  identityFetcher,
  IdentityFetcher
} from '@/api/identities/identity.fetcher';
import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '@/api/identity-subscriptions/identity-subscriptions.db';
import {
  getGroupsUserIsEligibleForReadContext,
  getWaveReadContextProfileId
} from '@/api/waves/wave-access.helpers';
import {
  userGroupsService,
  UserGroupsService
} from '@/api/community-members/user-groups.service';
import {
  wavesApiDb,
  WavesApiDb,
  WaveMentionOverview
} from '@/api/waves/waves.api.db';
import {
  directMessageWaveDisplayService,
  DirectMessageWaveDisplayService,
  resolveWavePictureOverride
} from '@/api/waves/direct-message-wave-display.service';
import {
  DropReactionCountersResult,
  reactionsDb,
  ReactionsDb
} from '@/api/drops/reactions.db';
import {
  dropBookmarksDb,
  DropBookmarksDb
} from '@/api/drops/drop-bookmarks.db';
import {
  DropSubmissionVotingSummary,
  dropVotingDb,
  DropVotingDb
} from '@/api/drops/drop-voting.db';
import {
  dropVotingService,
  DropVotingService
} from '@/api/drops/drop-voting.service';
import {
  dropPollsDb,
  DropPollsDb,
  DropPollWithOptions
} from '@/api/drops/drop-polls.db';
import { mapDropPollToApi } from '@/api/drops/drop-polls.mappers';
import { withPollsClosedAtMove } from '@/waves-freeze/waves-moved-polls';
import { nftLinksDb, NftLinksDb } from '@/nft-links/nft-links.db';
import { mapNftLinkEntityToApiLink } from '@/nft-links/nft-link-api.mapper';
import {
  nftLinkResolvingService,
  NftLinkResolvingService
} from '@/nft-links/nft-link-resolving.service';
import {
  memeCardDropMappingsDb,
  MemeCardDropMappingsDb
} from '@/minting-claims/meme-card-drop-mappings.db';
import {
  contentModerationDb,
  ContentModerationDb,
  ContentModerationPresentation
} from '@/content-moderation/content-moderation.db';
import { DropModerationStatus } from '@/entities/IContentModeration';
import {
  deviceSigningDb,
  DeviceSigningDb
} from '@/api/device-signing/device-signing.db';

type VoteRangeByDropId = Record<
  string,
  { min: number; max: number; current: number }
>;

const PRIORITY_METADATA_ADDITIONAL_MEDIA_KEY = 'additional_media';

export interface ApiDropMapperOptions {
  readonly groupIdsUserIsEligibleFor?: string[];
  readonly includeLargestVote?: boolean;
  readonly includeWaveWideReplyRoots?: boolean;
  /** Native competition readers supply their own scoped voting summary. */
  readonly includeSubmissionVoting?: boolean;
}

export class ApiDropMapper {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly identityFetcher: IdentityFetcher,
    private readonly identitiesDb: IdentitiesDb,
    private readonly dropsDb: DropsDb,
    private readonly attachmentsDb: AttachmentsDb,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly wavesApiDb: WavesApiDb,
    private readonly directMessageWaveDisplayService: DirectMessageWaveDisplayService,
    private readonly reactionsDb: ReactionsDb,
    private readonly dropBookmarksDb: DropBookmarksDb,
    private readonly dropVotingDb: DropVotingDb,
    private readonly dropVotingService: DropVotingService,
    private readonly dropPollsDb: DropPollsDb,
    private readonly dropNftLinksDb: DropNftLinksDb,
    private readonly nftLinksDb: NftLinksDb,
    private readonly nftLinkResolvingService: NftLinkResolvingService,
    private readonly memeCardDropMappingsDb: MemeCardDropMappingsDb,
    private readonly getMainStageWaveId: () => string | null,
    private readonly moderationDb: ContentModerationDb = contentModerationDb,
    private readonly authorSignaturesDb: Pick<
      DeviceSigningDb,
      'findAuthorSignedDropIds'
    > = deviceSigningDb,
    private readonly entryChainIds: EntryChainIdLookup = chainIdOutputs
  ) {}

  public async mapDrops(
    dropEntities: DropEntity[],
    ctx: RequestContext,
    options: ApiDropMapperOptions = {}
  ): Promise<Record<string, ApiDropV2>> {
    const timerKey = `${this.constructor.name}->mapDrops`;
    ctx.timer?.start(timerKey);
    try {
      const entities = collections.distinctBy(dropEntities, (drop) => drop.id);
      if (!entities.length) {
        return {};
      }
      const dropIds = entities.map((drop) => drop.id);
      const bookmarkProfileId =
        ctx.authenticationContext?.getLoggedInUsersProfileId();
      const contextProfileId = getWaveReadContextProfileId(
        ctx.authenticationContext
      );
      const authorIds = collections.distinct(
        entities.map((drop) => drop.author_id)
      );
      const replyDropIds = collections.distinct(
        entities
          .map((drop) => drop.reply_to_drop_id)
          .filter((id): id is string => !!id)
      );
      const hiddenDropIds = await competitionAnonymityService.hiddenDropIds(
        [...dropIds, ...replyDropIds],
        ctx
      );
      const submissionEntities = entities.filter(
        (drop) =>
          options.includeSubmissionVoting !== false &&
          this.isSubmissionDrop(drop)
      );
      const submissionDropIds = submissionEntities.map((drop) => drop.id);
      const participatoryDropEntities = submissionEntities.filter(
        (drop) => drop.drop_type === DropType.PARTICIPATORY
      );
      const winnerDropIds = submissionEntities
        .filter((drop) => drop.drop_type === DropType.WINNER)
        .map((drop) => drop.id);
      const mainStageWaveId = this.getMainStageWaveId();
      const mainStageWinnerDropIds = mainStageWaveId
        ? submissionEntities
            .filter(
              (drop) =>
                drop.drop_type === DropType.WINNER &&
                drop.wave_id === mainStageWaveId
            )
            .map((drop) => drop.id)
        : [];
      // mapDrops only enriches entities that its caller has already authorized
      // for this response. These flags are display metadata, never access
      // control; the lazy full-entry endpoint performs its own wave check.
      const visibleCompetitionDropContexts = mainStageWaveId
        ? entities.filter((drop) => drop.wave_id !== mainStageWaveId)
        : entities;
      const moderationPresentationsPromise = this.dropsDb
        .getDropsByIds(replyDropIds, ctx.connection)
        .then((replyEntities) =>
          this.moderationDb.getPresentations(
            [...entities, ...replyEntities],
            contextProfileId,
            ctx.connection
          )
        );

      const dropAttachmentsPromise =
        this.attachmentsDb.getDropPartOneAttachments(dropIds, ctx);
      const attachmentsByIdPromise = dropAttachmentsPromise.then(
        (dropAttachments) =>
          this.findAttachmentsByDropAttachments(dropAttachments, ctx)
      );
      const mentionsPromise = this.dropsDb.findMentionsByDropIds(
        dropIds,
        ctx.connection
      );
      const mentionedHandlesPromise = mentionsPromise.then((mentions) =>
        this.getMentionedHandles(mentions, ctx)
      );
      const mentionedWavesPromise = this.dropsDb.findMentionedWavesByDropIds(
        dropIds,
        ctx.connection
      );
      const replyPreviewsPromise = this.dropsDb.getReplyPreviewsByDropIds(
        replyDropIds,
        ctx
      );
      // The drops and the drops they reply to: one query for all.
      const entryChainIdsPromise = replyPreviewsPromise.then((previews) =>
        findEntryChainIds(
          [...entities, ...Object.values(previews)],
          ctx,
          this.entryChainIds
        )
      );
      const mentionedWaveOverviewsPromise = mentionedWavesPromise.then(
        (mentionedWaves) =>
          this.getMentionedWaveOverviews(
            {
              mentionedWaves,
              contextProfileId,
              groupIdsUserIsEligibleFor: options.groupIdsUserIsEligibleFor
            },
            ctx
          )
      );

      const [
        authorsById,
        authorWaveParticipationByWave,
        partOnes,
        partOneMedia,
        dropAttachments,
        attachmentsById,
        referencedNfts,
        mentions,
        mentionedHandles,
        mentionedGroups,
        mentionedWaves,
        mentionedWaveOverviews,
        nftLinksByDropId,
        submissionDropIdsWithMetadata,
        priorityMetadataRows,
        reactionsByDropId,
        boostsCount,
        boostedDropIds,
        bookmarkedDropIds,
        subscribedActions,
        replyPreviews,
        submissionVotingSummaries,
        votingRanges,
        winningDropsRatingsByVoter,
        pollsByDropId,
        memeCardIdsByDropId,
        moderationPresentations,
        repliesCountByDropId,
        collapsedReplyRoots,
        authorSignedDropIds,
        entryChainIds
      ] = await Promise.all([
        this.identityFetcher.getApiIdentityOverviewsByIds(authorIds, ctx),
        this.dropsDb.findAuthorWaveParticipationByDropContexts(
          visibleCompetitionDropContexts,
          ctx
        ),
        this.dropsDb.getDropPartOnes(dropIds, ctx),
        this.dropsDb.getDropPartOneMedia(dropIds, ctx),
        dropAttachmentsPromise,
        attachmentsByIdPromise,
        this.dropsDb.findReferencedNftsByDropIds(dropIds, ctx.connection),
        mentionsPromise,
        mentionedHandlesPromise,
        this.dropsDb.findDropGroupMentionsByDropIds(dropIds, ctx.connection),
        mentionedWavesPromise,
        mentionedWaveOverviewsPromise,
        this.getNftLinksByDropId(dropIds, ctx),
        submissionDropIds.length
          ? this.dropsDb.findDropIdsWithMetadata(submissionDropIds, ctx)
          : Promise.resolve(new Set<string>()),
        dropIds.length
          ? this.dropsDb.findMetadataByDropIds(dropIds, ctx.connection)
          : Promise.resolve([] as DropMetadataEntity[]),
        this.reactionsDb.getCountersByDropIds(dropIds, contextProfileId, ctx),
        this.dropsDb.countBoostsOfGivenDrops(dropIds, ctx),
        contextProfileId
          ? this.dropsDb.whichOfGivenDropsAreBoostedByIdentity(
              dropIds,
              contextProfileId,
              ctx
            )
          : Promise.resolve(new Set<string>()),
        bookmarkProfileId
          ? this.dropBookmarksDb.findBookmarkedDropIds(
              {
                identity_id: bookmarkProfileId,
                drop_ids: dropIds
              },
              ctx.connection
            )
          : Promise.resolve(new Set<string>()),
        contextProfileId
          ? this.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTargets(
              {
                subscriber_id: contextProfileId,
                target_ids: dropIds,
                target_type: ActivityEventTargetType.DROP
              },
              ctx.connection
            )
          : Promise.resolve({} as Record<string, ActivityEventAction[]>),
        replyPreviewsPromise,
        this.submissionVotingSummaries(submissionDropIds, ctx),
        contextProfileId && participatoryDropEntities.length
          ? this.dropVotingService.findCreditLeftForVotingForDrops(
              contextProfileId,
              participatoryDropEntities,
              ctx.connection
            )
          : Promise.resolve({} as VoteRangeByDropId),
        contextProfileId && winnerDropIds.length
          ? this.dropVotingDb.getWinningDropsRatingsByVoter(
              winnerDropIds,
              contextProfileId,
              ctx
            )
          : Promise.resolve({} as Record<string, number>),
        // A poll still open at the freeze in a moved wave shows closed then.
        this.dropPollsDb
          .findPollsByDropIds(dropIds, ctx)
          .then((polls) => withPollsClosedAtMove(polls, ctx)),
        mainStageWaveId && mainStageWinnerDropIds.length
          ? this.memeCardDropMappingsDb.findMemeCardIdsByDropIds(
              mainStageWinnerDropIds,
              mainStageWaveId,
              ctx
            )
          : Promise.resolve({} as Record<string, number>),
        moderationPresentationsPromise,
        this.dropsDb.countCollapsedRepliesOfGivenDrops(dropIds, ctx),
        this.dropsDb.findCollapsedReplyRoots(
          entities
            .filter((drop) => drop.reply_to_drop_id)
            .map((drop) => drop.id),
          ctx,
          options.includeWaveWideReplyRoots
        ),
        this.authorSignaturesDb.findAuthorSignedDropIds(dropIds, ctx),
        entryChainIdsPromise
      ]);

      const referencedNftsByDropId = this.groupByDropId(referencedNfts);
      const mentionsByDropId = this.groupByDropId(mentions);
      const mentionedGroupsByDropId =
        this.mapMentionedGroupsByDropId(mentionedGroups);
      const mentionedWavesByDropId = this.groupByDropId(mentionedWaves);
      const priorityMetadataByDropId =
        this.mapPriorityMetadataByDropId(priorityMetadataRows);

      const collaboratorsByDropId = await memeCollaborationsDb.acceptedByDrops(
        dropIds,
        ctx
      );
      const collaborationPresentation =
        await memeCollaborationsDb.presentationByDrops(
          dropIds,
          ctx,
          collaboratorsByDropId
        );
      const dropsById = entities.reduce(
        (acc, drop) => {
          const participation = authorWaveParticipationByWave[drop.wave_id]?.[
            drop.author_id
          ] ?? {
            is_participant: false,
            is_winner: false
          };
          const waveParticipation: ApiIdentityWaveParticipation = {
            is_participant: participation.is_participant,
            is_winner: participation.is_winner
          };
          const author = authorsById[drop.author_id];
          acc[drop.id] = this.mapDrop({
            drop,
            entryChainIds,
            author:
              mainStageWaveId && drop.wave_id === mainStageWaveId
                ? author
                : { ...author, wave_participation: waveParticipation },
            partOne: partOnes[drop.id],
            partOneMedia: partOneMedia[drop.id] ?? [],
            dropAttachments: dropAttachments[drop.id] ?? [],
            attachmentsById,
            referencedNfts: referencedNftsByDropId[drop.id] ?? [],
            mentions: mentionsByDropId[drop.id] ?? [],
            mentionedHandles,
            mentionedGroups: mentionedGroupsByDropId[drop.id] ?? [],
            mentionedWaves: mentionedWavesByDropId[drop.id] ?? [],
            mentionedWaveOverviews,
            nftLinks: nftLinksByDropId[drop.id] ?? [],
            priorityMetadata: priorityMetadataByDropId[drop.id] ?? [],
            hasMetadata: submissionDropIdsWithMetadata.has(drop.id),
            reactions: reactionsByDropId.get(drop.id),
            boosts: boostsCount[drop.id] ?? 0,
            repliesCount: repliesCountByDropId[drop.id],
            collapsedReplyThread: collapsedReplyRoots[drop.id],
            authorSigned: authorSignedDropIds.has(drop.id),
            boosted: boostedDropIds.has(drop.id),
            bookmarked: bookmarkedDropIds.has(drop.id),
            subscribed: (subscribedActions[drop.id] ?? []).length > 0,
            replyPreview: drop.reply_to_drop_id
              ? replyPreviews[drop.reply_to_drop_id]
              : undefined,
            submissionVotingSummary: submissionVotingSummaries[drop.id],
            votingRanges,
            winningDropsRatingsByVoter,
            poll: pollsByDropId[drop.id],
            memeCardId: memeCardIdsByDropId[drop.id],
            contextProfileId,
            moderationPresentation: this.getModerationPresentation(
              moderationPresentations,
              drop.id
            ),
            replyModerationPresentation: drop.reply_to_drop_id
              ? this.getModerationPresentation(
                  moderationPresentations,
                  drop.reply_to_drop_id
                )
              : undefined
          });
          const anonymous = hiddenDropIds.has(drop.id);
          if (anonymous) {
            acc[drop.id].author = anonymousCompetitionAuthor(
              acc[drop.id].author,
              drop.id
            );
            // Signed events name the author's wallet.
            acc[drop.id].is_author_signed = false;
            // So does the entry on the chain.
            acc[drop.id].chain_id = null;
          }
          const reply = acc[drop.id].reply_to_drop;
          if (reply && hiddenDropIds.has(reply.id)) {
            reply.chain_id = null;
            if (reply.author) {
              reply.author = { handle: 'Anonymous', is_anonymous: true };
            }
          }
          acc[drop.id].collaborators = anonymous
            ? []
            : (collaboratorsByDropId[drop.id] ?? []);
          const presentation = collaborationPresentation[drop.id];
          if (
            !anonymous &&
            presentation &&
            acc[drop.id].moderation?.can_view !== false
          ) {
            acc[drop.id].submission_artist = presentation.submission_artist;
            const creditValues = collaborationMetadataValues(
              presentation.credit
            );
            acc[drop.id].priority_metadata = acc[
              drop.id
            ].priority_metadata?.map((item) => ({
              ...item,
              data_value: creditValues.get(item.data_key) ?? item.data_value
            }));
          }
          return acc;
        },
        {} as Record<string, ApiDropV2>
      );
      if (options.includeLargestVote) {
        await this.enrichLargestVotes(dropsById, authorsById, ctx);
      }
      return dropsById;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  private async enrichLargestVotes(
    dropsById: Record<string, ApiDropV2>,
    knownIdentities: Record<string, ApiIdentityOverview>,
    ctx: RequestContext
  ): Promise<void> {
    // Only mapped, visible submissions are eligible. SQL also checks RANK.
    const dropIds = Object.values(dropsById)
      .filter(
        (drop) =>
          drop.submission_context?.status === ApiSubmissionDropStatus.Active
      )
      .map((drop) => drop.id);
    if (!dropIds.length) {
      return;
    }
    try {
      const rows = await this.dropVotingDb.getLargestDropVotes(dropIds, ctx);
      const missingIdentityIds = collections.distinct(
        rows.map((row) => row.voter_id).filter((id) => !knownIdentities[id])
      );
      const identities = {
        ...knownIdentities,
        ...(missingIdentityIds.length
          ? await this.identityFetcher.getApiIdentityOverviewsByIds(
              missingIdentityIds,
              ctx
            )
          : {})
      };
      for (const row of rows) {
        const voting = dropsById[row.drop_id]?.submission_context?.voting;
        const voter = identities[row.voter_id];
        if (
          !voting ||
          !voter ||
          !Number.isSafeInteger(row.vote) ||
          row.vote === 0
        ) {
          continue;
        }
        voting.largest_vote = { voter, vote: row.vote };
      }
    } catch {
      // Optional highlights must not prevent reading the underlying drops.
      this.logger.warn('Drop vote summary unavailable');
    }
  }

  private mapDrop({
    drop,
    entryChainIds,
    author,
    partOne,
    partOneMedia,
    dropAttachments,
    attachmentsById,
    referencedNfts,
    mentions,
    mentionedHandles,
    mentionedGroups,
    mentionedWaves,
    mentionedWaveOverviews,
    nftLinks,
    priorityMetadata,
    hasMetadata,
    reactions,
    boosts,
    repliesCount,
    collapsedReplyThread,
    authorSigned,
    boosted,
    bookmarked,
    subscribed,
    replyPreview,
    submissionVotingSummary,
    votingRanges,
    winningDropsRatingsByVoter,
    poll,
    memeCardId,
    contextProfileId,
    moderationPresentation,
    replyModerationPresentation
  }: {
    drop: DropEntity;
    entryChainIds: ReadonlyMap<string, string>;
    author: ApiDropV2['author'];
    partOne?: { content: string | null };
    partOneMedia: DropMediaEntity[];
    dropAttachments: DropAttachmentEntity[];
    attachmentsById: Record<string, AttachmentEntity>;
    referencedNfts: DropReferencedNftEntity[];
    mentions: DropMentionEntity[];
    mentionedHandles: Record<string, string>;
    mentionedGroups: ApiDropGroupMention[];
    mentionedWaves: DropMentionedWaveEntity[];
    mentionedWaveOverviews: Record<string, WaveMentionOverview>;
    nftLinks: ApiDropNftLink[];
    priorityMetadata: ApiDropMetadataV2[];
    hasMetadata: boolean;
    reactions?: DropReactionCountersResult;
    boosts: number;
    repliesCount?: number;
    collapsedReplyThread?: ApiDropV2['collapsed_reply_thread'];
    authorSigned: boolean;
    boosted: boolean;
    bookmarked: boolean;
    subscribed: boolean;
    replyPreview?: DropReplyPreview;
    submissionVotingSummary?: DropSubmissionVotingSummary;
    votingRanges: VoteRangeByDropId;
    winningDropsRatingsByVoter: Record<string, number>;
    poll?: DropPollWithOptions;
    memeCardId?: number;
    contextProfileId: string | null;
    moderationPresentation: ContentModerationPresentation;
    replyModerationPresentation?: ContentModerationPresentation;
  }): ApiDropV2 {
    const apiDrop: ApiDropV2 = {
      id: drop.id,
      // The entry on the chain shows its content: only for viewers who may.
      chain_id: moderationPresentation.moderation.can_view
        ? (entryChainIds.get(drop.id) ?? null)
        : null,
      serial_no: drop.serial_no,
      created_at: drop.created_at,
      is_signed: !!drop.signature,
      // Only content the viewer can see may be reported as author signed.
      is_author_signed:
        authorSigned && moderationPresentation.moderation.can_view,
      ...(drop.drop_type === DropType.CHAT &&
      !drop.reply_to_drop_id &&
      drop.collapse_replies !== undefined
        ? { collapse_replies: !!drop.collapse_replies }
        : {}),
      ...(collapsedReplyThread
        ? { collapsed_reply_thread: collapsedReplyThread }
        : {}),
      hide_link_preview: drop.hide_link_preview ?? false,
      parts_count: drop.parts_count,
      author,
      drop_type: this.mapDropType(drop.drop_type),
      boosts,
      viewer_context: moderationPresentation.viewer,
      moderation: {
        status: moderationPresentation.moderation
          .status as unknown as ApiDropModerationStatus,
        can_view: moderationPresentation.moderation.can_view
      }
    };
    const updatedAt = numbers.parseIntOrNull(drop.updated_at);
    apiDrop.editable_until = getDropEditableUntil({
      createdAt: drop.created_at,
      updatedAt
    });
    if (updatedAt !== null) {
      apiDrop.updated_at = updatedAt;
    }
    if (drop.reply_to_drop_id) {
      apiDrop.reply_to_drop = this.mapReplyToDrop(
        drop.reply_to_drop_id,
        entryChainIds.get(drop.reply_to_drop_id) ?? null,
        replyPreview,
        replyModerationPresentation
      );
    }
    if (repliesCount) {
      apiDrop.replies_count = repliesCount;
    }
    if (!moderationPresentation.moderation.can_view) {
      return apiDrop;
    }
    if (drop.title !== null) {
      apiDrop.title = drop.title;
    }
    if (partOne?.content !== null && partOne?.content !== undefined) {
      apiDrop.content = partOne.content;
    }
    const media = partOneMedia.map(mapDropMedia);
    if (media.length) {
      apiDrop.media = media;
    }
    const attachments = this.mapAttachments(dropAttachments, attachmentsById);
    if (attachments.length) {
      apiDrop.attachments = attachments;
    }
    const apiReferencedNfts = referencedNfts.map<ApiDropReferencedNFT>(
      (it) => ({
        contract: it.contract,
        token: it.token,
        name: it.name
      })
    );
    if (apiReferencedNfts.length) {
      apiDrop.referenced_nfts = apiReferencedNfts;
    }
    const apiMentions = mentions.map<ApiDropMentionedUser>((mention) => {
      const apiMention: ApiDropMentionedUser = {
        mentioned_profile_id: mention.mentioned_profile_id,
        handle_in_content: mention.handle_in_content
      };
      const currentHandle = mentionedHandles[mention.mentioned_profile_id];
      if (currentHandle !== undefined) {
        apiMention.current_handle = currentHandle;
      }
      return apiMention;
    });
    if (apiMentions.length) {
      apiDrop.mentioned_users = apiMentions;
    }
    if (mentionedGroups.length) {
      // This represents global tokens in the current rendered content. It is
      // not notification-delivery history and can therefore change on edit.
      apiDrop.mentioned_groups = mentionedGroups;
    }
    const apiMentionedWaves = mentionedWaves.map<ApiMentionedWaveV2>(
      (mention) => {
        const apiMentionedWave: ApiMentionedWaveV2 = {
          id: mention.wave_id,
          in_content: mention.wave_name_in_content
        };
        const overview = mentionedWaveOverviews[mention.wave_id];
        if (overview) {
          apiMentionedWave.name = overview.name;
          if (overview.picture !== null) {
            apiMentionedWave.pfp = overview.picture;
          }
        }
        return apiMentionedWave;
      }
    );
    if (apiMentionedWaves.length) {
      apiDrop.mentioned_waves = apiMentionedWaves;
    }
    if (nftLinks.length) {
      apiDrop.nft_links = nftLinks;
    }
    if (priorityMetadata.length) {
      apiDrop.priority_metadata = priorityMetadata;
    }
    const reactionCounters = (reactions?.reactions ?? []).map(
      (reaction): ApiDropReactionCounter => ({
        reaction: reaction.reaction,
        count: reaction.count
      })
    );
    if (reactionCounters.length) {
      apiDrop.reactions = reactionCounters;
    }
    if (submissionVotingSummary) {
      apiDrop.submission_context = this.mapSubmissionContext({
        drop,
        votingSummary: submissionVotingSummary,
        votingRanges,
        winningDropsRatingsByVoter,
        contextProfileId,
        hasMetadata,
        memeCardId
      });
    }
    if (poll) {
      apiDrop.poll = mapDropPollToApi(poll);
    }
    if (contextProfileId) {
      const context: ApiDropV2ContextProfileContext = {
        boosted,
        bookmarked,
        subscribed
      };
      if (reactions?.context_profile_reaction !== undefined) {
        context.reaction = reactions.context_profile_reaction;
      }
      apiDrop.context_profile_context = context;
    }
    return apiDrop;
  }

  private mapReplyToDrop(
    dropId: string,
    chainId: string | null,
    replyPreview?: DropReplyPreview,
    presentation?: ContentModerationPresentation
  ): ApiReplyToDropV2 {
    const resolvedPresentation =
      presentation ?? this.getDefaultModerationPresentation();
    const apiReply: ApiReplyToDropV2 = {
      id: dropId,
      chain_id: resolvedPresentation.moderation.can_view ? chainId : null,
      viewer_context: resolvedPresentation.viewer,
      moderation: {
        status: resolvedPresentation.moderation
          .status as unknown as ApiDropModerationStatus,
        can_view: resolvedPresentation.moderation.can_view
      }
    };
    if (!replyPreview) {
      return apiReply;
    }
    apiReply.serial_no = Number(replyPreview.serial_no);
    if (!resolvedPresentation.moderation.can_view) {
      return apiReply;
    }
    if (replyPreview.content !== null) {
      apiReply.content = replyPreview.content;
    }
    if (replyPreview.author_handle !== null) {
      apiReply.author = {
        handle: replyPreview.author_handle,
        ...(replyPreview.author_pfp !== null
          ? { pfp: replyPreview.author_pfp }
          : {})
      };
    }
    return apiReply;
  }

  private mapSubmissionContext({
    drop,
    votingSummary,
    votingRanges,
    winningDropsRatingsByVoter,
    contextProfileId,
    hasMetadata,
    memeCardId
  }: {
    drop: DropEntity;
    votingSummary: DropSubmissionVotingSummary;
    votingRanges: VoteRangeByDropId;
    winningDropsRatingsByVoter: Record<string, number>;
    contextProfileId: string | null;
    hasMetadata: boolean;
    memeCardId?: number;
  }): ApiSubmissionDropContext {
    const voting: ApiSubmissionDropVoting = {
      is_open: votingSummary.is_open,
      total_votes_given: votingSummary.total_votes_given,
      current_calculated_vote: votingSummary.current_calculated_vote,
      predicted_final_vote: votingSummary.predicted_final_vote,
      voters_count: votingSummary.voters_count,
      voters_count_available: votingSummary.voters_count_available,
      place: votingSummary.place
    };
    if (contextProfileId) {
      voting.context_profile_context = this.mapSubmissionVotingContext({
        drop,
        votingSummary,
        votingRanges,
        winningDropsRatingsByVoter
      });
    }
    const submissionContext: ApiSubmissionDropContext = {
      status:
        drop.drop_type === DropType.WINNER
          ? ApiSubmissionDropStatus.Winner
          : ApiSubmissionDropStatus.Active,
      voting,
      has_metadata: hasMetadata
    };
    if (drop.is_additional_action_promised !== null) {
      submissionContext.is_additional_action_promised =
        drop.is_additional_action_promised;
    }
    if (votingSummary.over_threshold_since_ms !== null) {
      submissionContext.over_threshold_since_ms =
        votingSummary.over_threshold_since_ms;
    }
    if (votingSummary.won_at !== null) {
      submissionContext.won_at = votingSummary.won_at;
    }
    if (drop.drop_type === DropType.WINNER && memeCardId !== undefined) {
      submissionContext.meme_card_id = memeCardId;
    }
    return submissionContext;
  }

  private mapSubmissionVotingContext({
    drop,
    votingSummary,
    votingRanges,
    winningDropsRatingsByVoter
  }: {
    drop: DropEntity;
    votingSummary: DropSubmissionVotingSummary;
    votingRanges: VoteRangeByDropId;
    winningDropsRatingsByVoter: Record<string, number>;
  }): ApiSubmissionDropVotingContextProfileContext {
    if (drop.drop_type === DropType.WINNER) {
      const current = winningDropsRatingsByVoter[drop.id] ?? 0;
      return {
        can_vote: false,
        min: current,
        max: current,
        current
      };
    }
    const votingRange = votingRanges[drop.id];
    let min = votingRange?.min ?? 0;
    if (votingSummary.forbid_negative_votes && min < 0) {
      min = 0;
    }
    const current = votingRange?.current ?? 0;
    const max = votingRange?.max ?? 0;
    return {
      can_vote: votingSummary.is_open && (min !== current || max !== current),
      min,
      max,
      current
    };
  }

  private mapAttachments(
    dropAttachments: DropAttachmentEntity[],
    attachmentsById: Record<string, AttachmentEntity>
  ): ApiAttachment[] {
    return dropAttachments
      .map((dropAttachment) => attachmentsById[dropAttachment.attachment_id])
      .filter((attachment): attachment is AttachmentEntity => !!attachment)
      .map((attachment) => {
        const apiAttachment = mapAttachmentToApiAttachment(attachment);
        if (apiAttachment.url === null) {
          delete apiAttachment.url;
        }
        if (apiAttachment.error_reason === null) {
          delete apiAttachment.error_reason;
        }
        return apiAttachment;
      });
  }

  private async findAttachmentsByDropAttachments(
    dropAttachmentsByDropId: Record<string, DropAttachmentEntity[]>,
    ctx: RequestContext
  ): Promise<Record<string, AttachmentEntity>> {
    const attachmentIds = collections.distinct(
      Object.values(dropAttachmentsByDropId)
        .flat()
        .map((attachment) => attachment.attachment_id)
    );
    return attachmentIds.length
      ? this.attachmentsDb.findAttachmentsByIds(attachmentIds, ctx.connection)
      : {};
  }

  private async getMentionedHandles(
    mentions: DropMentionEntity[],
    ctx: RequestContext
  ): Promise<Record<string, string>> {
    const mentionedProfileIds = collections.distinct(
      mentions.map((mention) => mention.mentioned_profile_id)
    );
    return this.identitiesDb.findProfileHandlesByIds(mentionedProfileIds, ctx);
  }

  private async getMentionedWaveOverviews(
    {
      mentionedWaves,
      contextProfileId,
      groupIdsUserIsEligibleFor
    }: {
      readonly mentionedWaves: DropMentionedWaveEntity[];
      readonly contextProfileId: string | null;
      readonly groupIdsUserIsEligibleFor?: string[];
    },
    ctx: RequestContext
  ): Promise<Record<string, WaveMentionOverview>> {
    const mentionedWaveIds = collections.distinct(
      mentionedWaves.map((mention) => mention.wave_id)
    );
    if (!mentionedWaveIds.length) {
      return {};
    }
    const eligibleGroupIds =
      groupIdsUserIsEligibleFor ??
      (await getGroupsUserIsEligibleForReadContext(
        this.userGroupsService,
        ctx
      ));
    const waveOverviewsById =
      await this.wavesApiDb.findWaveMentionOverviewsByIds(
        mentionedWaveIds,
        eligibleGroupIds,
        ctx
      );
    const waveOverviews = Object.values(waveOverviewsById);
    if (!waveOverviews.length) {
      return {};
    }
    const displayByWaveId =
      await this.directMessageWaveDisplayService.resolveWaveDisplayByWaveIdForContext(
        {
          waveEntities: waveOverviews,
          contextProfileId
        },
        ctx.connection
      );
    return waveOverviews.reduce(
      (acc, waveOverview) => {
        acc[waveOverview.id] = {
          ...waveOverview,
          name: displayByWaveId[waveOverview.id]?.name ?? waveOverview.name,
          picture: resolveWavePictureOverride(
            waveOverview.picture,
            displayByWaveId[waveOverview.id]
          )
        };
        return acc;
      },
      {} as Record<string, WaveMentionOverview>
    );
  }

  private async getNftLinksByDropId(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, ApiDropNftLink[]>> {
    const dropNftLinks = await this.dropNftLinksDb.findByDropIds(
      dropIds,
      ctx.connection
    );
    const canonicalIds = collections.distinct(
      dropNftLinks.map((link) => link.canonical_id)
    );
    const resolvedNftLinksByCanonicalId = (
      await this.nftLinksDb.findByCanonicalIds(canonicalIds, ctx)
    ).reduce(
      (acc, link) => {
        acc[link.canonical_id] = link;
        return acc;
      },
      {} as Record<string, NftLinkEntity>
    );
    const linksByDropId = dropNftLinks.reduce(
      (acc, link) => {
        const links = acc[link.drop_id] ?? [];
        const resolvedLink = resolvedNftLinksByCanonicalId[link.canonical_id];
        links.push({
          url_in_text: link.url_in_text,
          data: resolvedLink ? mapNftLinkEntityToApiLink(resolvedLink) : null
        });
        acc[link.drop_id] = links;
        return acc;
      },
      {} as Record<string, ApiDropNftLink[]>
    );
    if (!ctx.connection && dropNftLinks.length) {
      void this.nftLinkResolvingService
        .refreshStaleTrackingForUrls(
          dropNftLinks.map((link) => link.url_in_text),
          { connection: ctx.connection }
        )
        .catch(() => undefined);
    }
    return linksByDropId;
  }

  private groupByDropId<T extends { drop_id: string }>(
    rows: T[]
  ): Record<string, T[]> {
    return rows.reduce(
      (acc, row) => {
        const items = acc[row.drop_id] ?? [];
        items.push(row);
        acc[row.drop_id] = items;
        return acc;
      },
      {} as Record<string, T[]>
    );
  }

  private mapMentionedGroupsByDropId(
    mentionedGroups: DropGroupMentionEntity[]
  ): Record<string, ApiDropGroupMention[]> {
    return mentionedGroups.reduce(
      (acc, mention) => {
        const groups = acc[mention.drop_id] ?? [];
        groups.push(
          enums.resolveOrThrow(ApiDropGroupMention, mention.mentioned_group)
        );
        acc[mention.drop_id] = groups;
        return acc;
      },
      {} as Record<string, ApiDropGroupMention[]>
    );
  }

  private mapPriorityMetadataByDropId(
    metadata: DropMetadataEntity[]
  ): Record<string, ApiDropMetadataV2[]> {
    return metadata.reduce(
      (acc, item) => {
        if (
          item.data_key !== PRIORITY_METADATA_ADDITIONAL_MEDIA_KEY ||
          item.data_value.trim().length === 0
        ) {
          return acc;
        }
        const items = acc[item.drop_id] ?? [];
        items.push({
          data_key: item.data_key,
          data_value: item.data_value
        });
        acc[item.drop_id] = items;
        return acc;
      },
      {} as Record<string, ApiDropMetadataV2[]>
    );
  }

  private mapDropType(dropType: DropType): ApiDropMainType {
    return dropType === DropType.CHAT
      ? ApiDropMainType.Chat
      : ApiDropMainType.Submission;
  }

  private getModerationPresentation(
    presentations: Record<string, ContentModerationPresentation>,
    dropId: string
  ): ContentModerationPresentation {
    return presentations[dropId] ?? this.getDefaultModerationPresentation();
  }

  private getDefaultModerationPresentation(): ContentModerationPresentation {
    return {
      viewer: { author_blocked: false, drop_hidden: false },
      moderation: { status: DropModerationStatus.VISIBLE, can_view: true }
    };
  }

  private submissionVotingSummaries(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, DropSubmissionVotingSummary>> {
    return dropIds.length
      ? this.dropVotingDb.getDropV2SubmissionVotingSummaries(dropIds, ctx)
      : Promise.resolve({});
  }

  private isSubmissionDrop(drop: DropEntity): boolean {
    return (
      drop.drop_type === DropType.PARTICIPATORY ||
      drop.drop_type === DropType.WINNER
    );
  }
}

export const apiDropMapper = new ApiDropMapper(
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
  () => env.getStringOrNull('MAIN_STAGE_WAVE_ID'),
  contentModerationDb
);
