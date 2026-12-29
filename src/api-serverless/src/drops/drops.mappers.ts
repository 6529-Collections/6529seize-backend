import { mapDropMedia } from '@/api/drops/drop-media.mapper';
import { wavesScopeService } from '@/waves-scope/waves-scope.service';
import {
  chainIdOutputs,
  toChainIdsForOutput
} from '@/chain-ids/chain-id-output';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import {
  EntryChainIdLookup,
  findEntryChainIds
} from '@/api/drops/drop-entry-chain-ids';
import {
  anonymousCompetitionAuthor,
  competitionAnonymityService
} from '@/competitions/competition-anonymity';
import { applyCollaborationPresentation } from '@/meme-collaborations/meme-collaboration-presentation';
import {
  DropEntity,
  DropMediaEntity,
  DropMentionedWaveEntity,
  DropMentionEntity,
  DropMetadataEntity,
  DropPartEntity,
  DropReferencedNftEntity,
  DropType
} from '../../../entities/IDrop';
import { ConnectionWrapper } from '../../../sql-executor';
import { getDropEditableUntil } from '@/drops/drop-editability';
import { ApiDrop } from '../generated/models/ApiDrop';
import { ApiProfileMin } from '../generated/models/ApiProfileMin';
import { ApiDropPart } from '../generated/models/ApiDropPart';
import { ApiDropReferencedNFT } from '../generated/models/ApiDropReferencedNFT';
import { ApiDropMentionedUser } from '../generated/models/ApiDropMentionedUser';
import { ApiMentionedWave } from '../generated/models/ApiMentionedWave';
import { ApiDropMetadataResponse } from '../generated/models/ApiDropMetadataResponse';
import { ApiDropRater } from '../generated/models/ApiDropRater';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '../../../entities/IActivityEvent';
import { ApiDropSubscriptionTargetAction } from '../generated/models/ApiDropSubscriptionTargetAction';
import {
  userGroupsService,
  UserGroupsService
} from '../community-members/user-groups.service';
import { dropsDb, DropsDb } from '../../../drops/drops.db';
import { wavesApiDb, WavesApiDb } from '../waves/waves.api.db';
import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '../identity-subscriptions/identity-subscriptions.db';
import { ApiDropWithoutWave } from '../generated/models/ApiDropWithoutWave';
import { RequestContext } from '../../../request.context';
import { Timer } from '../../../time';
import { AuthenticationContext } from '../../../auth-context';
import { ApiWaveMin } from '../generated/models/ApiWaveMin';
import { DeletedDropEntity } from '../../../entities/IDeletedDrop';
import { ApiCreateDropRequest } from '../generated/models/ApiCreateDropRequest';
import { ApiUpdateDropRequest } from '../generated/models/ApiUpdateDropRequest';
import {
  CreateOrUpdateDropModel,
  DropPartIdentifierModel
} from '../../../drops/create-or-update-drop.model';
import { ApiDropType } from '../generated/models/ApiDropType';
import { ApiDropGroupMention } from '../generated/models/ApiDropGroupMention';
import { dropVotingService, DropVotingService } from './drop-voting.service';
import { dropVotingDb, DropVotingDb, DropTally } from './drop-voting.db';
import { WaveDecisionWinnerDropWithSaleEntity } from '@/entities/IWaveDecision';
import { ApiDropWinningContext } from '../generated/models/ApiDropWinningContext';
import { ApiWaveOutcomeType } from '../generated/models/ApiWaveOutcomeType';
import { ApiWaveOutcomeSubType } from '../generated/models/ApiWaveOutcomeSubType';
import { ApiWaveOutcomeCredit } from '../generated/models/ApiWaveOutcomeCredit';
import { WinnerDropVoterVoteEntity } from '../../../entities/IWinnerDropVoterVote';
import { ApiDropContextProfileContext } from '../generated/models/ApiDropContextProfileContext';
import { ApiDropResolvedIdentityProfile } from '../generated/models/ApiDropResolvedIdentityProfile';
import { ApiProfileClassification } from '../generated/models/ApiProfileClassification';
import {
  identityFetcher,
  IdentityFetcher
} from '../identities/identity.fetcher';
import { enums } from '../../../enums';
import { numbers } from '../../../numbers';
import { collections } from '../../../collections';
import { DropReactionsResult, reactionsDb, ReactionsDb } from './reactions.db';
import { dropBookmarksDb, DropBookmarksDb } from './drop-bookmarks.db';
import { CurationsDb, curationsDb } from '@/api/curations/curations.db';
import { ApiDropNftLink } from '@/api/generated/models/ApiDropNftLink';
import { dropNftLinksDb, DropNftLinksDb } from '@/drops/drop-nft-links.db';
import { nftLinksDb, NftLinksDb } from '@/nft-links/nft-links.db';
import { NftLinkEntity } from '@/entities/INftLink';
import { mapNftLinkEntityToApiLink } from '@/nft-links/nft-link-api.mapper';
import {
  nftLinkResolvingService,
  NftLinkResolvingService
} from '@/nft-links/nft-link-resolving.service';
import { directMessageWaveDisplayService } from '@/api/waves/direct-message-wave-display.service';
import { getWaveReadContextProfileId } from '@/api/waves/wave-access.helpers';
import {
  getWaveMinPermissionMask,
  mapWaveToApiWaveMin
} from '@/api/waves/wave-min.helpers';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { DropGroupMention } from '@/entities/IWaveGroupNotificationSubscription';
import { AttachmentEntity, DropAttachmentEntity } from '@/entities/IAttachment';
import { attachmentsDb, AttachmentsDb } from '@/attachments/attachments.db';
import { ApiAttachment } from '@/api/generated/models/ApiAttachment';
import { mapAttachmentToApiAttachment } from '@/api/attachments/attachments.mappers';
import { ApiDropAttachmentReference } from '@/api/generated/models/ApiDropAttachmentReference';
import {
  dropPollsDb,
  DropPollsDb,
  DropPollWithOptions
} from '@/api/drops/drop-polls.db';
import { mapDropPollToApi } from '@/api/drops/drop-polls.mappers';
import { withPollsClosedAtMove } from '@/waves-freeze/waves-moved-polls';
import {
  contentModerationDb,
  ContentModerationDb,
  ContentModerationPresentation
} from '@/content-moderation/content-moderation.db';
import { DropModerationStatus } from '@/entities/IContentModeration';
import { ApiDropModerationStatus } from '@/api/generated/models/ApiDropModerationStatus';
import {
  deviceSigningDb,
  DeviceSigningDb
} from '@/api/device-signing/device-signing.db';

/**
 * A participatory drop's total and ratings. The board's rates come first;
 * with no board row, the tally's rating for that case (the total, or the
 * vote rows' sum in a time-locked wave).
 */
export function participatoryDropRatings(
  tally: DropTally | undefined,
  weightedRate: { current: number; prediction: number } | undefined
): { realtime_rating: number; rating: number; rating_prediction: number } {
  const unboardedRating = tally?.unboarded_rating ?? 0;
  return {
    realtime_rating: tally?.tally ?? 0,
    rating: weightedRate?.current ?? unboardedRating,
    rating_prediction: weightedRate?.prediction ?? unboardedRating
  };
}

export class DropsMappers {
  constructor(
    private readonly userGroupsService: UserGroupsService,
    private readonly identityFetcher: IdentityFetcher,
    private readonly dropsDb: DropsDb,
    private readonly wavesApiDb: WavesApiDb,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly dropVotingDb: DropVotingDb,
    private readonly dropVotingService: DropVotingService,
    private readonly reactionsDb: ReactionsDb,
    private readonly dropBookmarksDb: DropBookmarksDb,
    private readonly curationsDb: CurationsDb,
    private readonly dropNftLinksDb: DropNftLinksDb,
    private readonly nftLinksDb: NftLinksDb,
    private readonly nftLinkResolvingService: NftLinkResolvingService,
    private readonly attachmentsDb: AttachmentsDb,
    private readonly dropPollsDb: DropPollsDb,
    private readonly moderationDb: ContentModerationDb = contentModerationDb,
    private readonly authorSignaturesDb: Pick<
      DeviceSigningDb,
      'findAuthorSignedDropIds'
    > = deviceSigningDb,
    private readonly entryChainIds: EntryChainIdLookup = chainIdOutputs
  ) {}

  public createDropApiToUseCaseModel({
    request,
    authorId,
    proxyId
  }: {
    request: ApiCreateDropRequest;
    authorId: string;
    proxyId?: string;
  }): CreateOrUpdateDropModel {
    const dropType = request.drop_type
      ? enums.resolveOrThrow(ApiDropType, request.drop_type)
      : ApiDropType.Chat;
    return this.updateDropApiToUseCaseModel({
      request: {
        ...request,
        drop_type: dropType
      },
      authorId,
      proxyId,
      replyTo: request.reply_to ?? null,
      waveId: request.wave_id
    });
  }

  public updateDropApiToUseCaseModel({
    request,
    authorId,
    proxyId,
    replyTo,
    waveId,
    dropId
  }: {
    request: ApiUpdateDropRequest & {
      drop_type: ApiDropType;
      mentioned_groups?: ApiDropGroupMention[];
      collaborator_ids?: string[];
      is_additional_action_promised?: boolean | null;
    };
    waveId: string;
    replyTo: DropPartIdentifierModel | null;
    authorId: string;
    proxyId?: string;
    dropId?: string;
  }): CreateOrUpdateDropModel {
    return {
      collaborator_ids: request.collaborator_ids,
      author_identity: authorId,
      author_id: authorId,
      proxy_identity: proxyId,
      proxy_id: proxyId,
      drop_id: dropId ?? null,
      drop_type: enums.resolveOrThrow(DropType, request.drop_type),
      wave_id: waveId,
      reply_to: replyTo,
      title: request.title ?? null,
      mentioned_waves: (request.mentioned_waves ?? []).map((mentionedWave) => ({
        wave_id: mentionedWave.wave_id,
        wave_name_in_content: mentionedWave.wave_name_in_content
      })),
      parts: request.parts.map((it) => ({
        content: it.content ?? null,
        media: it.media.map((media) => ({
          url: media.url,
          mime_type: media.mime_type
        })),
        attachments: this.toAttachmentReferencesArray(it.attachments).map(
          (attachment) => ({
            attachment_id: attachment.attachment_id
          })
        ),
        quoted_drop: it.quoted_drop
          ? {
              drop_id: it.quoted_drop.drop_id,
              drop_part_id: it.quoted_drop.drop_part_id
            }
          : null
      })),
      // Joi's defaults fill a missing referenced_nfts ([]) and signature
      // (null) before this runs, so neither is undefined here.
      referenced_nfts: request.referenced_nfts!.map((it) => ({
        contract: it.contract,
        token: it.token,
        name: it.name
      })),
      mentioned_users: request.mentioned_users.map((it) => ({
        handle: it.handle_in_content
      })),
      metadata: request.metadata.map((it) => ({
        data_key: it.data_key,
        data_value: it.data_value
      })),
      mentioned_groups: (request.mentioned_groups ?? []).map(
        (group: ApiDropGroupMention) =>
          enums.resolveOrThrow(DropGroupMention, group)
      ),
      signature: request.signature as string | null,
      is_additional_action_promised:
        request.is_additional_action_promised ?? null
    };
  }

  private toAttachmentReferencesArray(
    attachments?: ApiDropAttachmentReference[]
  ): ApiDropAttachmentReference[] {
    return attachments ?? [];
  }

  public async convertToDropFulls(
    {
      dropEntities,
      contextProfileId,
      authenticationContext
    }: {
      dropEntities: DropEntity[];
      contextProfileId?: string | null;
      authenticationContext?: AuthenticationContext;
    },
    connection?: ConnectionWrapper<any>,
    timer?: Timer
  ): Promise<ApiDrop[]> {
    const timed = <T>(step: string, work: () => Promise<T>) =>
      Timer.timed(timer, `dropFulls.${step}`, work);
    const effectiveAuthenticationContext =
      authenticationContext ??
      (contextProfileId
        ? AuthenticationContext.fromProfileId(contextProfileId)
        : AuthenticationContext.notAuthenticated());
    const readContextProfileId = getWaveReadContextProfileId(
      effectiveAuthenticationContext
    );
    const dropIds = dropEntities.map((it) => it.id);
    const waveIds = collections.distinct(dropEntities.map((it) => it.wave_id));
    const [
      dWoW,
      waveOverviews,
      waveVotingCreditNftsByWaveId,
      pinnedWaveIds,
      identityWaveIds,
      group_ids_user_is_eligible_for
    ] = await Promise.all([
      timed('convertToDropsWithoutWaves', () =>
        this.convertToDropsWithoutWaves(dropEntities, {
          connection,
          authenticationContext: effectiveAuthenticationContext,
          timer
        })
      ),
      timed('getWavesByDropIds', () =>
        this.wavesApiDb.getWavesByDropIds(dropIds, connection)
      ),
      timed('findWaveVotingCreditNftsByWaveIds', () =>
        this.wavesApiDb.findWaveVotingCreditNftsByWaveIds(waveIds, connection)
      ),
      timed('whichOfWavesArePinnedByGivenProfile', () =>
        this.wavesApiDb.whichOfWavesArePinnedByGivenProfile(
          {
            waveIds,
            profileId: readContextProfileId
          },
          { connection }
        )
      ),
      timed('findSelectedWaveIdsByWaveIds', () =>
        profileWavesDb.findSelectedWaveIdsByWaveIds(waveIds, { connection })
      ),
      timed('getGroupsUserIsEligibleFor', () =>
        this.userGroupsService.getGroupsUserIsEligibleFor(
          readContextProfileId ?? null
        )
      )
    ]);
    const waveDisplayByWaveId = await timed(
      'resolveWaveDisplayByWaveIdForContext',
      () =>
        directMessageWaveDisplayService.resolveWaveDisplayByWaveIdForContext(
          {
            waveEntities: collections.distinctBy(
              Object.values(waveOverviews),
              (it) => it.id
            ),
            contextProfileId: readContextProfileId ?? null
          },
          connection
        )
    );
    const { noRightToVote, noRightToParticipate } = getWaveMinPermissionMask(
      effectiveAuthenticationContext
    );
    const [staysOnSiteByWaveId, waveChainIds] = await Promise.all([
      timed('wavesStaysOnSite', () =>
        wavesScopeService.staysForDisplay(waveIds, { connection, timer })
      ),
      timed('waveChainIds', () =>
        toChainIdsForOutput('wave', waveIds, { connection, timer })
      )
    ]);
    return dWoW.map<ApiDrop>((d) => {
      const wave = waveOverviews[d.id];
      const waveMin: ApiWaveMin | null = wave
        ? mapWaveToApiWaveMin({
            wave: {
              ...wave,
              voting_credit_nfts: waveVotingCreditNftsByWaveId[wave.id] ?? null
            },
            displayByWaveId: waveDisplayByWaveId,
            groupIdsUserIsEligibleFor: group_ids_user_is_eligible_for,
            noRightToVote,
            noRightToParticipate,
            pinned: pinnedWaveIds.has(wave.id),
            identityWave: identityWaveIds.has(wave.id),
            authenticatedProfileId: readContextProfileId,
            staysOnSite: staysOnSiteByWaveId.get(wave.id) ?? false,
            chainId: waveChainIds.get(wave.id) ?? null
          })
        : null;
      return {
        ...d,
        wave: waveMin as any
      };
    });
  }

  private async getAllDropsRelatedData(
    {
      dropEntities,
      contextProfileId,
      bookmarkProfileId
    }: {
      dropEntities: DropEntity[];
      contextProfileId?: string | null;
      bookmarkProfileId?: string | null;
    },
    connection?: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    const timed = <T>(step: string, work: () => Promise<T>) =>
      Timer.timed(timer, `dropsRelatedData.${step}`, work);
    const rootDropIds = dropEntities.map((it) => it.id);
    const quoteIds = await timed('quoteIds', () =>
      this.dropsDb.getQuoteIds(rootDropIds, connection)
    );
    const replyDropIds = dropEntities
      .map((it) => it.reply_to_drop_id)
      .filter((it) => it !== null) as string[];
    const dropIds = collections.distinct([
      ...rootDropIds,
      ...quoteIds,
      ...replyDropIds
    ]);
    const [allEntities, dropsParts] = await Promise.all([
      timed('allEntities', () =>
        this.dropsDb.getDropsByIds(dropIds, connection)
      ),
      timed('dropsParts', () => this.dropsDb.getDropsParts(dropIds, connection))
    ]);
    const allReplyDropIds = allEntities
      .map((it) => it.reply_to_drop_id)
      .filter((it) => it !== null) as string[];
    const quotedDropIds = collections.distinct(
      Object.values(dropsParts)
        .flat()
        .map((it) => it.quoted_drop_id)
        .filter((it) => it !== null) as string[]
    );
    const allDropIds = collections.distinct([
      ...quotedDropIds,
      ...allReplyDropIds,
      ...dropIds
    ]);
    const dropAttachmentsPromise = timed('dropAttachments', () =>
      this.attachmentsDb.getDropAttachments(allDropIds, connection)
    );
    const winningDropIds = allEntities
      .filter((it) => it.drop_type === DropType.WINNER)
      .map((it) => it.id);
    const participatoryDropEntities = allEntities.filter(
      (it) => it.drop_type === DropType.PARTICIPATORY
    );
    const participatoryDropIds = participatoryDropEntities.map((it) => it.id);
    const [
      dropsRanks,
      submissionDropsVotingRanges,
      mentions,
      mentionedGroups,
      mentionedWaves,
      referencedNfts,
      metadata,
      dropsTopVoters,
      dropsVoteCounts,
      dropMedia,
      dropAttachments,
      attachmentsById,
      subscribedActions,
      winDecisions,
      winningDropsTopRaters,
      winningDropsRatersCounts,
      winningDropsRatingsByVoter,
      weightedDropsRanks,
      weightedDropsRates,
      deletedDrops,
      dropsInWavesWhereNegativeVotesAreNotAllowed,
      dropReactions,
      boostsCount,
      boostsByAuthenticatedUser,
      bookmarksByAuthenticatedUser,
      rootDropNftLinks,
      dropPollsByDropId,
      authorSignedDropIds
    ] = await Promise.all([
      timed('dropsRanks', () =>
        this.dropVotingDb.getParticipationDropsRealtimeRanks(
          participatoryDropIds,
          {
            connection
          }
        )
      ),
      timed('submissionDropsVotingRanges', () =>
        this.dropVotingService.findCreditLeftForVotingForDrops(
          contextProfileId,
          participatoryDropEntities,
          connection
        )
      ),
      timed('mentions', () =>
        this.dropsDb.findMentionsByDropIds(allDropIds, connection)
      ),
      timed('mentionedGroups', () =>
        this.dropsDb.findDropGroupMentionsByDropIds(allDropIds, connection)
      ),
      timed('mentionedWaves', () =>
        this.dropsDb.findMentionedWavesByDropIds(allDropIds, connection)
      ),
      timed('referencedNfts', () =>
        this.dropsDb.findReferencedNftsByDropIds(allDropIds, connection)
      ),
      timed('metadata', () =>
        this.dropsDb.findMetadataByDropIds(allDropIds, connection)
      ),
      timed('dropsTopVoters', () =>
        this.dropVotingDb.findDropsTopContributors(participatoryDropIds, {
          connection
        })
      ),
      timed('dropsVoteCounts', () =>
        this.dropVotingDb.getTallyForDrops(
          { dropIds: participatoryDropIds },
          { connection }
        )
      ),
      timed('dropMedia', () =>
        this.dropsDb.getDropMedia(allDropIds, connection)
      ),
      dropAttachmentsPromise,
      dropAttachmentsPromise.then((dropAttachments) => {
        const attachmentIds = Array.from(
          new Set(
            Object.values(dropAttachments)
              .flat()
              .map((it) => it.attachment_id)
              .filter((id): id is string => !!id)
          )
        );
        if (!attachmentIds.length) {
          return {};
        }
        return timed('attachmentsById', () =>
          this.attachmentsDb.findAttachmentsByIds(attachmentIds, connection)
        );
      }),
      !contextProfileId
        ? Promise.resolve({} as Record<string, ActivityEventAction[]>)
        : timed('subscribedActions', () =>
            this.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTargets(
              {
                subscriber_id: contextProfileId,
                target_ids: dropIds,
                target_type: ActivityEventTargetType.DROP
              },
              connection
            )
          ),
      timed('winDecisions', () =>
        this.dropsDb.getWinDecisionsForDrops(winningDropIds, { connection })
      ),
      timed('winningDropsTopRaters', () =>
        this.dropVotingDb.getWinningDropsTopRaters(winningDropIds, {
          connection
        })
      ),
      timed('winningDropsRatersCounts', () =>
        this.dropVotingDb.getWinningDropsRatersCount(winningDropIds, {
          connection
        })
      ),
      !contextProfileId
        ? Promise.resolve({} as Record<string, number>)
        : timed('winningDropsRatingsByVoter', () =>
            this.dropVotingDb.getWinningDropsRatingsByVoter(
              winningDropIds,
              contextProfileId,
              { connection }
            )
          ),
      timed('weightedDropsRanks', () =>
        this.dropVotingDb.getTimeLockedDropsWeightedVotes(
          participatoryDropIds,
          {
            connection
          }
        )
      ),
      timed('weightedDropsRates', () =>
        this.dropVotingDb.getWeightedDropRates(participatoryDropIds, {
          connection
        })
      ),
      timed('deletedDrops', () =>
        this.dropsDb.findDeletedDrops(allDropIds, connection)
      ),
      timed('dropsInWavesWhereNegativeVotesAreNotAllowed', () =>
        this.dropsDb.findDropIdsOfWavesWhereNegativeVotesAreNotAllowed(
          allDropIds,
          connection
        )
      ),
      timed('dropReactions', () =>
        this.reactionsDb.getByDropIds(allDropIds, contextProfileId ?? null, {
          connection
        })
      ),
      timed('boostsCount', () =>
        this.dropsDb.countBoostsOfGivenDrops(allDropIds, { connection })
      ),
      contextProfileId
        ? timed('boostsByAuthenticatedUser', () =>
            this.dropsDb.whichOfGivenDropsAreBoostedByIdentity(
              allDropIds,
              contextProfileId,
              {
                connection
              }
            )
          )
        : Promise.resolve(new Set<string>()),
      bookmarkProfileId
        ? timed('bookmarksByAuthenticatedUser', () =>
            this.dropBookmarksDb.findBookmarkedDropIds(
              {
                identity_id: bookmarkProfileId,
                drop_ids: allDropIds
              },
              connection
            )
          )
        : Promise.resolve(new Set<string>()),
      timed('rootDropNftLinks', () =>
        this.dropNftLinksDb.findByDropIds(rootDropIds, connection)
      ),
      timed('dropPollsByDropId', async () => {
        const pollsCtx = {
          connection,
          authenticationContext: contextProfileId
            ? AuthenticationContext.fromProfileId(contextProfileId)
            : AuthenticationContext.notAuthenticated()
        };
        // A poll still open at the freeze in a moved wave shows closed then.
        return withPollsClosedAtMove(
          await this.dropPollsDb.findPollsByDropIds(allDropIds, pollsCtx),
          pollsCtx
        );
      }),
      timed('authorSignedDropIds', () =>
        this.authorSignaturesDb.findAuthorSignedDropIds(allDropIds, {
          connection
        })
      )
    ]);
    const canonicalIdsOfRootDropLinks = collections.distinct(
      rootDropNftLinks.map((it) => it.canonical_id)
    );
    const resolvedNftLinksByCanonicalId = (
      await timed('resolvedNftLinks', () =>
        this.nftLinksDb.findByCanonicalIds(canonicalIdsOfRootDropLinks, {
          connection
        })
      )
    ).reduce(
      (acc, link) => {
        acc[link.canonical_id] = link;
        return acc;
      },
      {} as Record<string, NftLinkEntity>
    );
    const rootDropNftLinksByDropId = rootDropNftLinks.reduce(
      (acc, link) => {
        const data = resolvedNftLinksByCanonicalId[link.canonical_id];
        const links = acc[link.drop_id] ?? [];
        links.push({
          url_in_text: link.url_in_text,
          data: data ? mapNftLinkEntityToApiLink(data) : null
        });
        acc[link.drop_id] = links;
        return acc;
      },
      {} as Record<string, ApiDropNftLink[]>
    );
    if (!connection && rootDropNftLinks.length) {
      void this.nftLinkResolvingService
        .refreshStaleTrackingForUrls(
          rootDropNftLinks.map((it) => it.url_in_text),
          { connection }
        )
        .catch(() => undefined);
    }
    return {
      dropsRanks,
      submissionDropsVotingRanges,
      mentions,
      mentionedGroups,
      mentionedWaves,
      referencedNfts,
      metadata,
      dropsVoteCounts,
      dropsTopVoters,
      dropMedia,
      dropAttachments,
      attachmentsById,
      dropsParts,
      winDecisions,
      winningDropsTopRaters,
      winningDropsRatersCounts,
      winningDropsRatingsByVoter,
      subscribedActions: Object.entries(subscribedActions).reduce(
        (acc, [id, actions]) => {
          acc[id] = actions.map((it) =>
            enums.resolveOrThrow(ApiDropSubscriptionTargetAction, it)
          );
          return acc;
        },
        {} as Record<string, ApiDropSubscriptionTargetAction[]>
      ),
      deletedDrops,
      allEntities,
      weightedDropsRanks,
      weightedDropsRates,
      dropsInWavesWhereNegativeVotesAreNotAllowed,
      dropReactions,
      boostsCount,
      boostsByAuthenticatedUser,
      bookmarksByAuthenticatedUser,
      dropPollsByDropId,
      rootDropNftLinksByDropId,
      authorSignedDropIds
    };
  }

  async convertToDropsWithoutWaves(
    entities: DropEntity[],
    ctx: RequestContext
  ): Promise<ApiDropWithoutWave[]> {
    const contextProfileId = getWaveReadContextProfileId(
      ctx.authenticationContext
    );
    const { noRightToVote, noRightToParticipate } = getWaveMinPermissionMask(
      ctx.authenticationContext
    );
    const timed = <T>(step: string, work: () => Promise<T>) =>
      Timer.timed(ctx.timer, `dropsWithoutWaves.${step}`, work);
    const {
      submissionDropsVotingRanges,
      mentions,
      mentionedGroups,
      mentionedWaves,
      referencedNfts,
      metadata,
      dropsTopVoters,
      dropMedia,
      dropAttachments,
      attachmentsById,
      dropsParts,
      subscribedActions,
      deletedDrops,
      dropsVoteCounts,
      allEntities,
      dropsRanks,
      winDecisions,
      winningDropsTopRaters,
      winningDropsRatersCounts,
      winningDropsRatingsByVoter,
      weightedDropsRanks,
      weightedDropsRates,
      dropsInWavesWhereNegativeVotesAreNotAllowed,
      dropReactions,
      boostsCount,
      boostsByAuthenticatedUser,
      bookmarksByAuthenticatedUser,
      dropPollsByDropId,
      rootDropNftLinksByDropId,
      authorSignedDropIds
    } = await this.getAllDropsRelatedData(
      {
        dropEntities: entities,
        contextProfileId,
        bookmarkProfileId:
          ctx.authenticationContext?.getLoggedInUsersProfileId()
      },
      ctx.connection,
      ctx.timer
    );
    const rootDropIds = new Set(entities.map((it) => it.id));
    const mentionedWaveIds = collections.distinct(
      mentionedWaves.map((it) => it.wave_id)
    );
    const mentionedGroupsByDropId = mentionedGroups.reduce(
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
    const groupIdsUserIsEligibleFor = await timed(
      'getGroupsUserIsEligibleFor',
      () =>
        this.userGroupsService.getGroupsUserIsEligibleFor(
          contextProfileId ?? null
        )
    );
    const [
      mentionedWaveEntities,
      mentionedWaveCreditNftsByWaveId,
      pinnedMentionedWaveIds,
      identityWaveIds,
      visibleQuotedDropIds,
      entryChainIds
    ] = await timed('mentionedWavesAndQuotes', () =>
      Promise.all([
        mentionedWaveIds.length
          ? this.wavesApiDb.findWavesByIdsEligibleForRead(
              mentionedWaveIds,
              groupIdsUserIsEligibleFor,
              ctx.connection
            )
          : Promise.resolve([]),
        this.wavesApiDb.findWaveVotingCreditNftsByWaveIds(
          mentionedWaveIds,
          ctx.connection
        ),
        this.wavesApiDb.whichOfWavesArePinnedByGivenProfile(
          {
            waveIds: mentionedWaveIds,
            profileId: contextProfileId
          },
          { connection: ctx.connection }
        ),
        profileWavesDb.findSelectedWaveIdsByWaveIds(mentionedWaveIds, ctx),
        this.findQuotedDropIdsVisibleToContext(
          {
            dropsParts,
            allEntities,
            deletedDrops,
            groupIdsUserIsEligibleFor
          },
          ctx.connection
        ),
        // Every drop in the response, nested ones too: one query for all.
        timed('entryChainIds', () =>
          findEntryChainIds(allEntities, ctx, this.entryChainIds)
        )
      ])
    );
    const mentionedWaveDisplayByWaveId = await timed(
      'mentionedWaveDisplay',
      () =>
        directMessageWaveDisplayService.resolveWaveDisplayByWaveIdForContext(
          {
            waveEntities: mentionedWaveEntities,
            contextProfileId: contextProfileId ?? null
          },
          ctx.connection
        )
    );
    const mentionedWaveEntityIds = mentionedWaveEntities.map((wave) => wave.id);
    const [mentionedStaysOnSite, mentionedWaveChainIds] = await Promise.all([
      timed('mentionedWavesStaysOnSite', () =>
        wavesScopeService.staysForDisplay(mentionedWaveEntityIds, ctx)
      ),
      timed('mentionedWaveChainIds', () =>
        toChainIdsForOutput('wave', mentionedWaveEntityIds, ctx)
      )
    ]);
    const mentionedWavesById = mentionedWaveEntities.reduce(
      (acc, wave) => {
        acc[wave.id] = mapWaveToApiWaveMin({
          wave: {
            ...wave,
            voting_credit_nfts: mentionedWaveCreditNftsByWaveId[wave.id] ?? null
          },
          displayByWaveId: mentionedWaveDisplayByWaveId,
          groupIdsUserIsEligibleFor,
          noRightToVote,
          noRightToParticipate,
          pinned: pinnedMentionedWaveIds.has(wave.id),
          identityWave: identityWaveIds.has(wave.id),
          authenticatedProfileId: contextProfileId,
          staysOnSite: mentionedStaysOnSite.get(wave.id) ?? false,
          chainId: mentionedWaveChainIds.get(wave.id) ?? null
        });
        return acc;
      },
      {} as Record<string, ApiWaveMin>
    );
    const allEntitiesById = allEntities.reduce(
      (acc, it) => {
        acc[it.id] = it;
        return acc;
      },
      {} as Record<string, DropEntity>
    );
    const allDropIds = Object.keys(allEntitiesById);
    const allWaveIds = collections.distinct(
      allEntities.map((entity) => entity.wave_id)
    );
    const [waveCurations, curatedDropsByManageableCurations] =
      await Promise.all([
        timed('waveCurations', () =>
          this.curationsDb.findWaveCurationsByWaveIds(
            allWaveIds,
            ctx.connection
          )
        ),
        Promise.resolve(new Set<string>())
      ]);
    const curationAccessGroupIdsByWave = waveCurations.reduce(
      (acc, curation) => {
        const groupIds = acc[curation.wave_id] ?? [];
        groupIds.push(curation.community_group_id);
        acc[curation.wave_id] = groupIds;
        return acc;
      },
      {} as Record<string, string[]>
    );
    const wavesUserCanCurateIn = new Set<string>();
    if (contextProfileId) {
      for (const [waveId, groupIds] of Object.entries(
        curationAccessGroupIdsByWave
      )) {
        if (
          groupIds.some((groupId) =>
            groupIdsUserIsEligibleFor.includes(groupId)
          )
        ) {
          wavesUserCanCurateIn.add(waveId);
        }
      }
    }
    const manageableCurationIds = waveCurations
      .filter((curation) =>
        groupIdsUserIsEligibleFor.includes(curation.community_group_id)
      )
      .map((curation) => curation.id);
    const curatedDropIdsManageableByUser =
      manageableCurationIds.length && allDropIds.length
        ? await timed('curatedDropIds', () =>
            this.curationsDb.findCuratedDropIdsByCurations(
              {
                dropIds: allDropIds,
                curationIds: manageableCurationIds
              },
              ctx.connection
            )
          )
        : curatedDropsByManageableCurations;
    const dropCuratableById = allDropIds.reduce(
      (acc, dropId) => {
        acc[dropId] = wavesUserCanCurateIn.has(allEntitiesById[dropId].wave_id);
        return acc;
      },
      {} as Record<string, boolean>
    );
    const dropCuratedById = allDropIds.reduce(
      (acc, dropId) => {
        acc[dropId] = curatedDropIdsManageableByUser.has(dropId);
        return acc;
      },
      {} as Record<string, boolean>
    );
    const voterProfileIds = Object.values(dropsTopVoters)
      .map((it) => it.map((r) => r.voter_id))
      .flat();
    const identityMetadataProfileIds = collections.distinct(
      metadata
        .filter((it) => it.data_key === 'identity')
        .map((it) => it.data_value)
    );
    const allProfileIds = collections.distinct([
      ...allEntities.map((it) => it.author_id),
      ...mentions.map((it) => it.mentioned_profile_id),
      ...voterProfileIds,
      ...Object.values(deletedDrops).map((it) => it.author_id),
      ...identityMetadataProfileIds,
      ...Object.values(winningDropsTopRaters)
        .flat()
        .map((it) => it.voter_id)
    ]);
    const identityContext = {
      connection: ctx.connection,
      authenticationContext: contextProfileId
        ? AuthenticationContext.fromProfileId(contextProfileId)
        : AuthenticationContext.notAuthenticated()
    };
    const profileMins = await timed('profileOverviews', () =>
      this.identityFetcher.getOverviewsByIds(allProfileIds, identityContext)
    );
    const resolvedIdentityProfilesByIds = await timed(
      'resolvedIdentities',
      () =>
        this.identityFetcher.getDropResolvedIdentitiesByIds(
          {
            ids: identityMetadataProfileIds,
            baseProfilesById: profileMins
          },
          identityContext
        )
    );
    const UNKNOWN_PROFILE: ApiProfileMin = {
      id: 'an-unknown-profile',
      chain_id: null,
      handle: 'An unknown profile',
      banner1_color: null,
      banner2_color: null,
      pfp: null,
      cic: 0,
      rep: 0,
      tdh: 0,
      xtdh: 0,
      xtdh_rate: 0,
      tdh_rate: 0,
      level: 0,
      classification: ApiProfileClassification.Pseudonym,
      sub_classification: null,
      archived: true,
      profile_wave_id: null,
      subscribed_actions: [],
      primary_address: '',
      active_main_stage_submission_ids: [],
      winner_main_stage_drop_ids: [],
      artist_of_prevote_cards: [],
      is_wave_creator: false
    };
    const profilesByIds = allProfileIds.reduce(
      (acc, profileId) => {
        acc[profileId] = profileMins[profileId] ?? UNKNOWN_PROFILE;
        return acc;
      },
      {} as Record<string, ApiProfileMin>
    );
    const moderationPresentations = await timed('moderationPresentations', () =>
      this.moderationDb.getPresentations(
        allEntities,
        contextProfileId ?? null,
        ctx.connection
      )
    );
    const collaboratorsByDropId = await timed('collaborators', () =>
      memeCollaborationsDb.acceptedByDrops(
        allEntities.map((entity) => entity.id),
        ctx
      )
    );
    const collaborationPresentation = await timed(
      'collaborationPresentation',
      () =>
        memeCollaborationsDb.presentationByDrops(
          allEntities.map((entity) => entity.id),
          ctx,
          collaboratorsByDropId
        )
    );
    const hiddenDropIds = await timed('hiddenDropIds', () =>
      competitionAnonymityService.hiddenDropIds(
        allEntities.map((entity) => entity.id),
        ctx
      )
    );
    const publicCollaborators = Object.fromEntries(
      Object.entries(collaboratorsByDropId).filter(
        ([id]) => !hiddenDropIds.has(id)
      )
    );
    const publicPresentations = Object.fromEntries(
      Object.entries(collaborationPresentation).filter(
        ([id]) => !hiddenDropIds.has(id)
      )
    );
    const replyIds = entities
      .filter((drop) => drop.reply_to_drop_id)
      .map((drop) => drop.id);
    const collapsedReplyRoots = replyIds.length
      ? await this.dropsDb.findCollapsedReplyRoots(replyIds, ctx)
      : {};
    return entities.map<ApiDropWithoutWave>((dropEntity) => {
      const drop = this.toDrop({
        dropEntity,
        entryChainIds,
        deletedDrops,
        profilesByIds,
        resolvedProfilesByIds: resolvedIdentityProfilesByIds,
        dropsParts,
        dropMedia,
        dropAttachments,
        attachmentsById,
        contextProfileId,
        referencedNfts,
        mentions,
        mentionedGroupsByDropId,
        mentionedWaves,
        mentionedWavesById,
        metadata,
        dropsVoteCounts,
        dropsTopVoters,
        subscribedActions,
        submissionDropsVotingRanges,
        dropsRanks,
        winDecisions,
        winningDropsTopRaters,
        winningDropsRatersCounts,
        winningDropsRatingsByVoter,
        allEntities: allEntitiesById,
        dropCuratableById,
        dropCuratedById,
        weightedDropsRanks,
        weightedDropsRates,
        dropsInWavesWhereNegativeVotesAreNotAllowed,
        dropReactions,
        boostsCount,
        boostsByAuthenticatedUser,
        bookmarksByAuthenticatedUser,
        dropPollsByDropId,
        rootDropNftLinksByDropId,
        rootDropIds,
        visibleQuotedDropIds,
        authorSignedDropIds
      });
      const collapsedReplyRoot = collapsedReplyRoots[drop.id];
      if (collapsedReplyRoot) drop.collapsed_reply_thread = collapsedReplyRoot;
      applyCollaborationPresentation(
        drop,
        publicCollaborators,
        publicPresentations
      );
      this.applyAnonymousAuthors(drop, hiddenDropIds);
      return this.applyModerationPresentation(
        drop,
        moderationPresentations,
        new Set<string>()
      );
    });
  }

  private applyAnonymousAuthors(
    drop: ApiDropWithoutWave,
    hiddenDropIds: ReadonlySet<string>,
    visited = new WeakSet<ApiDropWithoutWave>()
  ): void {
    if (visited.has(drop)) return;
    visited.add(drop);
    if (hiddenDropIds.has(drop.id)) {
      drop.author = anonymousCompetitionAuthor(drop.author, drop.id);
      drop.collaborators = [];
      delete drop.submission_artist;
      // Signed events name the author's wallet.
      drop.is_author_signed = false;
      // So does the entry on the chain.
      drop.chain_id = null;
    }
    if (drop.reply_to?.drop)
      this.applyAnonymousAuthors(drop.reply_to.drop, hiddenDropIds, visited);
    for (const part of drop.parts) {
      if (part.quoted_drop?.drop)
        this.applyAnonymousAuthors(
          part.quoted_drop.drop,
          hiddenDropIds,
          visited
        );
    }
  }

  /**
   * Quoted drops may live in other waves than the drops quoting them, so a
   * quote is embedded only when the viewer can read the quoted drop's wave
   * and parent wave. One batched wave lookup covers every quote in the call.
   */
  private async findQuotedDropIdsVisibleToContext(
    {
      dropsParts,
      allEntities,
      deletedDrops,
      groupIdsUserIsEligibleFor
    }: {
      dropsParts: Record<string, DropPartEntity[]>;
      allEntities: DropEntity[];
      deletedDrops: Record<string, DeletedDropEntity>;
      groupIdsUserIsEligibleFor: string[];
    },
    connection?: ConnectionWrapper<any>
  ): Promise<Set<string>> {
    const quotedDropIds = collections.distinct(
      Object.values(dropsParts)
        .flat()
        .map((part) => part.quoted_drop_id)
        .filter((dropId): dropId is string => !!dropId)
    );
    if (!quotedDropIds.length) {
      return new Set();
    }
    const waveIdsByDropId = new Map<string, string>();
    for (const entity of allEntities) {
      waveIdsByDropId.set(entity.id, entity.wave_id);
    }
    const quotedWaveIdsByDropId = new Map<string, string>();
    for (const dropId of quotedDropIds) {
      const waveId =
        waveIdsByDropId.get(dropId) ?? deletedDrops[dropId]?.wave_id;
      if (waveId) {
        quotedWaveIdsByDropId.set(dropId, waveId);
      }
    }
    const quotedWaveIds = collections.distinct(
      Array.from(quotedWaveIdsByDropId.values())
    );
    if (!quotedWaveIds.length) {
      return new Set();
    }
    const readableWaveIds = new Set(
      (
        await this.wavesApiDb.findWavesByIdsEligibleForRead(
          quotedWaveIds,
          groupIdsUserIsEligibleFor,
          connection
        )
      ).map((wave) => wave.id)
    );
    return new Set(
      Array.from(quotedWaveIdsByDropId.entries())
        .filter(([, waveId]) => readableWaveIds.has(waveId))
        .map(([dropId]) => dropId)
    );
  }

  private applyModerationPresentation(
    drop: ApiDropWithoutWave,
    presentations: Record<string, ContentModerationPresentation>,
    visited: Set<string>
  ): ApiDropWithoutWave {
    const presentation =
      presentations[drop.id] ?? this.getDefaultModerationPresentation();
    drop.viewer_context = presentation.viewer;
    drop.moderation = {
      status: presentation.moderation
        .status as unknown as ApiDropModerationStatus,
      can_view: presentation.moderation.can_view
    };
    const shouldRecurse = !visited.has(drop.id);
    const nextVisited = shouldRecurse ? new Set(visited).add(drop.id) : visited;
    if (shouldRecurse && drop.reply_to?.drop) {
      drop.reply_to.drop = this.applyModerationPresentation(
        drop.reply_to.drop,
        presentations,
        nextVisited
      );
    }
    drop.parts = drop.parts.map((part) => {
      if (shouldRecurse && part.quoted_drop?.drop) {
        part.quoted_drop.drop = this.applyModerationPresentation(
          part.quoted_drop.drop,
          presentations,
          nextVisited
        );
      }
      if (presentation.moderation.can_view) {
        return part;
      }
      return {
        ...part,
        content: null,
        media: [],
        attachments: []
      };
    });
    if (!presentation.moderation.can_view) {
      delete drop.submission_artist;
      drop.is_author_signed = false;
      // The entry on the chain shows the content this hides.
      drop.chain_id = null;
      drop.title = null;
      drop.referenced_nfts = [];
      drop.mentioned_users = [];
      drop.mentioned_groups = [];
      drop.mentioned_waves = [];
      drop.metadata = [];
      drop.reactions = [];
      drop.nft_links = [];
      delete drop.poll;
    }
    return drop;
  }

  private getDefaultModerationPresentation(): ContentModerationPresentation {
    return {
      viewer: { author_blocked: false, drop_hidden: false },
      moderation: { status: DropModerationStatus.VISIBLE, can_view: true }
    };
  }

  private toDrop({
    dropEntity,
    entryChainIds,
    deletedDrops,
    profilesByIds,
    resolvedProfilesByIds,
    dropsParts,
    dropMedia,
    dropAttachments,
    attachmentsById,
    contextProfileId,
    referencedNfts,
    mentions,
    mentionedGroupsByDropId,
    mentionedWaves,
    mentionedWavesById,
    metadata,
    dropsTopVoters,
    subscribedActions,
    submissionDropsVotingRanges,
    dropsVoteCounts,
    dropsRanks,
    winDecisions,
    winningDropsTopRaters,
    winningDropsRatersCounts,
    winningDropsRatingsByVoter,
    allEntities,
    dropCuratableById,
    dropCuratedById,
    weightedDropsRanks,
    weightedDropsRates,
    dropsInWavesWhereNegativeVotesAreNotAllowed,
    dropReactions,
    boostsCount,
    boostsByAuthenticatedUser,
    bookmarksByAuthenticatedUser,
    dropPollsByDropId,
    rootDropNftLinksByDropId,
    rootDropIds,
    visibleQuotedDropIds,
    authorSignedDropIds
  }: {
    dropEntity: DropEntity;
    entryChainIds: ReadonlyMap<string, string>;
    deletedDrops: Record<string, DeletedDropEntity>;
    profilesByIds: Record<string, ApiProfileMin>;
    resolvedProfilesByIds: Record<string, ApiDropResolvedIdentityProfile>;
    dropsParts: Record<string, DropPartEntity[]>;
    dropMedia: Record<string, DropMediaEntity[]>;
    dropAttachments: Record<string, DropAttachmentEntity[]>;
    attachmentsById: Record<string, AttachmentEntity>;
    contextProfileId: string | undefined | null;
    referencedNfts: DropReferencedNftEntity[];
    mentions: DropMentionEntity[];
    mentionedGroupsByDropId: Record<string, ApiDropGroupMention[]>;
    mentionedWaves: DropMentionedWaveEntity[];
    mentionedWavesById: Record<string, ApiWaveMin>;
    metadata: DropMetadataEntity[];
    dropsTopVoters: Record<string, { votes: number; voter_id: string }[]>;
    dropsVoteCounts: Record<string, DropTally>;
    subscribedActions: Record<string, ApiDropSubscriptionTargetAction[]>;
    submissionDropsVotingRanges: Record<
      string,
      { min: number; max: number; current: number }
    >;
    dropsRanks: Record<string, number>;
    winDecisions: Record<string, WaveDecisionWinnerDropWithSaleEntity>;
    winningDropsTopRaters: Record<string, WinnerDropVoterVoteEntity[]>;
    winningDropsRatersCounts: Record<string, number>;
    winningDropsRatingsByVoter: Record<string, number>;
    allEntities: Record<string, DropEntity>;
    dropCuratableById: Record<string, boolean>;
    dropCuratedById: Record<string, boolean>;
    weightedDropsRanks: Record<string, number>;
    weightedDropsRates: Record<string, { current: number; prediction: number }>;
    dropsInWavesWhereNegativeVotesAreNotAllowed: string[];
    dropReactions: Map<string, DropReactionsResult>;
    boostsCount: Record<string, number>;
    boostsByAuthenticatedUser: Set<string>;
    bookmarksByAuthenticatedUser: Set<string>;
    dropPollsByDropId: Record<string, DropPollWithOptions>;
    rootDropNftLinksByDropId: Record<string, ApiDropNftLink[]>;
    rootDropIds: Set<string>;
    visibleQuotedDropIds: Set<string>;
    authorSignedDropIds: ReadonlySet<string>;
  }): ApiDropWithoutWave {
    const replyToDropId = dropEntity.reply_to_drop_id;
    const dropWinDecision = winDecisions[dropEntity.id];
    const winningContext: ApiDropWinningContext | undefined = dropWinDecision
      ? {
          place: dropWinDecision.ranking,
          decision_time: dropWinDecision.decision_time,
          sale_time: dropWinDecision.sale_time,
          sale_price: dropWinDecision.sale_price,
          sale_price_currency: dropWinDecision.sale_price_currency,
          awards: dropWinDecision.prizes.map((prize) => ({
            type: enums.resolveOrThrow(ApiWaveOutcomeType, prize.type),
            subtype:
              enums.resolve(
                ApiWaveOutcomeSubType,
                prize.subtype as string | undefined
              ) ?? undefined,
            description: prize.description,
            credit:
              enums.resolve(
                ApiWaveOutcomeCredit,
                prize.credit as string | undefined
              ) ?? undefined,
            rep_category: prize.rep_category ?? undefined,
            amount: prize.amount ?? undefined
          }))
        }
      : undefined;
    let raters_count = 0;
    let rating = 0;
    let top_raters: ApiDropRater[] = [];
    let context_profile_context: ApiDropContextProfileContext | null = null;
    let realtime_rating = rating;
    let rating_prediction = rating;
    const contextProfileReaction =
      dropReactions.get(dropEntity.id)?.context_profile_reaction ?? null;
    if (contextProfileId) {
      context_profile_context = {
        rating: 0,
        min_rating: 0,
        max_rating: 0,
        reaction: contextProfileReaction,
        boosted: boostsByAuthenticatedUser.has(dropEntity.id),
        bookmarked: bookmarksByAuthenticatedUser.has(dropEntity.id),
        curatable: dropCuratableById[dropEntity.id] ?? false,
        curated: dropCuratedById[dropEntity.id] ?? false
      };
    }
    if (dropEntity.drop_type === DropType.WINNER) {
      rating = dropWinDecision.final_vote ?? 0;
      realtime_rating = rating;
      rating_prediction = rating;
      raters_count = winningDropsRatersCounts[dropEntity.id] ?? 0;
      top_raters = (
        winningDropsTopRaters[dropEntity.id] ?? []
      ).map<ApiDropRater>((voter) => ({
        rating: voter.votes,
        profile: profilesByIds[voter.voter_id]
      }));
      if (contextProfileId) {
        context_profile_context = {
          rating: winningDropsRatingsByVoter[dropEntity.id] ?? 0,
          min_rating: winningDropsRatingsByVoter[dropEntity.id] ?? 0,
          max_rating: winningDropsRatingsByVoter[dropEntity.id] ?? 0,
          reaction: contextProfileReaction,
          boosted: boostsByAuthenticatedUser.has(dropEntity.id),
          bookmarked: bookmarksByAuthenticatedUser.has(dropEntity.id),
          curatable: dropCuratableById[dropEntity.id] ?? false,
          curated: dropCuratedById[dropEntity.id] ?? false
        };
      }
    } else if (dropEntity.drop_type === DropType.PARTICIPATORY) {
      const ratings = participatoryDropRatings(
        dropsVoteCounts[dropEntity.id],
        weightedDropsRates[dropEntity.id]
      );
      realtime_rating = ratings.realtime_rating;
      rating = ratings.rating;
      rating_prediction = ratings.rating_prediction;
      raters_count =
        dropsVoteCounts[dropEntity.id]?.total_number_of_voters ?? 0;
      top_raters = (dropsTopVoters[dropEntity.id] ?? []).map<ApiDropRater>(
        (voter) => ({
          rating: voter.votes,
          profile: profilesByIds[voter.voter_id]
        })
      );
      if (contextProfileId) {
        let minRating = submissionDropsVotingRanges[dropEntity.id]?.min ?? 0;
        if (
          minRating < 0 &&
          dropsInWavesWhereNegativeVotesAreNotAllowed.includes(dropEntity.id)
        ) {
          minRating = 0;
        }
        context_profile_context = {
          rating: submissionDropsVotingRanges[dropEntity.id]?.current ?? 0,
          min_rating: minRating,
          max_rating: submissionDropsVotingRanges[dropEntity.id]?.max ?? 0,
          reaction: contextProfileReaction,
          boosted: boostsByAuthenticatedUser.has(dropEntity.id),
          bookmarked: bookmarksByAuthenticatedUser.has(dropEntity.id),
          curatable: dropCuratableById[dropEntity.id] ?? false,
          curated: dropCuratedById[dropEntity.id] ?? false
        };
      }
    }
    top_raters.sort((a, b) => b.rating - a.rating);
    const dropType =
      dropEntity.drop_type === DropType.COMPETITION
        ? ApiDropType.Participatory
        : enums.resolveOrThrow(ApiDropType, dropEntity.drop_type);
    const rank: number | null =
      weightedDropsRanks[dropEntity.id] ?? dropsRanks[dropEntity.id] ?? null;
    const mentionedWavesOfDrop = mentionedWaves
      .filter((mentionedWave) => mentionedWave.drop_id === dropEntity.id)
      .map<ApiMentionedWave>((mentionedWave) => ({
        wave_name_in_content: mentionedWave.wave_name_in_content,
        wave_id: mentionedWave.wave_id,
        wave: mentionedWavesById[mentionedWave.wave_id]
      }));
    return {
      id: dropEntity.id,
      chain_id: entryChainIds.get(dropEntity.id) ?? null,
      serial_no: dropEntity.serial_no,
      drop_type: dropType,
      rank,
      reply_to: replyToDropId
        ? {
            is_deleted: !!deletedDrops[replyToDropId],
            drop_id: replyToDropId,
            drop_part_id: dropEntity.reply_to_part_id ?? 0,
            drop: allEntities[replyToDropId]
              ? this.toDrop({
                  dropEntity: allEntities[replyToDropId],
                  entryChainIds,
                  deletedDrops,
                  profilesByIds,
                  resolvedProfilesByIds,
                  dropsParts,
                  dropMedia,
                  dropAttachments,
                  attachmentsById,
                  contextProfileId,
                  referencedNfts,
                  mentions,
                  mentionedGroupsByDropId,
                  mentionedWaves,
                  mentionedWavesById,
                  metadata,
                  dropsTopVoters,
                  dropsVoteCounts,
                  subscribedActions,
                  submissionDropsVotingRanges,
                  dropsRanks,
                  allEntities,
                  winDecisions,
                  winningDropsTopRaters,
                  winningDropsRatersCounts,
                  winningDropsRatingsByVoter,
                  dropCuratableById,
                  dropCuratedById,
                  weightedDropsRanks,
                  weightedDropsRates,
                  dropsInWavesWhereNegativeVotesAreNotAllowed,
                  dropReactions,
                  boostsCount,
                  boostsByAuthenticatedUser,
                  bookmarksByAuthenticatedUser,
                  dropPollsByDropId,
                  rootDropNftLinksByDropId,
                  rootDropIds,
                  visibleQuotedDropIds,
                  authorSignedDropIds
                })
              : undefined
          }
        : undefined,
      author: profilesByIds[dropEntity.author_id],
      title: dropEntity.title,
      parts:
        dropsParts[dropEntity.id]?.map<ApiDropPart>((it) => {
          const quotedDropId = it.quoted_drop_id;
          // Unreadable quotes keep only the reference, like a missing drop.
          const isQuotedDropVisible =
            !!quotedDropId && visibleQuotedDropIds.has(quotedDropId);
          const visibleQuotedEntity =
            quotedDropId && isQuotedDropVisible
              ? allEntities[quotedDropId]
              : undefined;
          return {
            content: it.content,
            quoted_drop:
              quotedDropId && it.quoted_drop_part_id
                ? {
                    is_deleted:
                      isQuotedDropVisible && !!deletedDrops[quotedDropId],
                    drop_id: quotedDropId,
                    drop_part_id: it.quoted_drop_part_id,
                    drop: visibleQuotedEntity
                      ? this.toDrop({
                          dropEntity: visibleQuotedEntity,
                          entryChainIds,
                          deletedDrops,
                          profilesByIds,
                          resolvedProfilesByIds,
                          dropsParts,
                          dropMedia,
                          dropAttachments,
                          attachmentsById,
                          contextProfileId,
                          referencedNfts,
                          mentions,
                          mentionedGroupsByDropId,
                          mentionedWaves,
                          mentionedWavesById,
                          metadata,
                          dropsVoteCounts,
                          dropsTopVoters,
                          subscribedActions,
                          submissionDropsVotingRanges,
                          dropsRanks,
                          allEntities,
                          winDecisions,
                          winningDropsTopRaters,
                          winningDropsRatersCounts,
                          winningDropsRatingsByVoter,
                          weightedDropsRanks,
                          weightedDropsRates,
                          dropCuratableById,
                          dropCuratedById,
                          dropsInWavesWhereNegativeVotesAreNotAllowed,
                          dropReactions,
                          boostsCount,
                          boostsByAuthenticatedUser,
                          bookmarksByAuthenticatedUser,
                          dropPollsByDropId,
                          rootDropNftLinksByDropId,
                          rootDropIds,
                          visibleQuotedDropIds,
                          authorSignedDropIds
                        })
                      : undefined
                  }
                : null,
            part_id: it.drop_part_id,
            media:
              (dropMedia[dropEntity.id] ?? [])
                .filter((m) => m.drop_part_id === it.drop_part_id)
                .map(mapDropMedia) ?? [],
            attachments: (dropAttachments[dropEntity.id] ?? [])
              .filter(
                (attachment) => attachment.drop_part_id === it.drop_part_id
              )
              .map((attachment) => attachmentsById[attachment.attachment_id])
              .filter(
                (attachment): attachment is AttachmentEntity => !!attachment
              )
              .map<ApiAttachment>((attachment) =>
                mapAttachmentToApiAttachment(attachment)
              )
          };
        }) ?? [],
      parts_count: dropEntity.parts_count,
      created_at: dropEntity.created_at,
      updated_at: numbers.parseIntOrNull(dropEntity.updated_at),
      editable_until: getDropEditableUntil({
        createdAt: dropEntity.created_at,
        updatedAt: numbers.parseIntOrNull(dropEntity.updated_at)
      }),
      mentioned_waves: mentionedWavesOfDrop,
      referenced_nfts: referencedNfts
        .filter((it) => it.drop_id === dropEntity.id)
        .map<ApiDropReferencedNFT>((it) => ({
          contract: it.contract,
          token: it.token,
          name: it.name
        })),
      mentioned_users: mentions
        .filter((it) => it.drop_id === dropEntity.id)
        .map<ApiDropMentionedUser>((it) => ({
          mentioned_profile_id: it.mentioned_profile_id,
          handle_in_content: it.handle_in_content,
          current_handle: profilesByIds[it.mentioned_profile_id]?.handle ?? null
        })),
      // Current-content presentation metadata, not the historical audience
      // notified when the drop was first created.
      mentioned_groups: mentionedGroupsByDropId[dropEntity.id] ?? [],
      metadata: metadata
        .filter((it) => it.drop_id === dropEntity.id)
        .map<ApiDropMetadataResponse>((it) => ({
          data_key: it.data_key,
          data_value: it.data_value,
          resolved_profile:
            it.data_key === 'identity'
              ? (resolvedProfilesByIds[it.data_value] ?? null)
              : null
        })),
      rating,
      realtime_rating,
      rating_prediction,
      raters_count,
      voters_count_available:
        dropEntity.drop_type !== DropType.WINNER ||
        winningDropsRatersCounts[dropEntity.id] !== undefined,
      top_raters,
      context_profile_context,
      subscribed_actions: subscribedActions[dropEntity.id] ?? [],
      winning_context: winningContext,
      is_signed: !!dropEntity.signature,
      is_author_signed: authorSignedDropIds.has(dropEntity.id),
      reactions: dropReactions.get(dropEntity.id)?.reactions ?? [],
      boosts: boostsCount[dropEntity.id] ?? 0,
      is_additional_action_promised: dropEntity.is_additional_action_promised,
      ...(dropEntity.drop_type === DropType.CHAT &&
      !replyToDropId &&
      dropEntity.collapse_replies !== undefined
        ? { collapse_replies: !!dropEntity.collapse_replies }
        : {}),
      hide_link_preview: !!dropEntity.hide_link_preview,
      poll: dropPollsByDropId[dropEntity.id]
        ? mapDropPollToApi(dropPollsByDropId[dropEntity.id])
        : undefined,
      nft_links: rootDropIds.has(dropEntity.id)
        ? (rootDropNftLinksByDropId[dropEntity.id] ?? [])
        : []
    };
  }
}

export const dropsMappers = new DropsMappers(
  userGroupsService,
  identityFetcher,
  dropsDb,
  wavesApiDb,
  identitySubscriptionsDb,
  dropVotingDb,
  dropVotingService,
  reactionsDb,
  dropBookmarksDb,
  curationsDb,
  dropNftLinksDb,
  nftLinksDb,
  nftLinkResolvingService,
  attachmentsDb,
  dropPollsDb
);
