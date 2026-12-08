import { recordWebSocketEvent } from '@/websocket-outbox/outbox.db';
import { afterCommit } from '@/db/after-commit';
import { inSequence } from '@/db/in-sequence';
import { assertWaveAndParentVisibleOrThrow } from '@/api/waves/wave-access.helpers';
import { memeCollaborationsService } from '@/meme-collaborations/meme-collaborations.service';
import {
  isLegacyDmClosed,
  LEGACY_DM_CLOSED_CODE,
  legacyDmClosedMessage
} from '@/legacy-dm/legacy-dm-retention';
import type { CompetitionRoutingRecord } from '@/competitions/competition.types';
import {
  COMPETITION_VOTES_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE
} from '@/constants';
import { legacyCompetitionEntryId } from '@/competitions/competition-id';
import { competitionEntryRepository } from '@/competitions/competition-entry.repository';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import {
  withLegacyPrimaryMutation,
  readLegacyMutationSource
} from '@/competitions/legacy-competition-mutation';
import { assertDecisionWritable } from '@/waves-freeze/waves-freeze-scope';
import { dbSupplier } from '@/sql-executor';
import { nativeCompetitionRuntimeService } from '@/competitions/native-competition-runtime.service';
import { getPublishedDropMediaMimeType } from '@/drops/drop-media-upload.config';
import {
  assertDropMediaPurposeAllowed,
  findDropMediaUploadForUrl,
  isDecisionEntryDrop
} from '@/drops/drop-media-purpose';
import {
  CreateOrUpdateDropModel,
  CreateOrUpdateDropPartModel,
  DropMediaModel,
  DropPartIdentifierModel,
  DropReferencedNftModel
} from './create-or-update-drop.model';
import {
  formatDropContentLimitViolation,
  getDropContentLimitViolation
} from './drop-content-limits';
import {
  formatDropPayloadLimitViolation,
  getDropPayloadLimitViolation
} from './drop-payload-limits';
import { Time, Timer } from '@/time';
import { ConnectionWrapper } from '@/sql-executor';
import { dropsDb, DropsDb } from './drops.db';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import {
  ParticipationRequiredMedia,
  WaveEntity,
  WaveIdentitySubmissionDuplicates,
  WaveIdentitySubmissionStrategy,
  WaveRequiredMetadataItemType,
  WaveSubmissionType,
  WaveType
} from '@/entities/IWave';
import { assertUnreachable } from '@/assertions';
import { randomUUID } from 'crypto';
import {
  DropEntity,
  DropGroupMentionEntity,
  DropMediaEntity,
  DropMentionedWaveEntity,
  DropMentionEntity,
  DropPartEntity,
  DropType
} from '@/entities/IDrop';
import { DropGroupMention } from '@/entities/IWaveGroupNotificationSubscription';
import { AttachmentStatus, DropAttachmentEntity } from '@/entities/IAttachment';
import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '@/api/identity-subscriptions/identity-subscriptions.db';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '@/entities/IActivityEvent';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import {
  DropQuoteNotificationData,
  DropReplyNotificationData
} from '@/notifications/user-notification.types';
import { userNotifier, UserNotifier } from '@/notifications/user.notifier';
import {
  activityRecorder,
  ActivityRecorder
} from '@/activity/activity.recorder';
import { profileActivityLogsDb } from '@/profileActivityLogs/profile-activity-logs.db';
import {
  profileProxyApiService,
  ProfileProxyApiService
} from '@/api/proxies/proxy.api.service';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { deleteDrop, DeleteDropUseCase } from './delete-drop.use-case';
import { dropVotingDb, DropVotingDb } from '@/api/drops/drop-voting.db';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { identitiesDb } from '@/identities/identities.db';
import { numbers } from '@/numbers';
import { collections } from '@/collections';
import { metricsRecorder, MetricsRecorder } from '@/metrics/MetricsRecorder';
import {
  userGroupsService,
  UserGroupsService
} from '@/api/community-members/user-groups.service';
import { wavesApiDb, WavesApiDb } from '@/api/waves/waves.api.db';
import {
  DropNftLinkInsertModel,
  dropNftLinksDb,
  DropNftLinksDb
} from '@/drops/drop-nft-links.db';
import {
  artCurationTokenWatchService,
  ArtCurationTokenWatchService
} from '@/art-curation/art-curation-token-watch.service';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';
import { extractUrlCandidatesFromText } from '@/nft-links/nft-link-candidates';
import { validateLinkUrl } from '@/nft-links/nft-link-resolver.validator';
import { env } from '@/env';
import {
  getUserMediaOrigin,
  isAcceptedMediaOrigin,
  DEVS_6529_MENTION,
  DEVS_6529_MENTION_TOKEN,
  DROP_FORGE_ALERT_MENTION_TOKEN,
  UUID_REGEX,
  WALLET_REGEX
} from '@/constants';
import { getEthereumRpcClient } from '@/ethereum-rpc/ethereum-rpc-client';
import { profilesService } from '@/profiles/profiles.service';
import { isApproveWaveClosed } from '@/waves/wave-approve.helpers';
import { attachmentsDb, AttachmentsDb } from '@/attachments/attachments.db';
import {
  dropMediaUploadsDb,
  DropMediaUploadsDb
} from '@/drops/drop-media-uploads.db';
import {
  DropMediaUploadEntity,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import {
  isWaveChatSlowModeActive,
  isWaveChatSlowModeExempt
} from '@/waves/wave-chat-slow-mode.helpers';
import {
  canReplyInWaveChat,
  isCollapsedWaveReply
} from '@/waves/wave-chat-replies.helpers';
import { isWaveCreatorOrAdmin } from '@/waves/wave-admin.helpers';
import { parseDecentralizedMediaRef } from '@/decentralized-media/decentralized-media';
import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import {
  dropWriteOutboxDb as defaultDropWriteOutboxDb,
  DropWriteOutboxDb
} from '@/drops/drop-write-outbox.db';
import {
  DeferredDropNotifications,
  DROP_WRITE_OUTBOX_PAYLOAD_VERSION,
  DropWriteOutboxPayload,
  DropWriteResult
} from '@/drops/drop-write-outbox.types';
import {
  getPrePublicationContentFingerprint,
  PrePublicationEvaluateOptions,
  prePublicationModerationService,
  PrePublicationModerationService
} from '@/content-moderation/pre-publication-moderation.service';
import {
  contentModerationDb,
  ContentModerationDb
} from '@/content-moderation/content-moderation.db';
import { validateMainStageMediaSize } from '@/drops/main-stage-media-validator';
import {
  moderationReviewDb,
  moderationConflict,
  assertModerationPermitReplay
} from '@/content-moderation/moderation-review.db';
import { moderationFingerprint } from '@/content-moderation/moderation-review.types';
import { Competition } from '@/competitions/competition.types';
import {
  isNativeEntryContentPermit,
  NativeEntryContentPermit
} from '@/competitions/competition-entry-content';
import {
  CompetitionEntryDropHooks,
  competitionEntryDropHooks
} from '@/competitions/competition-entry-drop-hooks';
import {
  waveDropMetricsRefreshService,
  WaveDropMetricsDirtyRefreshReason
} from '@/drops/wave-drop-metrics-refresh.service';

const TENOR_CHAT_LINK_ORIGIN = 'https://media.tenor.com';
const GIPHY_CHAT_LINK_HOST_REGEX = /^media\d*\.giphy\.com$/;
const ALLOWED_GIF_CHAT_LINK_EXTENSION_REGEX = /\.(?:gif|mp4|jpg|webp)$/i;
const MISSING_DEVELOPER_MENTION_WARNING_INTERVAL_MS = 5 * 60 * 1000;

interface DropRelationshipNotifications {
  readonly replyNotification: DropReplyNotificationData | null;
  readonly quoteNotifications: DropQuoteNotificationData[];
}

export type PrePublicationPreparation =
  | {
      readonly dropId: string;
      readonly operation: 'CREATE' | 'UPDATE';
      readonly authorProfileId: string;
      readonly contentFingerprint: string;
      readonly reviewItemId?: string;
      readonly permitGeneration?: number;
      readonly authenticationContext?: RequestContext['authenticationContext'];
      readonly requestId?: string;
      readonly currentRevision?: string | null;
    }
  | { readonly trustedSystem: true };

const GROUP_MENTION_TOKENS: Readonly<Record<DropGroupMention, string>> = {
  [DropGroupMention.ALL]: 'all',
  [DropGroupMention.CONTRIBUTORS]: 'contributors',
  [DropGroupMention.ADMINS]: 'admins',
  [DropGroupMention.DEVS_6529]: DEVS_6529_MENTION_TOKEN,
  [DropGroupMention.DROPS_6529]: DROP_FORGE_ALERT_MENTION_TOKEN
};
const ADMIN_ONLY_GROUP_MENTIONS = [
  DropGroupMention.ALL,
  DropGroupMention.CONTRIBUTORS
] as const;
const ESCALATION_GROUP_MENTIONS = new Set<DropGroupMention>([
  DropGroupMention.ADMINS,
  DropGroupMention.DEVS_6529,
  DropGroupMention.DROPS_6529
]);

function createGroupMentionPattern(token: string): RegExp {
  return new RegExp(`(^|[^a-z0-9_@])@${token}(?![a-z0-9_@])`, 'i');
}

const GROUP_MENTION_PATTERNS: Readonly<Record<DropGroupMention, RegExp>> = {
  [DropGroupMention.DROPS_6529]: createGroupMentionPattern(
    DROP_FORGE_ALERT_MENTION_TOKEN
  ),
  [DropGroupMention.ALL]: createGroupMentionPattern(
    GROUP_MENTION_TOKENS[DropGroupMention.ALL]
  ),
  [DropGroupMention.CONTRIBUTORS]: createGroupMentionPattern(
    GROUP_MENTION_TOKENS[DropGroupMention.CONTRIBUTORS]
  ),
  [DropGroupMention.ADMINS]: createGroupMentionPattern(
    GROUP_MENTION_TOKENS[DropGroupMention.ADMINS]
  ),
  [DropGroupMention.DEVS_6529]: createGroupMentionPattern(
    GROUP_MENTION_TOKENS[DropGroupMention.DEVS_6529]
  )
};

function hasGroupMentionToken(
  content: string | null,
  mentionedGroup: DropGroupMention
): boolean {
  return GROUP_MENTION_PATTERNS[mentionedGroup].test(content ?? '');
}

export function normalizeDropGroupMentions({
  parts
}: {
  parts: readonly Pick<CreateOrUpdateDropPartModel, 'content'>[];
}): DropGroupMention[] {
  return Object.values(DropGroupMention).filter((mentionedGroup) =>
    parts.some((part) => hasGroupMentionToken(part.content, mentionedGroup))
  );
}

function isActiveIdentityNomination(nomination: { has_won: boolean }): boolean {
  return !nomination.has_won;
}

function parseDropMediaUrl(url: string): URL {
  try {
    return new URL(url);
  } catch {
    throw new BadRequestException(`Invalid media url ${url}`);
  }
}

export function validateDropMediaAttachment({
  mimeType,
  url,
  dropType
}: {
  mimeType: string;
  url: string;
  dropType: DropType;
}): void {
  const parsedUrl = parseDropMediaUrl(url);

  if (
    mimeType === 'model/gltf-binary' &&
    !parsedUrl.pathname.toLowerCase().endsWith('.glb')
  ) {
    throw new BadRequestException('GLB media must use a .glb filename');
  }

  if (
    mimeType.startsWith('image/') ||
    mimeType.startsWith('video/') ||
    mimeType.startsWith('audio/') ||
    mimeType === 'model/gltf-binary'
  ) {
    if (!isAcceptedMediaOrigin(parsedUrl.origin)) {
      throw new BadRequestException(
        `Media needs to come from ${getUserMediaOrigin()}`
      );
    }
    return;
  }

  if (mimeType === 'text/html') {
    if (!isDecentralizedHtmlMediaUrl(url)) {
      throw new BadRequestException(
        `text/html needs to be served from IPFS, IPNS, or Arweave`
      );
    }
    return;
  }

  throw new BadRequestException(`Unsupported mime type ${mimeType}`);
}

function isDecentralizedHtmlMediaUrl(url: string): boolean {
  const ref = parseDecentralizedMediaRef(url);
  return (
    ref?.protocol === 'ipfs' ||
    ref?.protocol === 'ipns' ||
    ref?.protocol === 'arweave'
  );
}

type PreResolvedEnsIdentityNomination = Readonly<{
  normalizedEnsName: string;
  normalizedWallet: string;
}>;

type ResolvedMentionedUsers = Readonly<{
  mentionEntities: Omit<DropMentionEntity, 'id'>[];
  mentionedUserIds: string[];
}>;

export function sanitizeDropStructuredFields(
  model: CreateOrUpdateDropModel
): CreateOrUpdateDropModel {
  const title = model.title?.trim() ?? null;
  return {
    ...model,
    title: title === '' ? null : title,
    metadata: model.metadata
      .map((metadata) => ({
        ...metadata,
        data_key: metadata.data_key.trim(),
        data_value: metadata.data_value.trim()
      }))
      .filter(
        (metadata) => metadata.data_key !== '' && metadata.data_value !== ''
      )
  };
}

/**
 * The moderation context of a drop write: the drop, without how it is
 * written (its preset id, the notify flag). A signed post's id follows its
 * event, and a resend after review is signed anew: the id must not set it
 * apart from the review it passed.
 */
export function dropModerationFingerprint(
  model: CreateOrUpdateDropModel
): string {
  const {
    new_drop_id: _newDropId,
    notify: _notify,
    ...drop
  } = sanitizeDropStructuredFields(model);
  return moderationFingerprint(drop);
}

export class CreateOrUpdateDropUseCase {
  // Intentionally throttled per warm Lambda container, not per wave. One
  // warning is enough to surface the shared missing environment configuration.
  private nextMissingDeveloperMentionWarningAt = 0;
  private readonly logger = Logger.get(CreateOrUpdateDropUseCase.name);

  public constructor(
    private readonly dropsDb: DropsDb,
    _dropVotingDb: DropVotingDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly wavesApiDb: WavesApiDb,
    private readonly userNotifier: UserNotifier,
    private readonly activityRecorder: ActivityRecorder,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly proxyService: ProfileProxyApiService,
    private readonly deleteDropUseCase: DeleteDropUseCase,
    private readonly metricsRecorder: MetricsRecorder,
    private readonly dropNftLinksDb: DropNftLinksDb,
    private readonly artCurationTokenWatchService: ArtCurationTokenWatchService,
    private readonly attachmentsDb: AttachmentsDb,
    private readonly dropMediaUploadsDb: DropMediaUploadsDb,
    private readonly moderationService: Pick<
      PrePublicationModerationService,
      'evaluate' | 'assertPostingAllowed'
    > = prePublicationModerationService,
    private readonly moderationDb: Pick<
      ContentModerationDb,
      'filterBlockedNotificationRows'
    > = contentModerationDb,
    private readonly entryHooks: CompetitionEntryDropHooks = competitionEntryDropHooks,
    private readonly dropWriteOutboxDb: DropWriteOutboxDb = defaultDropWriteOutboxDb
  ) {}

  public async countAllMentionRecipients(
    waveId: string,
    ctx: RequestContext
  ): Promise<number> {
    const auth = ctx.authenticationContext;
    const authorId = auth?.getActingAsId();
    if (
      !authorId ||
      !auth?.hasRightsTo(ProfileProxyActionType.CREATE_DROP_TO_WAVE)
    ) {
      throw new ForbiddenException('Posting rights are required');
    }
    const [wave, groups] = await Promise.all([
      this.wavesApiDb.findWaveById(waveId, ctx.connection),
      this.userGroupsService.getGroupsUserIsEligibleFor(authorId, ctx.timer)
    ]);
    const visibleWave = await assertWaveAndParentVisibleOrThrow({
      wave,
      groupsUserIsEligibleFor: groups,
      message: 'Wave not found',
      wavesApiDb: this.wavesApiDb,
      ctx
    });
    if (
      visibleWave.created_by !== authorId &&
      !(
        visibleWave.admin_group_id &&
        groups.includes(visibleWave.admin_group_id)
      )
    ) {
      throw new ForbiddenException(
        'Only wave creators or admins can mention @all'
      );
    }
    const connection = ctx.connection;
    const followers =
      await this.identitySubscriptionsDb.findWaveFollowersEligibleForDropNotifications(
        { waveId, authorId, mentionedGroups: [DropGroupMention.ALL] },
        connection
      );
    const recipients = await this.filterIdentityIdsEligibleToReadWave(
      visibleWave,
      followers
        .filter((follower) => follower.has_group_mention)
        .map((follower) => follower.identity_id),
      { timer: ctx.timer, connection }
    );
    return this.userNotifier.countMentionRecipients(recipients, authorId, ctx);
  }

  /**
   * Persistence-boundary guard shared by every caller (API requests as well as
   * the Lambda loops that post drops): bounded structure first, so the content
   * checks below only ever walk a bounded number of parts.
   */
  private assertDropLimits(model: CreateOrUpdateDropModel): void {
    const payloadViolation = getDropPayloadLimitViolation(model);
    if (payloadViolation) {
      throw new BadRequestException(
        formatDropPayloadLimitViolation(payloadViolation)
      );
    }
    const contentViolation = getDropContentLimitViolation(model.parts);
    if (contentViolation) {
      throw new BadRequestException(
        formatDropContentLimitViolation(contentViolation)
      );
    }
  }

  private getRequiredAuthorId(model: CreateOrUpdateDropModel): string {
    const authorId = model.author_id;
    if (!authorId) {
      throw new BadRequestException(`author_id is required`);
    }
    return authorId;
  }

  private getRequiredDropId(model: CreateOrUpdateDropModel): string {
    const dropId = model.drop_id;
    if (!dropId) {
      throw new BadRequestException(`drop_id is required`);
    }
    return dropId;
  }

  private normalizeMentionedGroups(
    model: CreateOrUpdateDropModel
  ): CreateOrUpdateDropModel {
    return {
      ...model,
      // Content is the source of truth on creates and edits. The update path
      // deletes the old rows before insertDropGroupMentions persists this
      // freshly derived set, so removed tokens do not leave stale metadata.
      mentioned_groups: normalizeDropGroupMentions({
        parts: model.parts
      })
    };
  }

  private async isOrdinaryChatMutation(
    model: CreateOrUpdateDropModel,
    connection: ConnectionWrapper<any>
  ): Promise<boolean> {
    if (model.drop_type !== DropType.CHAT) return false;
    const dropId = model.drop_id;
    if (!dropId) return true;
    // An edit's client-supplied type must not bypass a competition source lock.
    const existing = await readLegacyMutationSource(() =>
      this.dropsDb.findDropById(dropId, connection)
    );
    return existing?.drop_type === DropType.CHAT;
  }

  public async execute(
    model: CreateOrUpdateDropModel,
    isDescriptionDrop: boolean,
    {
      timer,
      connection,
      preResolvedIdentityNomination,
      bypassChatLinkRestrictions,
      bypassChatSlowModeRestrictions,
      nativeEntryContent,
      prePublication,
      useOutbox = false,
      recheckWavesFreeze
    }: {
      timer?: Timer;
      connection: ConnectionWrapper<any>;
      preResolvedIdentityNomination?: PreResolvedEnsIdentityNomination | null;
      bypassChatLinkRestrictions?: boolean;
      bypassChatSlowModeRestrictions?: boolean;
      nativeEntryContent?: NativeEntryContentPermit;
      prePublication: PrePublicationPreparation;
      /**
       * Waves 1.8: leave notifications, metric rollups, wave metrics and the
       * score dirty mark to the post outbox instead of doing them here.
       */
      useOutbox?: boolean;
      /**
       * The caller's waves freeze check, run again after this drop's last
       * lock (wave creation passes it for the wave's description drop).
       */
      recheckWavesFreeze?: () => void | Promise<void>;
    }
  ): Promise<DropWriteResult> {
    this.assertDropLimits(model);
    if (
      nativeEntryContent &&
      !isNativeEntryContentPermit(nativeEntryContent, model, connection)
    )
      throw new ForbiddenException('Invalid native entry content permission');
    // Chat persistence skips legacy voting rows as well as the owner fence.
    // Edits use the stored source type and lock entry memberships before cleanup.
    // Native entry commands already hold their own competition lock.
    // A native entry's own edit command holds the decision lock and keeps
    // the entry's content revision, votes and events itself.
    const editsByDropUpdate = !!model.drop_id && !nativeEntryContent;
    const ownerFree =
      !!nativeEntryContent ||
      (await this.isOrdinaryChatMutation(model, connection));
    // A legacy entry (a participatory or winner drop) is a decision write:
    // while waves move to the 6529 chain, one in a moving wave is held as it
    // stood at the freeze. Native entries were checked under their
    // competition's lock.
    if (!ownerFree)
      await assertDecisionWritable({ wave_id: model.wave_id }, { connection });
    const freezeCheck = ownerFree
      ? recheckWavesFreeze
      : () =>
          assertDecisionWritable({ wave_id: model.wave_id }, { connection });
    const withOwner: typeof withLegacyPrimaryMutation = ownerFree
      ? async (_waveId, _ctx, action) => action(null)
      : withLegacyPrimaryMutation;
    return withOwner(
      model.wave_id,
      { timer, connection },
      async (nativeOwner) => {
        // The owner lock can wait past the freeze: check again before writing.
        if (!ownerFree)
          await assertDecisionWritable(
            { wave_id: model.wave_id },
            { connection }
          );
        let resolvedModel = sanitizeDropStructuredFields(model);
        timer?.start(`${CreateOrUpdateDropUseCase.name}->execute`);
        let authorId = resolvedModel.author_id;
        if (!authorId) {
          const authorIdentity = resolvedModel.author_identity;
          const resolvedAuthorId =
            await identityFetcher.getProfileIdByIdentityKeyOrThrow(
              {
                identityKey: authorIdentity
              },
              {}
            );
          resolvedModel = { ...resolvedModel, author_id: resolvedAuthorId };
          authorId = resolvedAuthorId;
        }
        if (!!resolvedModel.proxy_identity && !resolvedModel.proxy_id) {
          const proxyIdentity = resolvedModel.proxy_identity;
          const resolvedProxyId =
            await identityFetcher.getProfileIdByIdentityKeyOrThrow(
              {
                identityKey: proxyIdentity
              },
              {}
            );
          const hasRequiredProxyAction =
            await this.proxyService.hasActiveProxyAction({
              granted_by_profile_id: authorId,
              granted_to_profile_id: resolvedProxyId,
              action: ProfileProxyActionType.CREATE_DROP_TO_WAVE
            });
          if (!hasRequiredProxyAction) {
            throw new BadRequestException(
              `Identity ${resolvedModel.author_identity} hasn't allowed identity ${resolvedModel.proxy_identity} to create drops on it's behalf`
            );
          }
          resolvedModel = { ...resolvedModel, proxy_id: resolvedProxyId };
        }
        const entryCtx: RequestContext = {
          timer,
          connection,
          authenticationContext:
            'trustedSystem' in prePublication
              ? undefined
              : prePublication.authenticationContext
        };
        const entryEdit = editsByDropUpdate
          ? await this.entryHooks.prepareUpdate(
              resolvedModel,
              (competition) =>
                this.normalizeNativeEntryIdentity(
                  resolvedModel,
                  competition,
                  preResolvedIdentityNomination,
                  entryCtx
                ),
              entryCtx
            )
          : undefined;
        const contentPermit = nativeEntryContent ?? entryEdit?.permit;
        const isNativeEntryContent = isNativeEntryContentPermit(
          contentPermit,
          resolvedModel,
          connection
        );
        if (contentPermit && (!isNativeEntryContent || isDescriptionDrop))
          throw new Error('Invalid native entry content authorization');
        const result = await this.createOrUpdateDrop(
          resolvedModel,
          isDescriptionDrop,
          {
            timer,
            connection,
            preResolvedIdentityNomination,
            bypassChatLinkRestrictions:
              bypassChatLinkRestrictions || isNativeEntryContent,
            bypassChatSlowModeRestrictions:
              bypassChatSlowModeRestrictions || isNativeEntryContent,
            isNativeEntryContent,
            nativeCompetitionId: contentPermit?.competitionId,
            prePublication,
            useOutbox,
            freezeCheck
          }
        );
        const collaborationNotificationIds =
          await memeCollaborationsService.onWrite(
            resolvedModel,
            result.drop_id,
            entryCtx,
            contentPermit?.competitionId ??
              (!resolvedModel.drop_id &&
              !isDescriptionDrop &&
              resolvedModel.drop_type === DropType.PARTICIPATORY
                ? nativeOwner?.id
                : undefined)
          );
        result.pending_push_notification_ids.push(
          ...collaborationNotificationIds
        );
        if (entryEdit?.entries.length) {
          const drop = await this.dropsDb.findDropById(
            result.drop_id,
            connection
          );
          if (!drop) throw new Error('Updated entry drop is missing');
          await this.entryHooks.recordUpdate(
            entryEdit,
            drop,
            authorId!,
            entryCtx
          );
        }
        if (
          nativeOwner &&
          !nativeEntryContent &&
          model.drop_type === DropType.PARTICIPATORY
        ) {
          await readLegacyMutationSource(async () => {
            const db = dbSupplier(),
              entryId = legacyCompetitionEntryId(
                nativeOwner.id,
                result.drop_id
              );
            if (model.drop_id) {
              if (!entryEdit?.entries.length)
                await db.execute(
                  `delete lb from ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} lb
                   where lb.competition_id=:id and lb.drop_id=:dropId
                     and lb.published_at is not null
                     and not exists (select 1 from ${COMPETITION_ENTRIES_TABLE} e
                       where e.competition_id=lb.competition_id and e.drop_id=lb.drop_id)`,
                  { id: nativeOwner.id, dropId: result.drop_id },
                  { wrappedConnection: entryCtx.connection }
                );
              for (const table of [
                COMPETITION_VOTES_TABLE,
                COMPETITION_ENTRY_RUNTIME_TABLE
              ])
                await db.execute(
                  `delete from ${table} where competition_id=:id and entry_id=:entryId`,
                  { id: nativeOwner.id, entryId },
                  { wrappedConnection: entryCtx.connection }
                );
            }
            const drop = await this.dropsDb.findDropById(
              result.drop_id,
              connection
            );
            if (!drop) throw new Error('Competition content is missing');
            if (!model.drop_id) {
              const entry = {
                id: entryId,
                wave_id: nativeOwner.wave_id,
                competition_id: nativeOwner.id,
                drop_id: drop.id,
                submitter_id: drop.author_id,
                status: CompetitionEntryStatus.ACTIVE,
                config_version: Number(nativeOwner.config_version),
                submitted_at: Number(drop.created_at),
                rank: null,
                won_at: null,
                decision_id: null
              };
              await competitionEntryRepository.insert(entry, entryCtx);
              const content = await competitionEntryRepository.loadDropContent(
                drop,
                entryCtx
              );
              await competitionEntryRepository.saveContent(
                entry,
                content,
                drop.author_id,
                undefined,
                entryCtx
              );
              await this.artCurationTokenWatchService.registerDrop(
                {
                  dropId: drop.id,
                  waveId: drop.wave_id,
                  dropType: DropType.PARTICIPATORY,
                  links: await this.dropNftLinksDb.findByDropId(
                    drop.id,
                    connection
                  )
                },
                entryCtx
              );
            }
          });
          await nativeCompetitionRuntimeService.refreshCompetition(
            nativeOwner.id,
            Date.now(),
            entryCtx
          );
        }
        return result;
      }
    );
  }

  public async normalizeNativeEntryIdentity(
    model: CreateOrUpdateDropModel,
    competition: Competition,
    preResolvedIdentityNomination:
      | PreResolvedEnsIdentityNomination
      | null
      | undefined,
    ctx: RequestContext
  ): Promise<void> {
    if (
      competition.participation.submission_type !== WaveSubmissionType.IDENTITY
    )
      return;
    const nominations = model.metadata.filter(
      (item) => item.data_key === 'identity'
    );
    if (nominations.length !== 1 || !nominations[0].data_value.trim())
      throw new BadRequestException(
        'Identity entries require exactly one non-empty identity metadata item'
      );
    const strategy = competition.participation.identity_submission_strategy;
    if (
      !Object.values(WaveIdentitySubmissionStrategy).includes(
        strategy as WaveIdentitySubmissionStrategy
      )
    )
      throw new BadRequestException(
        'Decision identity submission strategy is misconfigured'
      );
    const profileId = await this.resolveIdentityNominationProfileId(
      nominations[0].data_value,
      { ...ctx, connection: ctx.connection!, preResolvedIdentityNomination }
    );
    this.verifyIdentitySubmissionWhoCanBeSubmitted({
      submittingProfileId: this.getRequiredAuthorId(model),
      nominatedProfileId: profileId,
      strategy: strategy as WaveIdentitySubmissionStrategy
    });
    model.metadata[model.metadata.indexOf(nominations[0])] = {
      data_key: 'identity',
      data_value: profileId
    };
  }

  public async preparePrePublication(
    model: CreateOrUpdateDropModel,
    ctx: RequestContext,
    options: PrePublicationEvaluateOptions = {}
  ): Promise<PrePublicationPreparation> {
    const sanitizedModel = sanitizeDropStructuredFields(model);
    const operation: 'CREATE' | 'UPDATE' =
      sanitizedModel.drop_id === null ? 'CREATE' : 'UPDATE';
    const dropId =
      sanitizedModel.drop_id ?? sanitizedModel.new_drop_id ?? randomUUID();
    const authorProfileId = this.getRequiredAuthorId(sanitizedModel);
    const currentRevision = sanitizedModel.drop_id
      ? await moderationReviewDb.currentRevision(
          {
            subject_type: 'DROP',
            subject_id: sanitizedModel.drop_id,
            published_subject_id: null
          } as Parameters<typeof moderationReviewDb.currentRevision>[0],
          ctx
        )
      : null;
    const moderationInput = {
      dropId,
      authorProfileId,
      operation,
      title: sanitizedModel.title,
      waveId: sanitizedModel.wave_id,
      currentRevision,
      contextFingerprint: dropModerationFingerprint(sanitizedModel),
      // File attachment contents intentionally remain in their existing
      // asynchronous validation pipeline and are not inspected here.
      parts: sanitizedModel.parts.map((part) => ({ content: part.content }))
    };
    const review = await this.moderationService.evaluate(
      moderationInput,
      {
        ...ctx,
        connection: undefined
      },
      options
    );
    return {
      dropId,
      operation,
      authorProfileId,
      contentFingerprint: getPrePublicationContentFingerprint(moderationInput),
      reviewItemId: review?.itemId,
      permitGeneration: review?.permitGeneration,
      authenticationContext: ctx.authenticationContext,
      requestId: ctx.moderationRequestId,
      currentRevision
    };
  }

  /**
   * Read-only checks that a new drop can be posted in its wave: the wave
   * exists, the drop type fits the wave, chat is enabled for chat drops, and
   * the author is in the wave's chat or participation group (or the wave has
   * open replies). The transactional write repeats the full validation; this
   * only lets the create path reject before the pre-publication evaluator.
   */
  public async assertCanCreateDropInWave(
    model: CreateOrUpdateDropModel,
    ctx: RequestContext
  ): Promise<void> {
    const sanitizedModel = sanitizeDropStructuredFields(model);
    if (sanitizedModel.drop_id !== null) {
      return;
    }
    const authorId = this.getRequiredAuthorId(sanitizedModel);
    const [wave, groupIdsUserIsEligibleFor] = await Promise.all([
      this.wavesApiDb.findById(sanitizedModel.wave_id, ctx.connection),
      this.userGroupsService.getGroupsUserIsEligibleFor(authorId, ctx.timer)
    ]);
    if (!wave) {
      throw new BadRequestException(`Wave ${sanitizedModel.wave_id} not found`);
    }
    if (
      wave.type === WaveType.CHAT &&
      sanitizedModel.drop_type !== DropType.CHAT
    ) {
      throw new BadRequestException('Chat waves only allow chat drops');
    }
    if (sanitizedModel.drop_type === DropType.CHAT && !wave.chat_enabled) {
      throw new ForbiddenException(`Chat drops are not allowed in this wave`);
    }
    const groupId =
      sanitizedModel.drop_type === DropType.PARTICIPATORY
        ? wave.participation_group_id
        : wave.chat_group_id;
    if (
      groupId &&
      !groupIdsUserIsEligibleFor.includes(groupId) &&
      !(await this.isOpenReplyAllowed(
        { model: sanitizedModel, wave, groupIdsUserIsEligibleFor },
        ctx.connection as ConnectionWrapper<any>
      ))
    ) {
      throw new ForbiddenException(`User is not eligible for this wave`);
    }
  }

  public async preResolveIdentityNomination(
    model: CreateOrUpdateDropModel,
    { timer }: { timer?: Timer }
  ): Promise<PreResolvedEnsIdentityNomination | null> {
    const sanitizedModel = sanitizeDropStructuredFields(model);
    timer?.start(
      `${CreateOrUpdateDropUseCase.name}->preResolveIdentityNomination`
    );
    try {
      if (
        sanitizedModel.drop_type !== DropType.PARTICIPATORY &&
        (!sanitizedModel.drop_id ||
          !(await this.entryHooks.hasActiveEntry(sanitizedModel.drop_id, {
            timer
          })))
      )
        return null;

      const identityMetadatas = sanitizedModel.metadata.filter(
        (it) => it.data_key === 'identity'
      );
      if (identityMetadatas.length !== 1) {
        return null;
      }

      const nominationInput = identityMetadatas[0]!.data_value.trim();
      if (!nominationInput.length) {
        return null;
      }

      const normalizedInput = nominationInput.toLowerCase();
      if (!normalizedInput.endsWith('.eth')) {
        return null;
      }

      const resolvedWallet =
        await getEthereumRpcClient().resolveName(normalizedInput);
      if (!resolvedWallet) {
        throw new BadRequestException(
          `ENS name ${nominationInput} could not be resolved`
        );
      }

      const normalizedWallet = resolvedWallet.toLowerCase();
      if (!WALLET_REGEX.exec(normalizedWallet)) {
        throw new BadRequestException(
          `ENS name ${nominationInput} resolved to invalid wallet ${resolvedWallet}`
        );
      }

      return {
        normalizedEnsName: normalizedInput,
        normalizedWallet
      };
    } finally {
      timer?.stop(
        `${CreateOrUpdateDropUseCase.name}->preResolveIdentityNomination`
      );
    }
  }

  private async createOrUpdateDrop(
    model: CreateOrUpdateDropModel,
    isDescriptionDrop: boolean,
    {
      timer,
      connection,
      preResolvedIdentityNomination,
      bypassChatLinkRestrictions,
      bypassChatSlowModeRestrictions,
      isNativeEntryContent = false,
      nativeCompetitionId,
      prePublication,
      useOutbox = false,
      freezeCheck
    }: {
      timer?: Timer;
      connection: ConnectionWrapper<any>;
      preResolvedIdentityNomination?: PreResolvedEnsIdentityNomination | null;
      bypassChatLinkRestrictions?: boolean;
      bypassChatSlowModeRestrictions?: boolean;
      isNativeEntryContent?: boolean;
      nativeCompetitionId?: string;
      prePublication: PrePublicationPreparation;
      useOutbox?: boolean;
      /** Throws while the freeze holds this write; run after the last lock. */
      freezeCheck?: () => void | Promise<void>;
    }
  ): Promise<DropWriteResult> {
    this.assertDropLimits(model);
    if (!('trustedSystem' in prePublication)) {
      const tx = {
        timer,
        connection,
        moderationRequestId: prePublication.requestId,
        moderationPermitGeneration: prePublication.permitGeneration,
        authenticationContext: prePublication.authenticationContext
      };
      await moderationReviewDb.lockProfile(this.getRequiredAuthorId(model), tx);
      if (model.drop_id) await moderationReviewDb.lockDrop(model.drop_id, tx);
      if (prePublication.reviewItemId) {
        const reviewed = await moderationReviewDb.get(
          prePublication.reviewItemId,
          tx,
          true
        );
        if (reviewed.permit_consumed_at) {
          assertModerationPermitReplay(reviewed, prePublication.requestId);
          if (
            !reviewed.published_subject_id ||
            reviewed.author_profile_id !== model.author_id
          )
            moderationConflict();
          return {
            drop_id: reviewed.published_subject_id,
            replayed: true,
            pending_push_notification_ids: [],
            dm_unread_recipient_ids: []
          };
        }
      }
      await this.moderationService.assertPostingAllowed(
        this.getRequiredAuthorId(model),
        tx
      );
    }
    if (model.drop_type === DropType.WINNER) {
      throw new BadRequestException(`Can't modify a winner drop`);
    }
    const normalizedModel = this.normalizeMentionedGroups(model);
    const preExistingGroupMentions =
      normalizedModel.drop_id !== null &&
      normalizedModel.mentioned_groups.includes(DropGroupMention.CONTRIBUTORS)
        ? await this.dropsDb.getDropGroupMentions(
            normalizedModel.drop_id,
            connection
          )
        : [];
    const { validatedModel, groupIdsUserIsEligibleFor } =
      await this.validateReferences(normalizedModel, isDescriptionDrop, {
        timer,
        connection,
        preResolvedIdentityNomination,
        preExistingGroupMentions,
        isNativeEntryContent
      });
    const authorId = this.getRequiredAuthorId(validatedModel);
    const preExistingDropId = validatedModel.drop_id;
    const wave = await this.wavesApiDb.findById(
      validatedModel.wave_id,
      connection
    );
    if (!wave) {
      throw new BadRequestException(`Wave ${validatedModel.wave_id} not found`);
    }
    if (
      !isNativeEntryContent &&
      wave.type === WaveType.CHAT &&
      validatedModel.drop_type !== DropType.CHAT
    ) {
      throw new BadRequestException('Chat waves only allow chat drops');
    }
    this.verifyChatLinksAreAllowed({
      isDescriptionDrop,
      wave,
      model: validatedModel,
      groupIdsUserIsEligibleFor,
      bypassChatLinkRestrictions
    });
    if (
      !isDescriptionDrop &&
      preExistingDropId === null &&
      validatedModel.drop_type === DropType.CHAT &&
      isWaveChatSlowModeActive(wave)
    ) {
      await this.verifyChatSlowModeLimitations(
        {
          isDescriptionDrop,
          wave,
          model: validatedModel,
          groupIdsUserIsEligibleFor,
          bypassChatSlowModeRestrictions
        },
        { timer, connection }
      );
    }
    const operation = preExistingDropId === null ? 'CREATE' : 'UPDATE';
    const candidateDropId =
      'trustedSystem' in prePublication
        ? (preExistingDropId ?? validatedModel.new_drop_id ?? randomUUID())
        : prePublication.dropId;
    if (
      !('trustedSystem' in prePublication) &&
      (prePublication.operation !== operation ||
        (preExistingDropId !== null && candidateDropId !== preExistingDropId) ||
        prePublication.authorProfileId !== authorId ||
        prePublication.contentFingerprint !==
          getPrePublicationContentFingerprint({
            title: validatedModel.title,
            parts: validatedModel.parts
          }))
    ) {
      throw new Error('Pre-publication preparation does not match drop write');
    }
    let dropId: string;
    if (!('trustedSystem' in prePublication) && prePublication.reviewItemId) {
      const tx = {
        timer,
        connection,
        moderationRequestId: prePublication.requestId,
        moderationPermitGeneration: prePublication.permitGeneration,
        authenticationContext: prePublication.authenticationContext
      };
      const reviewed = await moderationReviewDb.get(
        prePublication.reviewItemId,
        tx,
        true
      );
      const current = preExistingDropId
        ? await moderationReviewDb.currentRevision(reviewed, tx)
        : null;
      if (current !== (prePublication.currentRevision ?? null))
        moderationConflict();
      const replay = await moderationReviewDb.consume(
        prePublication.reviewItemId,
        candidateDropId,
        tx
      );
      if (replay)
        return {
          drop_id: replay,
          replayed: true,
          pending_push_notification_ids: [],
          dm_unread_recipient_ids: []
        };
    }
    // The profile, drop and review locks above can wait past the waves
    // freeze: check again right before the first drop write.
    await freezeCheck?.();
    let pendingPushNotificationIds: number[] = [];
    let dmUnreadRecipientIds: string[] = [];
    // Waves 1.8: filled by insertAllDropComponents when the outbox is used.
    const deferred: { notifications?: DeferredDropNotifications } = {};
    if (preExistingDropId) {
      dropId = preExistingDropId;
      const dropBeforeUpdate = await this.dropsDb.findDropById(
        dropId,
        connection,
        true
      );
      if (dropBeforeUpdate === null) {
        throw new NotFoundException(`Drop ${dropId} not found`);
      }
      if (dropBeforeUpdate.wave_id !== validatedModel.wave_id) {
        throw new BadRequestException("Can't change wave of a drop");
      }
      // Native entry content is stored as a dedicated COMPETITION drop.
      const storedDropType = isNativeEntryContent
        ? DropType.COMPETITION
        : validatedModel.drop_type;
      if (dropBeforeUpdate.drop_type !== storedDropType) {
        throw new BadRequestException("Can't change type of a drop");
      }
      if (dropBeforeUpdate.author_id !== authorId) {
        throw new ForbiddenException(
          "Only author can change it's drop. You are not the author of this drop"
        );
      }
      const dropLastTouched = Time.millis(
        dropBeforeUpdate.updated_at ?? dropBeforeUpdate.created_at
      );
      const maximumTimeAllowedForEdit = Time.millis(
        env.getIntOrNull('MAX_DROP_EDIT_TIME_MS') ?? 0
      );
      // A native entry edit is timed by its decision entry's own edit window,
      // checked under the decision lock before this write.
      if (
        !isNativeEntryContent &&
        wave.description_drop_id !== dropBeforeUpdate.id &&
        dropLastTouched.diffFromNow().gt(maximumTimeAllowedForEdit)
      ) {
        throw new ForbiddenException(
          `Drop can't be edited after ${maximumTimeAllowedForEdit}`
        );
      }
      const alreadyMentionedIdentityIds = await this.keptMentionIdentityIds(
        dropId,
        isNativeEntryContent,
        connection
      );
      await this.deleteDropUseCase.execute(
        {
          drop_id: dropId,
          deleter_identity: validatedModel.author_identity,
          deleter_id: authorId,
          deletion_purpose: 'UPDATE'
        },
        { timer, connection }
      );
      pendingPushNotificationIds = await this.insertAllDropComponents(
        {
          model: {
            ...validatedModel,
            drop_id: dropId
          },
          createdAt: dropBeforeUpdate.created_at,
          serialNo: dropBeforeUpdate.serial_no,
          updatedAt: Time.currentMillis(),
          collapseReplies: dropBeforeUpdate.collapse_replies,
          wave,
          isNativeEntryContent,
          alreadyMentionedIdentityIds,
          deferredNotifications: useOutbox ? deferred : undefined
        },
        { connection, timer }
      );
    } else {
      dropId = candidateDropId;
      const createdAt = Time.currentMillis();
      pendingPushNotificationIds = await this.insertAllDropComponents(
        {
          model: { ...validatedModel, drop_id: dropId },
          createdAt,
          serialNo: null,
          updatedAt: null,
          wave,
          isNativeEntryContent,
          deferredNotifications: useOutbox ? deferred : undefined
        },
        { connection, timer }
      );
      if (wave.is_direct_message === true) {
        const insertedDrop = await this.dropsDb.findDropById(
          dropId,
          connection
        );
        if (!insertedDrop) {
          throw new NotFoundException(`Drop ${dropId} not found after insert`);
        }
        dmUnreadRecipientIds = await this.recordDirectMessageUnreadForNewDrop(
          {
            wave,
            authorId,
            createdAt,
            serialNo: insertedDrop.serial_no
          },
          { connection, timer }
        );
      }
      if (!useOutbox) {
        // Never inside the post's transaction: see recordCreatedDropRollups.
        await this.recordCreatedDropRollups(
          {
            authorId,
            waveId: validatedModel.wave_id,
            dropType: validatedModel.drop_type
          },
          { timer, connection }
        );
      }
    }
    await this.artCurationTokenWatchService.registerDrop(
      {
        dropId,
        waveId: validatedModel.wave_id,
        dropType: validatedModel.drop_type,
        ...(nativeCompetitionId ? { competitionId: nativeCompetitionId } : {}),
        links: this.buildDropNftLinks(validatedModel)
      },
      { timer, connection }
    );
    if (!preExistingDropId && !useOutbox) {
      // After commit, never inside the post's transaction: see
      // applyCreatedDropMetricsAfterCommit.
      const createdDrop = {
        wave_id: validatedModel.wave_id,
        author_id: authorId,
        drop_type: validatedModel.drop_type
      };
      await afterCommit(connection, () =>
        this.applyCreatedDropMetricsAfterCommit(createdDrop, timer)
      );
    }
    // One unique row instead of the shared metric, wave-metric and score rows
    // and the notification inserts: the transaction holds fewer locks.
    const outboxId =
      useOutbox && deferred.notifications
        ? await this.dropWriteOutboxDb.insert(
            {
              drop_id: dropId,
              wave_id: validatedModel.wave_id,
              author_id: authorId,
              operation: preExistingDropId ? 'UPDATE' : 'CREATE',
              payload: {
                v: DROP_WRITE_OUTBOX_PAYLOAD_VERSION,
                drop_type: validatedModel.drop_type,
                notifications: deferred.notifications,
                record_created_drop: !preExistingDropId
              } satisfies DropWriteOutboxPayload
            },
            { timer, connection }
          )
        : null;
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->execute`);
    if (!('trustedSystem' in prePublication) && prePublication.reviewItemId) {
      await moderationReviewDb.setPublishedRevision(
        prePublication.reviewItemId,
        moderationFingerprint({
          title: validatedModel.title,
          parts: validatedModel.parts.map((part) => ({ content: part.content }))
        }),
        { timer, connection }
      );
    }
    await recordWebSocketEvent(
      { type: 'drop', dropId, updateType: 'DROP_UPDATE' },
      { connection, timer }
    );
    return {
      drop_id: dropId,
      pending_push_notification_ids: pendingPushNotificationIds,
      dm_unread_recipient_ids: dmUnreadRecipientIds,
      outbox_id: outboxId
    };
  }

  /**
   * The created drop's hourly rollups, after the caller's transaction (the
   * post's, or the outbox processor's) commits: see
   * MetricsRecorder.recordCreatedDropAfterCommit.
   */
  private async recordCreatedDropRollups(
    {
      authorId,
      waveId,
      dropType
    }: { authorId: string; waveId: string; dropType: DropType },
    ctx: RequestContext
  ): Promise<void> {
    await afterCommit(ctx.connection, () =>
      this.metricsRecorder.recordCreatedDropAfterCommit(
        { identityId: authorId, waveId, dropType },
        { timer: ctx.timer }
      )
    );
  }

  /**
   * Runs the work a drop write left in the post outbox (waves 1.8), inside
   * the processor's transaction: the same notifications, rollups, wave
   * metrics delta and score dirty mark the write would have done itself.
   * Returns the notification ids to push.
   */
  public async applyDropWriteOutbox(
    row: {
      drop_id: string;
      wave_id: string;
      author_id: string;
      operation: 'CREATE' | 'UPDATE';
      payload: DropWriteOutboxPayload;
    },
    ctx: RequestContext & { connection: ConnectionWrapper<any> }
  ): Promise<number[]> {
    const { payload } = row;
    const [drop, wave] = await Promise.all([
      this.dropsDb.findDropById(row.drop_id, ctx.connection),
      this.wavesApiDb.findById(row.wave_id, ctx.connection)
    ]);
    if (payload.record_created_drop) {
      // The hourly rollups count creations, so they always apply.
      await this.recordCreatedDropRollups(
        {
          authorId: row.author_id,
          waveId: row.wave_id,
          dropType: payload.drop_type
        },
        ctx
      );
      if (drop) {
        await this.dropsDb.applyInsertedDropMetricsDelta(
          {
            wave_id: row.wave_id,
            author_id: row.author_id,
            drop_type: payload.drop_type
          },
          ctx
        );
      } else {
        // Deleted before its outbox ran: the delete already subtracted a
        // drop the counts never had. Let the authoritative resync recount
        // the wave from its drops instead of adding a delta.
        await waveDropMetricsRefreshService.markWaveDropMetricsDirtyBestEffort(
          [row.wave_id],
          WaveDropMetricsDirtyRefreshReason.DROP_DELETED,
          ctx
        );
      }
    }
    await waveScoreService.markWaveScoresDirtyBestEffort(
      [row.wave_id],
      WaveScoreDirtyRefreshReason.DROP_CHANGED,
      ctx
    );
    // A drop deleted before its outbox ran gets no notifications; the delete
    // already removed any that existed.
    if (!drop || !wave) {
      return [];
    }
    const notifications = payload.notifications;
    return this.notifyWaveDropRecipients(
      {
        model: {
          ...notifications.model,
          author_identity: row.author_id
        } as CreateOrUpdateDropModel,
        wave,
        directlyMentionedIdentityIds:
          notifications.directly_mentioned_identity_ids,
        groupMentionNotificationsEnabled:
          notifications.group_mention_notifications_enabled,
        suppressFollowerNotifications:
          notifications.suppress_follower_notifications
      },
      ctx
    );
  }

  /**
   * The wave's and the author's drop counters (wave_metrics and
   * wave_dropper_metrics) for a created drop. Every post in a wave updates
   * the same wave_metrics row, so inside the post's transaction it was locked
   * until commit and one stalled post held up every post in that wave (prod,
   * 2026-11-07 20:20: the root of a 3-minute stall). After commit each upsert
   * is a short autocommit statement. If it fails, the wave is marked dirty
   * and waveDropMetricsRefreshLoop (every minute) recounts it from the drops.
   */
  private async applyCreatedDropMetricsAfterCommit(
    drop: Pick<DropEntity, 'wave_id' | 'author_id' | 'drop_type'>,
    timer?: Timer
  ): Promise<void> {
    try {
      await this.dropsDb.applyInsertedDropMetricsDelta(drop, { timer });
    } catch (error) {
      this.logger.warn(
        `Created-drop wave metrics not applied; marking the wave for a recount: ${
          (error as { code?: string } | null)?.code ?? 'error'
        }`
      );
      await waveDropMetricsRefreshService.markWaveDropMetricsDirtyBestEffort(
        [drop.wave_id],
        WaveDropMetricsDirtyRefreshReason.DROP_CHANGED,
        { timer }
      );
    }
  }

  private async recordDirectMessageUnreadForNewDrop(
    {
      wave,
      authorId,
      createdAt,
      serialNo
    }: {
      wave: WaveEntity;
      authorId: string;
      createdAt: number;
      serialNo: number;
    },
    { connection, timer }: { connection: ConnectionWrapper<any>; timer?: Timer }
  ): Promise<string[]> {
    if (wave.is_direct_message !== true) {
      return [];
    }
    const directMessageGroupId = wave.chat_group_id;
    if (!directMessageGroupId) {
      return [];
    }
    const readerIds = await this.userGroupsService.findIdentitiesInGroups(
      [directMessageGroupId],
      { timer, connection }
    );
    const candidateRecipientIds = collections.distinct(
      readerIds.filter((readerId) => readerId !== authorId)
    );
    const visibleRecipientIds =
      await this.filterDirectMessageUnreadRecipientsByVisibility(
        wave,
        candidateRecipientIds,
        { timer, connection }
      );
    const recipientRows = await this.moderationDb.filterBlockedNotificationRows(
      visibleRecipientIds.map((profileId) => ({
        identity_id: profileId,
        additional_identity_id: authorId
      })),
      connection
    );
    const recipientIds = recipientRows.map((row) => row.identity_id);
    await this.wavesApiDb.recordDirectMessageUnreadDrop(
      {
        waveId: wave.id,
        recipientIds,
        dropSerialNo: serialNo,
        dropCreatedAt: createdAt
      },
      { timer, connection }
    );
    return recipientIds;
  }

  private async filterDirectMessageUnreadRecipientsByVisibility(
    wave: WaveEntity,
    candidateRecipientIds: string[],
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<string[]> {
    const visibilityGroupIds = [wave.visibility_group_id].filter(
      (groupId): groupId is string =>
        groupId !== null && groupId !== wave.chat_group_id
    );
    if (wave.parent_wave_id) {
      const parentWave = await this.wavesApiDb.findWaveById(
        wave.parent_wave_id,
        connection
      );
      if (!parentWave) {
        this.logger.warn(
          `Cannot resolve parent wave ${wave.parent_wave_id} while recording DM unread state for wave ${wave.id}`
        );
        return [];
      }
      if (
        parentWave.visibility_group_id &&
        parentWave.visibility_group_id !== wave.chat_group_id
      ) {
        visibilityGroupIds.push(parentWave.visibility_group_id);
      }
    }
    const requiredVisibilityGroupIds = collections.distinct(visibilityGroupIds);
    if (!candidateRecipientIds.length || !requiredVisibilityGroupIds.length) {
      return candidateRecipientIds;
    }

    const visibilityMemberships =
      await this.userGroupsService.findIdentityGroupMemberships(
        {
          groupIds: requiredVisibilityGroupIds,
          profileIds: candidateRecipientIds
        },
        { timer, connection }
      );
    const visibleGroupsByProfileId = new Map<string, Set<string>>();
    for (const membership of visibilityMemberships) {
      const visibleGroupIds =
        visibleGroupsByProfileId.get(membership.profileId) ?? new Set<string>();
      visibleGroupIds.add(membership.groupId);
      visibleGroupsByProfileId.set(membership.profileId, visibleGroupIds);
    }
    return candidateRecipientIds.filter((profileId) =>
      requiredVisibilityGroupIds.every((groupId) =>
        visibleGroupsByProfileId.get(profileId)?.has(groupId)
      )
    );
  }

  private async validateReferences(
    model: CreateOrUpdateDropModel,
    isDescriptionDrop: boolean,
    {
      timer,
      connection,
      preResolvedIdentityNomination,
      preExistingGroupMentions,
      isNativeEntryContent = false
    }: {
      timer?: Timer;
      connection: ConnectionWrapper<any>;
      preResolvedIdentityNomination?: PreResolvedEnsIdentityNomination | null;
      preExistingGroupMentions: readonly DropGroupMention[];
      isNativeEntryContent?: boolean;
    }
  ): Promise<{
    validatedModel: CreateOrUpdateDropModel;
    groupIdsUserIsEligibleFor: string[];
  }> {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->validateReferences`);
    const authorId = this.getRequiredAuthorId(model);
    const groupIdsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(authorId, timer);

    const [validatedModel] = await inSequence([
      () =>
        this.verifyWaveLimitations(
          {
            model,
            groupIdsUserIsEligibleFor,
            isDescriptionDrop,
            preResolvedIdentityNomination,
            preExistingGroupMentions,
            isNativeEntryContent
          },
          { timer, connection }
        ),
      () =>
        this.verifyMentionedWaves(
          { model, groupIdsUserIsEligibleFor },
          { timer, connection }
        ),
      () =>
        this.verifyQuotedDrops(
          { model, groupIdsUserIsEligibleFor },
          { timer, connection }
        ),
      () => this.verifyReplyDrop(model, { timer, connection })
    ]);
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->validateReferences`);
    return { validatedModel, groupIdsUserIsEligibleFor };
  }

  private async verifyWaveLimitations(
    {
      isDescriptionDrop,
      model,
      groupIdsUserIsEligibleFor,
      preResolvedIdentityNomination,
      preExistingGroupMentions,
      isNativeEntryContent = false
    }: {
      isDescriptionDrop: boolean;
      model: CreateOrUpdateDropModel;
      groupIdsUserIsEligibleFor: string[];
      preResolvedIdentityNomination?: PreResolvedEnsIdentityNomination | null;
      preExistingGroupMentions: readonly DropGroupMention[];
      isNativeEntryContent?: boolean;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<CreateOrUpdateDropModel> {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->verifyWaveLimitations`);
    const waveId = model.wave_id;
    const wave = await this.wavesApiDb.findById(waveId, connection);
    if (!wave) {
      throw new BadRequestException(`Wave ${waveId} not found`);
    }
    const groupId =
      model.drop_type === DropType.PARTICIPATORY
        ? wave.participation_group_id
        : wave.chat_group_id;
    if (
      !isDescriptionDrop &&
      !isNativeEntryContent &&
      groupId &&
      !groupIdsUserIsEligibleFor.includes(groupId) &&
      !(await this.isOpenReplyAllowed(
        { model, wave, groupIdsUserIsEligibleFor },
        connection
      ))
    ) {
      throw new ForbiddenException(`User is not eligible for this wave`);
    }
    this.verifyGroupMentions({
      model,
      wave,
      groupIdsUserIsEligibleFor,
      preExistingGroupMentions
    });
    await inSequence([
      () =>
        this.verifyParticipatoryLimitations(
          {
            isDescriptionDrop,
            wave,
            model,
            isNativeEntryContent
          },
          { timer, connection }
        ),
      () =>
        this.verifyMedia(
          {
            wave,
            model,
            isNativeEntryContent
          },
          { timer, connection }
        )
    ]);
    const validatedModel = isNativeEntryContent
      ? model
      : await this.verifyMetadata(
          {
            wave,
            model,
            preResolvedIdentityNomination
          },
          { timer, connection }
        );
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyWaveLimitations`);
    return validatedModel;
  }

  /**
   * Waves with open replies let people outside the chat group reply to drops
   * they can see. They still can't start top-level drops.
   */
  private async isOpenReplyAllowed(
    {
      model,
      wave,
      groupIdsUserIsEligibleFor
    }: {
      model: CreateOrUpdateDropModel;
      wave: WaveEntity;
      groupIdsUserIsEligibleFor: string[];
    },
    connection: ConnectionWrapper<any>
  ): Promise<boolean> {
    const replyTo = model.reply_to;
    if (
      !replyTo ||
      model.drop_type !== DropType.CHAT ||
      !canReplyInWaveChat({ wave, groupIdsUserIsEligibleFor })
    ) {
      return false;
    }
    const visibleReplyTarget =
      await this.dropsDb.findDropByIdWithEligibilityCheck(
        replyTo.drop_id,
        groupIdsUserIsEligibleFor,
        connection
      );
    return visibleReplyTarget?.wave_id === wave.id;
  }

  private async verifyChatSlowModeLimitations(
    {
      isDescriptionDrop,
      wave,
      model,
      groupIdsUserIsEligibleFor,
      bypassChatSlowModeRestrictions
    }: {
      isDescriptionDrop: boolean;
      wave: WaveEntity;
      model: CreateOrUpdateDropModel;
      groupIdsUserIsEligibleFor: string[];
      bypassChatSlowModeRestrictions?: boolean;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ) {
    timer?.start(
      `${CreateOrUpdateDropUseCase.name}->verifyChatSlowModeLimitations`
    );
    try {
      if (
        isDescriptionDrop ||
        bypassChatSlowModeRestrictions ||
        model.drop_id !== null ||
        model.drop_type !== DropType.CHAT ||
        !isWaveChatSlowModeActive(wave)
      ) {
        return;
      }
      const authorId = this.getRequiredAuthorId(model);
      if (
        isWaveChatSlowModeExempt({
          authenticatedProfileId: authorId,
          wave,
          groupIdsUserIsEligibleFor
        })
      ) {
        return;
      }
      const now = Time.currentMillis();
      const cooldownMs = wave.chat_slow_mode_cooldown_ms;
      if (cooldownMs === null || cooldownMs <= 0) {
        return;
      }
      const blockedUntil = await this.wavesApiDb.reserveWaveChatDropCooldown(
        {
          waveId: wave.id,
          profileId: authorId,
          now,
          cooldownMs
        },
        { timer, connection }
      );
      if (blockedUntil !== null) {
        throw new ForbiddenException(
          `Slow mode is enabled. You can create your next chat drop at ${blockedUntil}`
        );
      }
    } finally {
      timer?.stop(
        `${CreateOrUpdateDropUseCase.name}->verifyChatSlowModeLimitations`
      );
    }
  }

  private verifyChatLinksAreAllowed({
    isDescriptionDrop,
    wave,
    model,
    groupIdsUserIsEligibleFor,
    bypassChatLinkRestrictions
  }: {
    isDescriptionDrop: boolean;
    wave: WaveEntity;
    model: CreateOrUpdateDropModel;
    groupIdsUserIsEligibleFor: string[];
    bypassChatLinkRestrictions?: boolean;
  }) {
    if (
      isDescriptionDrop ||
      bypassChatLinkRestrictions ||
      !wave.chat_links_disabled ||
      model.drop_type !== DropType.CHAT ||
      isWaveCreatorOrAdmin({
        authenticatedProfileId: this.getRequiredAuthorId(model),
        wave,
        groupIdsUserIsEligibleFor
      })
    ) {
      return;
    }
    if (this.hasRestrictedChatLink(model)) {
      throw new ForbiddenException(
        `Chat drops with links are not allowed in this wave`
      );
    }
  }

  private hasRestrictedChatLink(model: CreateOrUpdateDropModel): boolean {
    return model.parts.some((part) =>
      extractUrlCandidatesFromText(part.content, Number.MAX_SAFE_INTEGER).some(
        (candidate) => !this.isAllowedChatLink(candidate)
      )
    );
  }

  private isAllowedChatLink(candidate: string): boolean {
    try {
      const url = new URL(this.normalizeChatLinkCandidate(candidate));
      if (isAcceptedMediaOrigin(url.origin)) {
        return true;
      }
      return this.isAllowedGifProviderChatLink(url);
    } catch {
      return false;
    }
  }

  private isAllowedGifProviderChatLink(url: URL): boolean {
    const hostname = url.hostname.toLowerCase();
    const isAllowedGifProvider =
      url.origin === TENOR_CHAT_LINK_ORIGIN ||
      GIPHY_CHAT_LINK_HOST_REGEX.test(hostname);

    return (
      isAllowedGifProvider &&
      ALLOWED_GIF_CHAT_LINK_EXTENSION_REGEX.test(url.pathname)
    );
  }

  private normalizeChatLinkCandidate(candidate: string): string {
    if (/^[a-z][a-z\d+.-]*:/i.test(candidate)) {
      return candidate;
    }
    if (candidate.startsWith('//')) {
      return `https:${candidate}`;
    }
    return `https://${candidate}`;
  }

  private async verifyMetadata(
    {
      wave,
      model,
      preResolvedIdentityNomination
    }: {
      wave: WaveEntity;
      model: CreateOrUpdateDropModel;
      preResolvedIdentityNomination?: PreResolvedEnsIdentityNomination | null;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<CreateOrUpdateDropModel> {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->verifyMetadata`);
    if (model.drop_type === DropType.PARTICIPATORY) {
      const requiredMetadatas = wave.participation_required_metadata;
      for (const requiredMetadata of requiredMetadatas) {
        const metadata = model.metadata.filter(
          (it) => it.data_key === requiredMetadata.name
        );
        if (!metadata.length) {
          throw new BadRequestException(
            `Wave requires metadata ${requiredMetadata.name}`
          );
        }
        if (requiredMetadata.type === WaveRequiredMetadataItemType.NUMBER) {
          if (
            !metadata.some(
              (it) => numbers.parseIntOrNull(it.data_value) !== null
            )
          ) {
            throw new BadRequestException(
              `Wave requires metadata ${requiredMetadata.name} to be a number`
            );
          }
        }
      }
      if (wave.submission_type === WaveSubmissionType.IDENTITY) {
        await this.verifyIdentitySubmissionMetadata(
          { wave, model, preResolvedIdentityNomination },
          { timer, connection }
        );
      }
    }
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyMetadata`);
    return model;
  }

  private async verifyParticipatoryLimitations(
    {
      isDescriptionDrop,
      wave,
      model,
      isNativeEntryContent = false
    }: {
      isDescriptionDrop: boolean;
      wave: WaveEntity;
      model: CreateOrUpdateDropModel;
      isNativeEntryContent?: boolean;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ) {
    if (isNativeEntryContent) return;
    timer?.start(
      `${CreateOrUpdateDropUseCase.name}->verifyParticipatoryLimitations`
    );
    if (
      wave.type === WaveType.CHAT &&
      model.drop_type === DropType.PARTICIPATORY
    ) {
      throw new ForbiddenException(
        `Participatory drops are not allowed in chat waves`
      );
    }
    const now = Time.now();
    if (model.drop_type === DropType.PARTICIPATORY) {
      if (wave.type === WaveType.APPROVE && wave.max_winners != null) {
        const noOfDecisionsDone = await this.wavesApiDb
          .countWaveDecisionsByWaveIds([wave.id], { timer, connection })
          .then((it) => it[wave.id] ?? 0);
        if (
          isApproveWaveClosed({
            waveType: wave.type,
            maxWinners: wave.max_winners,
            decisionsDone: noOfDecisionsDone
          })
        ) {
          throw new ForbiddenException(`Participation to this wave is closed`);
        }
      }
      const participationPeriodStart = Time.millis(
        wave.participation_period_start ?? 0
      );
      const participationPeriodEnd = Time.millis(
        wave.participation_period_end ?? Time.now().plusWeeks(1).toMillis()
      );
      if (
        (!isDescriptionDrop && now.lt(participationPeriodStart)) ||
        now.gt(participationPeriodEnd)
      ) {
        throw new ForbiddenException(
          `Participation to this wave is locked for now`
        );
      }
    }
    if (
      !isDescriptionDrop &&
      !isNativeEntryContent &&
      !wave.chat_enabled &&
      model.drop_type === DropType.CHAT
    ) {
      throw new ForbiddenException(`Chat drops are not allowed in this wave`);
    }
    if (
      !isDescriptionDrop &&
      wave.is_direct_message === true &&
      isLegacyDmClosed(Time.currentMillis())
    ) {
      throw new CustomApiCompliantException(
        403,
        legacyDmClosedMessage(),
        LEGACY_DM_CLOSED_CODE
      );
    }
    const noOfApplicationsAllowedPerParticipantInWave =
      wave.participation_max_applications_per_participant;
    if (
      model.drop_type === DropType.PARTICIPATORY &&
      noOfApplicationsAllowedPerParticipantInWave !== null &&
      model.drop_id === null
    ) {
      const countOfDropsByAuthorInWave = await this.wavesApiDb
        .findIdentityParticipationDropsCountByWaveId(
          {
            identityId: model.author_identity,
            waveIds: [model.wave_id]
          },
          { timer, connection }
        )
        .then((it) => it[model.wave_id] ?? 0);
      timer?.stop(
        `${CreateOrUpdateDropUseCase.name}->verifyParticipatoryLimitations`
      );
      if (
        countOfDropsByAuthorInWave >=
        noOfApplicationsAllowedPerParticipantInWave
      ) {
        throw new ForbiddenException(
          `Wave allows ${noOfApplicationsAllowedPerParticipantInWave} drops per participant. User has dropped applied ${countOfDropsByAuthorInWave} times.`
        );
      }
      if (model.signature === null && wave.participation_signature_required) {
        throw new ForbiddenException(
          `Wave doesn't allow unsigned participatory drops`
        );
      }
    } else {
      timer?.stop(
        `${CreateOrUpdateDropUseCase.name}->verifyParticipatoryLimitations`
      );
    }
  }

  private async verifyMedia(
    {
      wave,
      model,
      isNativeEntryContent = false
    }: {
      wave: WaveEntity;
      model: CreateOrUpdateDropModel;
      isNativeEntryContent?: boolean;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ) {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->verifyMedia`);
    const authorId = this.getRequiredAuthorId(model);
    const enforceMainStageLimit =
      !isNativeEntryContent &&
      model.drop_type === DropType.PARTICIPATORY &&
      wave.id === env.getStringOrNull('MAIN_STAGE_WAVE_ID');
    const isDecisionEntry = isDecisionEntryDrop(model);
    for (const part of model.parts) {
      for (const media of part.media) {
        await this.verifyMediaReference({
          media,
          dropType: model.drop_type,
          authorId,
          enforceMainStageLimit,
          isDecisionEntry
        });
      }
    }
    await this.verifyAttachments({ model }, { timer, connection });
    const requiredMedias = wave.participation_required_media;
    if (
      !isNativeEntryContent &&
      model.drop_type === DropType.PARTICIPATORY &&
      requiredMedias.length
    ) {
      const mimeTypes = model.parts
        .map((it) => it.media.map((media) => media.mime_type))
        .flat()
        .flat();
      for (const requiredMedia of requiredMedias) {
        let requiredMimeType: string | undefined = undefined;
        switch (requiredMedia) {
          case ParticipationRequiredMedia.IMAGE:
            requiredMimeType = mimeTypes.find((it) => it.startsWith('image/'));
            break;
          case ParticipationRequiredMedia.VIDEO:
            requiredMimeType = mimeTypes.find((it) => it.startsWith('video/'));
            break;
          case ParticipationRequiredMedia.AUDIO:
            requiredMimeType = mimeTypes.find((it) => it.startsWith('audio/'));
            break;
          default:
            assertUnreachable(requiredMedia);
        }
        if (!requiredMimeType) {
          throw new BadRequestException(
            `Wave requires media of type ${requiredMedia}`
          );
        }
      }
    }
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyMedia`);
  }

  private async verifyMediaReference({
    media,
    dropType,
    authorId,
    enforceMainStageLimit,
    isDecisionEntry
  }: {
    media: DropMediaModel;
    dropType: DropType;
    authorId: string;
    enforceMainStageLimit: boolean;
    isDecisionEntry: boolean;
  }): Promise<void> {
    validateDropMediaAttachment({
      mimeType: media.mime_type,
      url: media.url,
      dropType
    });
    const trackedUpload = await this.verifyDropMediaUploadReference({
      mediaUploadId: media.media_upload_id ?? null,
      mediaUrl: media.url,
      mimeType: media.mime_type,
      authorId
    });
    if (!isDecisionEntry) {
      // Without a media_upload_id the upload is still found from its URL, so
      // decision-entry media cannot be reposted as chat media or a reply.
      assertDropMediaPurposeAllowed({
        upload:
          trackedUpload ??
          (await findDropMediaUploadForUrl(media.url, this.dropMediaUploadsDb)),
        isDecisionEntry
      });
    }
    if (enforceMainStageLimit) {
      await validateMainStageMediaSize(media.url);
    }
  }

  /** Bind tracked media to its author, public URL, converted MIME and state. */
  private async verifyDropMediaUploadReference({
    mediaUploadId,
    mediaUrl,
    mimeType,
    authorId
  }: {
    mediaUploadId: string | null;
    mediaUrl: string;
    mimeType: string;
    authorId: string;
  }): Promise<DropMediaUploadEntity | null> {
    if (!mediaUploadId) {
      return null;
    }
    const upload = await this.dropMediaUploadsDb.findById(mediaUploadId);
    if (!upload) {
      throw new BadRequestException(`Invalid media_upload_id ${mediaUploadId}`);
    }
    if (upload.public_url !== mediaUrl) {
      throw new BadRequestException(`media_upload_id does not match media url`);
    }
    // Older clients can still send the supported JPEG alias after sanitization.
    const normalizedMimeType =
      mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;
    if (
      getPublishedDropMediaMimeType(upload.declared_mime_type) !==
      normalizedMimeType
    ) {
      throw new BadRequestException(
        `media_upload_id does not match media type`
      );
    }
    if (upload.profile_id !== authorId) {
      throw new ForbiddenException(
        `media_upload_id does not belong to the drop author`
      );
    }
    if (
      upload.status !== DropMediaUploadStatus.PROCESSING &&
      upload.status !== DropMediaUploadStatus.SANITIZING &&
      upload.status !== DropMediaUploadStatus.READY
    ) {
      throw new BadRequestException(
        `media_upload_id is not ready to attach to a drop`
      );
    }
    return upload;
  }

  private async verifyAttachments(
    { model }: { model: CreateOrUpdateDropModel },
    {
      timer,
      connection
    }: {
      timer?: Timer;
      connection: ConnectionWrapper<any>;
    }
  ) {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->verifyAttachments`);
    try {
      for (const part of model.parts) {
        const attachmentIdsInPart = part.attachments?.map(
          (attachment) => attachment.attachment_id
        );
        if (
          attachmentIdsInPart?.length &&
          new Set(attachmentIdsInPart).size !== attachmentIdsInPart.length
        ) {
          throw new BadRequestException(
            `Drop part contains duplicate attachments`
          );
        }
      }
      const attachmentIds = model.parts
        .flatMap((part) => part.attachments ?? [])
        .map((attachment) => attachment.attachment_id);
      if (!attachmentIds.length) {
        return;
      }
      const authorId = this.getRequiredAuthorId(model);
      const attachments = await this.attachmentsDb.findAttachmentsByIds(
        attachmentIds,
        connection
      );
      for (const attachmentId of attachmentIds) {
        const attachment = attachments[attachmentId];
        if (!attachment) {
          throw new BadRequestException(`Attachment ${attachmentId} not found`);
        }
        if (attachment.owner_profile_id !== authorId) {
          throw new ForbiddenException(
            `Attachment ${attachmentId} does not belong to the uploader`
          );
        }
        if (
          ![
            AttachmentStatus.UPLOADING,
            AttachmentStatus.VERIFYING,
            AttachmentStatus.PROCESSING,
            AttachmentStatus.READY
          ].includes(attachment.status)
        ) {
          throw new BadRequestException(
            `Attachment ${attachmentId} is not usable`
          );
        }
      }
    } finally {
      timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyAttachments`);
    }
  }

  private async verifyIdentitySubmissionMetadata(
    {
      wave,
      model,
      preResolvedIdentityNomination
    }: {
      wave: WaveEntity;
      model: CreateOrUpdateDropModel;
      preResolvedIdentityNomination?: PreResolvedEnsIdentityNomination | null;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<void> {
    timer?.start(
      `${CreateOrUpdateDropUseCase.name}->verifyIdentitySubmissionMetadata`
    );
    const identityMetadatas = model.metadata.filter(
      (it) => it.data_key === 'identity'
    );
    if (identityMetadatas.length !== 1) {
      throw new BadRequestException(
        `Identity submission waves require exactly one identity metadata entry`
      );
    }

    const identityMetadata = identityMetadatas[0];
    const nominationInput = identityMetadata.data_value.trim();
    if (!nominationInput.length) {
      throw new BadRequestException(
        `Identity submission waves require a non-empty identity nomination`
      );
    }

    if (
      wave.identity_submission_strategy === null ||
      wave.identity_submission_duplicates === null
    ) {
      throw new BadRequestException(
        `Wave identity submission strategy is misconfigured`
      );
    }

    const nominatedProfileId = await this.resolveIdentityNominationProfileId(
      nominationInput,
      {
        timer,
        connection,
        preResolvedIdentityNomination
      }
    );
    this.verifyIdentitySubmissionWhoCanBeSubmitted({
      submittingProfileId: this.getRequiredAuthorId(model),
      nominatedProfileId,
      strategy: wave.identity_submission_strategy
    });
    await this.verifyIdentitySubmissionDuplicates(
      {
        nominatedProfileId,
        waveId: wave.id,
        duplicatesPolicy: wave.identity_submission_duplicates,
        currentDropId: model.drop_id
      },
      { timer, connection }
    );

    const identityMetadataIndex = model.metadata.findIndex(
      (it) => it.data_key === 'identity'
    );
    model.metadata[identityMetadataIndex] = {
      data_key: 'identity',
      data_value: nominatedProfileId
    };
    timer?.stop(
      `${CreateOrUpdateDropUseCase.name}->verifyIdentitySubmissionMetadata`
    );
  }

  private async resolveIdentityNominationProfileId(
    identityInput: string,
    {
      timer,
      connection,
      preResolvedIdentityNomination
    }: {
      timer?: Timer;
      connection: ConnectionWrapper<any>;
      preResolvedIdentityNomination?: PreResolvedEnsIdentityNomination | null;
    }
  ): Promise<string> {
    timer?.start(
      `${CreateOrUpdateDropUseCase.name}->resolveIdentityNominationProfileId`
    );
    const normalizedInput = identityInput.trim();
    const lowercasedInput = normalizedInput.toLowerCase();

    if (WALLET_REGEX.exec(lowercasedInput)) {
      const createdProfiles =
        await profilesService.makeSureProfilesAreCreatedAndGetProfileIdsByAddresses(
          [lowercasedInput],
          { timer, connection }
        );
      timer?.stop(
        `${CreateOrUpdateDropUseCase.name}->resolveIdentityNominationProfileId`
      );
      return createdProfiles[lowercasedInput];
    }

    if (lowercasedInput.endsWith('.eth')) {
      if (
        !preResolvedIdentityNomination ||
        preResolvedIdentityNomination.normalizedEnsName !== lowercasedInput
      ) {
        throw new BadRequestException(
          `ENS nomination ${normalizedInput} must be pre-resolved before transactional execution`
        );
      }
      const normalizedWallet = preResolvedIdentityNomination.normalizedWallet;
      await identitiesDb.updateWalletsEnsName(
        {
          wallet: normalizedWallet,
          ensName: preResolvedIdentityNomination.normalizedEnsName
        },
        connection
      );
      const createdProfiles =
        await profilesService.makeSureProfilesAreCreatedAndGetProfileIdsByAddresses(
          [normalizedWallet],
          { timer, connection }
        );
      timer?.stop(
        `${CreateOrUpdateDropUseCase.name}->resolveIdentityNominationProfileId`
      );
      return createdProfiles[normalizedWallet];
    }

    const resolvedProfileId = await identityFetcher.getProfileIdByIdentityKey(
      {
        identityKey: UUID_REGEX.exec(normalizedInput)
          ? normalizedInput
          : lowercasedInput
      },
      { timer, connection }
    );
    timer?.stop(
      `${CreateOrUpdateDropUseCase.name}->resolveIdentityNominationProfileId`
    );
    if (!resolvedProfileId) {
      throw new BadRequestException(
        `Identity nomination ${normalizedInput} could not be resolved to a profile`
      );
    }
    return resolvedProfileId;
  }

  private verifyIdentitySubmissionWhoCanBeSubmitted({
    submittingProfileId,
    nominatedProfileId,
    strategy
  }: {
    submittingProfileId: string;
    nominatedProfileId: string;
    strategy: WaveIdentitySubmissionStrategy;
  }): void {
    switch (strategy) {
      case WaveIdentitySubmissionStrategy.ONLY_MYSELF:
        if (submittingProfileId !== nominatedProfileId) {
          throw new ForbiddenException(
            `This wave only allows nominating yourself`
          );
        }
        return;
      case WaveIdentitySubmissionStrategy.ONLY_OTHERS:
        if (submittingProfileId === nominatedProfileId) {
          throw new ForbiddenException(
            `This wave does not allow nominating yourself`
          );
        }
        return;
      case WaveIdentitySubmissionStrategy.EVERYONE:
        return;
      default:
        assertUnreachable(strategy);
    }
  }

  private async verifyIdentitySubmissionDuplicates(
    {
      nominatedProfileId,
      waveId,
      duplicatesPolicy,
      currentDropId
    }: {
      nominatedProfileId: string;
      waveId: string;
      duplicatesPolicy: WaveIdentitySubmissionDuplicates;
      currentDropId: string | null;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<void> {
    if (duplicatesPolicy === WaveIdentitySubmissionDuplicates.ALWAYS_ALLOW) {
      return;
    }

    const existingNominations =
      await this.dropsDb.findIdentityNominationDropsForWave(
        {
          waveId,
          profileId: nominatedProfileId,
          excludeDropId: currentDropId
        },
        { timer, connection }
      );
    if (!existingNominations.length) {
      return;
    }

    switch (duplicatesPolicy) {
      case WaveIdentitySubmissionDuplicates.ALLOW_AFTER_WIN:
        if (existingNominations.some(isActiveIdentityNomination)) {
          throw new BadRequestException(
            `This identity already has an active nomination in the wave`
          );
        }
        return;
      case WaveIdentitySubmissionDuplicates.NEVER_ALLOW:
        throw new BadRequestException(
          `This identity has already been nominated in the wave`
        );
      default:
        assertUnreachable(duplicatesPolicy);
    }
  }

  private async verifyQuotedDrops(
    {
      model,
      groupIdsUserIsEligibleFor
    }: {
      model: CreateOrUpdateDropModel;
      groupIdsUserIsEligibleFor: string[];
    },
    {
      timer,
      connection
    }: {
      timer?: Timer;
      connection: ConnectionWrapper<any>;
    }
  ) {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->verifyQuotedDrops`);
    const quotedDrops = model.parts
      .map<DropPartIdentifierModel | null | undefined>((it) => it.quoted_drop)
      .filter(
        (it) => it !== undefined && it !== null
      ) as DropPartIdentifierModel[];
    if (quotedDrops.length) {
      if (model.drop_type === DropType.PARTICIPATORY) {
        throw new BadRequestException(
          `Participatory drops can't be quote drops`
        );
      }
      const dropIds = collections.distinct(quotedDrops.map((it) => it.drop_id));
      const entities = await this.dropsDb.getDropsByIds(dropIds, connection);
      const readableWaveIds = await this.findWaveIdsReadableForQuoting(
        {
          model,
          waveIds: collections.distinct(entities.map((it) => it.wave_id)),
          groupIdsUserIsEligibleFor
        },
        connection
      );
      // Missing, out-of-range and unreadable quotes share one response so the
      // error does not reveal whether a drop exists in a wave the author can't read.
      const invalidQuotedDrops = quotedDrops.filter(
        (quotedDrop) =>
          !entities.some(
            (it) =>
              it.id === quotedDrop.drop_id &&
              quotedDrop.drop_part_id <= it.parts_count &&
              readableWaveIds.has(it.wave_id)
          )
      );
      if (invalidQuotedDrops.length) {
        throw new BadRequestException(
          `Invalid quoted drops: ${invalidQuotedDrops
            .map((it) => `${it.drop_id}/${it.drop_part_id}`)
            .join(', ')}`
        );
      }
    }
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyQuotedDrops`);
  }

  /**
   * Quoting embeds the quoted drop, so the quoting identity must be able to
   * read its wave and parent wave. A proxy without READ_WAVE reads like an
   * anonymous viewer, matching the API read context.
   */
  private async findWaveIdsReadableForQuoting(
    {
      model,
      waveIds,
      groupIdsUserIsEligibleFor
    }: {
      model: CreateOrUpdateDropModel;
      waveIds: string[];
      groupIdsUserIsEligibleFor: string[];
    },
    connection: ConnectionWrapper<any>
  ): Promise<Set<string>> {
    if (!waveIds.length) {
      return new Set();
    }
    const proxyId = model.proxy_id;
    const canReadAsAuthor =
      !proxyId ||
      (await this.proxyService.hasActiveProxyAction({
        granted_by_profile_id: this.getRequiredAuthorId(model),
        granted_to_profile_id: proxyId,
        action: ProfileProxyActionType.READ_WAVE
      }));
    const readableWaves = await this.wavesApiDb.findWavesByIdsEligibleForRead(
      waveIds,
      canReadAsAuthor ? groupIdsUserIsEligibleFor : [],
      connection
    );
    return new Set(readableWaves.map((wave) => wave.id));
  }

  private async verifyReplyDrop(
    model: CreateOrUpdateDropModel,
    {
      timer
    }: {
      timer?: Timer;
      connection: ConnectionWrapper<any>;
    }
  ) {
    const replyTo = model.reply_to;
    timer?.start(`${CreateOrUpdateDropUseCase.name}->verifyReplyDrop`);
    if (replyTo) {
      if (model.drop_type === DropType.PARTICIPATORY) {
        throw new BadRequestException(
          `Participatory drops can't be reply drops`
        );
      }
      const dropId = replyTo.drop_id;
      const dropPartId = replyTo.drop_part_id;
      const replyToEntity = await this.dropsDb
        .getDropsByIds([dropId])
        .then(
          (res) =>
            res.find(
              (it) => it.id === dropId && it.parts_count >= dropPartId
            ) ?? null
        );
      // A missing target and one in another wave share one response so the
      // error does not reveal whether a drop exists in another wave.
      if (replyToEntity?.wave_id !== model.wave_id) {
        throw new BadRequestException(
          `Invalid reply target: ${dropId}/${dropPartId}`
        );
      }
    }
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyReplyDrop`);
  }

  /**
   * An entry content edit keeps the mention notices of its previous version
   * (the drop delete leaves them), so the rewrite notifies only people it
   * newly mentions. Other edits replace every notice.
   */
  private async keptMentionIdentityIds(
    dropId: string,
    isNativeEntryContent: boolean,
    connection: ConnectionWrapper<any>
  ): Promise<string[]> {
    if (!isNativeEntryContent) return [];
    const mentions = await this.dropsDb.findMentionsByDropIds(
      [dropId],
      connection
    );
    return mentions.map((mention) => mention.mentioned_profile_id);
  }

  private async insertAllDropComponents(
    {
      model: inputModel,
      wave,
      createdAt,
      updatedAt,
      serialNo,
      collapseReplies = false,
      isNativeEntryContent = false,
      alreadyMentionedIdentityIds = [],
      deferredNotifications
    }: {
      model: CreateOrUpdateDropModel;
      wave: WaveEntity;
      createdAt: number;
      updatedAt: number | null;
      serialNo: number | null;
      collapseReplies?: boolean;
      isNativeEntryContent?: boolean;
      /** People whose mention notice from before this edit is kept. */
      alreadyMentionedIdentityIds?: readonly string[];
      /** Waves 1.8: collect notification inputs here instead of inserting. */
      deferredNotifications?: { notifications?: DeferredDropNotifications };
    },
    { connection, timer }: { connection: ConnectionWrapper<any>; timer?: Timer }
  ): Promise<number[]> {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->insertAllDropComponents`);
    // Keep this guard at the persistence boundary too; this method can be
    // reused independently of execute() and the normalization is idempotent.
    const model = this.normalizeMentionedGroups(inputModel);
    this.assertDropLimits(model);
    const dropId = this.getRequiredDropId(model);
    const authorId = this.getRequiredAuthorId(model);
    const parts = model.parts;
    const dropNftLinks = this.buildDropNftLinks(model);
    const resolvedMentionedUsers = await this.resolveMentionedUsers(
      model,
      connection
    );
    if (!isNativeEntryContent && model.drop_type === DropType.PARTICIPATORY) {
      if (
        wave &&
        wave.next_decision_time !== null &&
        wave.next_decision_time < Time.currentMillis()
      ) {
        throw new ForbiddenException(
          `Wave has pending results and doesn't accept new drops or drop updates at the moment. Try again later`
        );
      }
    }
    if (model.drop_type === DropType.WINNER) {
      throw new ForbiddenException(
        `Drops which have already won a prize can not be edited`
      );
    }
    // One statement at a time: see inSequence.
    await inSequence([
      () =>
        this.dropsDb.insertDrop(
          {
            id: dropId,
            author_id: authorId,
            title: model.title,
            parts_count: parts.length,
            wave_id: model.wave_id,
            reply_to_drop_id: model.reply_to?.drop_id ?? null,
            reply_to_part_id: model.reply_to?.drop_part_id ?? null,
            created_at: createdAt,
            updated_at: updatedAt,
            serial_no: serialNo,
            drop_type: isNativeEntryContent
              ? DropType.COMPETITION
              : model.drop_type,
            signature: model.signature,
            hide_link_preview: model.hide_link_preview,
            collapse_replies: collapseReplies && !model.reply_to,
            is_additional_action_promised: model.is_additional_action_promised
          },
          connection,
          { deferMetrics: true }
        ),
      () =>
        this.identitySubscriptionsDb.addIdentitySubscription(
          {
            subscriber_id: authorId,
            target_id: dropId.toString(),
            target_type: ActivityEventTargetType.DROP,
            target_action: ActivityEventAction.DROP_REPLIED,
            wave_id: wave.id,
            subscribed_to_all_drops: false
          },
          connection,
          timer
        ),
      () =>
        this.recordDropCreatedActivity({ model, wave }, { timer, connection }),
      () =>
        profileActivityLogsDb.insert(
          {
            profile_id: authorId,
            target_id: dropId.toString(),
            contents: JSON.stringify({
              drop_id: dropId,
              proxy_id: model.proxy_id
            }),
            type: ProfileActivityLogType.DROP_CREATED,
            proxy_id: model.proxy_id ?? null,
            additional_data_1: model.drop_type,
            additional_data_2: wave.id
          },
          connection,
          timer
        ),
      () =>
        this.insertMentionsInDrop(resolvedMentionedUsers.mentionEntities, {
          timer,
          connection
        }),
      () =>
        this.dropsDb.insertMentionedWaves(
          model.mentioned_waves?.map<Omit<DropMentionedWaveEntity, 'id'>>(
            (mentionedWave) => ({
              drop_id: dropId,
              wave_id: mentionedWave.wave_id,
              wave_name_in_content: mentionedWave.wave_name_in_content
            })
          ),
          { connection, timer }
        ),
      () =>
        this.dropsDb.insertDropGroupMentions(
          model.mentioned_groups.map<DropGroupMentionEntity>(
            (mentionedGroup) => ({
              drop_id: dropId,
              mentioned_group: mentionedGroup
            })
          ),
          { connection, timer }
        ),
      () =>
        this.dropsDb.insertReferencedNfts(
          Object.values(
            model.referenced_nfts.reduce<
              Record<string, DropReferencedNftModel>
            >(
              (acc, it) => {
                acc[JSON.stringify(it)] = it;
                return acc;
              },
              {} as Record<string, DropReferencedNftModel>
            )
          ).map((it) => ({
            drop_id: dropId,
            contract: it.contract,
            token: it.token,
            name: it.name,
            wave_id: wave.id
          })),
          connection,
          timer
        ),
      () =>
        this.dropsDb.insertDropMetadata(
          model.metadata.map((it) => ({
            ...it,
            drop_id: dropId,
            wave_id: wave.id
          })),
          connection,
          timer
        ),
      () =>
        this.dropsDb.insertDropMedia(
          parts
            .map(
              (part, index) =>
                part.media?.map<Omit<DropMediaEntity, 'id'>>((media) => ({
                  ...media,
                  media_upload_id: media.media_upload_id ?? null,
                  drop_id: dropId,
                  drop_part_id: index + 1,
                  wave_id: wave.id
                })) ?? []
            )
            .flat(),
          connection,
          timer
        ),
      () =>
        this.attachmentsDb.insertDropAttachments(
          parts.flatMap(
            (part, index) =>
              part.attachments?.map<DropAttachmentEntity>((attachment) => ({
                drop_id: dropId,
                drop_part_id: index + 1,
                attachment_id: attachment.attachment_id,
                wave_id: wave.id
              })) ?? []
          ),
          connection,
          timer
        ),
      () =>
        this.dropsDb.insertDropParts(
          parts.map<DropPartEntity>((part, index) => ({
            drop_id: dropId,
            drop_part_id: index + 1,
            content: part.content ?? null,
            quoted_drop_id: part.quoted_drop?.drop_id ?? null,
            quoted_drop_part_id: part.quoted_drop?.drop_part_id ?? null,
            wave_id: wave.id
          })),
          connection,
          timer
        ),
      () =>
        this.dropNftLinksDb.replaceDropLinks(
          {
            dropId,
            links: dropNftLinks,
            createdAt: Time.currentMillis()
          },
          { connection, timer }
        )
    ]);
    await this.dropMediaUploadsDb.attachUploadsToDrop({
      mediaUploadIds: parts
        .flatMap((part) => part.media.map((media) => media.media_upload_id))
        .filter((mediaUploadId): mediaUploadId is string => !!mediaUploadId),
      dropId,
      waveId: wave.id,
      connection,
      timer
    });
    const notificationInputs = {
      directlyMentionedIdentityIds:
        resolvedMentionedUsers.mentionedUserIds.filter(
          (id) => !alreadyMentionedIdentityIds.includes(id)
        ),
      // Group mention notifications, including @all, are create-only so an
      // edit cannot resend a wave-wide or permission-derived notification.
      groupMentionNotificationsEnabled: updatedAt === null,
      suppressFollowerNotifications:
        isNativeEntryContent ||
        isCollapsedWaveReply({
          wave,
          replyToDropId: model.reply_to?.drop_id
        })
    };
    if (deferredNotifications) {
      // Waves 1.8: the post outbox does the score mark and notifications
      // after commit, from exactly these inputs.
      deferredNotifications.notifications = {
        model: {
          drop_id: dropId,
          wave_id: model.wave_id,
          author_id: authorId,
          drop_type: model.drop_type,
          reply_to: model.reply_to ?? null,
          mentioned_groups: model.mentioned_groups,
          parts: model.parts.map((part) => ({
            quoted_drop: part.quoted_drop ?? null
          })),
          // Relay history notifies no one, through the outbox as well.
          ...(model.notify === false ? { notify: false as const } : {})
        },
        directly_mentioned_identity_ids:
          notificationInputs.directlyMentionedIdentityIds,
        group_mention_notifications_enabled:
          notificationInputs.groupMentionNotificationsEnabled,
        suppress_follower_notifications:
          notificationInputs.suppressFollowerNotifications
      };
      timer?.stop(`${CreateOrUpdateDropUseCase.name}->insertAllDropComponents`);
      return [];
    }
    await waveScoreService.markWaveScoresDirtyBestEffort(
      [wave.id],
      WaveScoreDirtyRefreshReason.DROP_CHANGED,
      {
        timer,
        connection
      }
    );
    const pendingPushNotificationIds = await this.notifyWaveDropRecipients(
      { model, wave, ...notificationInputs },
      { timer, connection }
    );
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->insertAllDropComponents`);
    return pendingPushNotificationIds;
  }

  private buildDropNftLinks(
    model: CreateOrUpdateDropModel
  ): DropNftLinkInsertModel[] {
    const maxCandidates =
      env.getIntOrNull('MAX_NFT_LINK_CANDIDATES_PER_DROP') ?? 30;
    const deduplicated = new Map<string, DropNftLinkInsertModel>();
    let remaining = maxCandidates;
    for (const part of model.parts) {
      if (remaining <= 0) {
        break;
      }
      const candidates = extractUrlCandidatesFromText(part.content, remaining);
      for (const candidate of candidates) {
        try {
          const canonical = validateLinkUrl(candidate);
          const key = `${candidate}|${canonical.canonicalId}`;
          deduplicated.set(key, {
            url_in_text: candidate,
            canonical_id: canonical.canonicalId
          });
          if (deduplicated.size >= maxCandidates) {
            return Array.from(deduplicated.values());
          }
        } catch (e) {
          // Non-blocking by design: unsupported or malformed links are ignored.
        }
      }
      remaining = maxCandidates - deduplicated.size;
    }
    return Array.from(deduplicated.values());
  }

  private async verifyMentionedWaves(
    {
      model,
      groupIdsUserIsEligibleFor
    }: {
      model: CreateOrUpdateDropModel;
      groupIdsUserIsEligibleFor: string[];
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ) {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->verifyMentionedWaves`);
    const mentionedWaveIds = collections.distinct(
      model.mentioned_waves.map((mentionedWave) => mentionedWave.wave_id)
    );
    if (!mentionedWaveIds.length) {
      timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyMentionedWaves`);
      return;
    }
    const eligibleMentionedWaves =
      await this.wavesApiDb.findWavesByIdsEligibleForRead(
        mentionedWaveIds,
        groupIdsUserIsEligibleFor,
        connection
      );
    if (eligibleMentionedWaves.length !== mentionedWaveIds.length) {
      throw new NotFoundException('Wave not found');
    }
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->verifyMentionedWaves`);
  }

  private verifyGroupMentions({
    model,
    wave,
    groupIdsUserIsEligibleFor,
    preExistingGroupMentions = []
  }: {
    model: CreateOrUpdateDropModel;
    wave: WaveEntity;
    groupIdsUserIsEligibleFor: string[];
    preExistingGroupMentions?: readonly DropGroupMention[];
  }) {
    if (!model.mentioned_groups.length) {
      return;
    }
    // @all and @contributors are broadcast mentions, so only wave creators and
    // admins may invoke them. @admins and @devs6529 remain available to every
    // chat participant as escalation shortcuts.
    const isCreator = wave.created_by === this.getRequiredAuthorId(model);
    const isAdmin =
      wave.admin_group_id !== null &&
      groupIdsUserIsEligibleFor.includes(wave.admin_group_id);
    // Before @contributors became admin-only, ordinary participants could
    // create drops containing it. Edits do not resend group notifications, so
    // those authors may retain the existing token but cannot add a new one.
    const canRetainLegacyContributorMention =
      model.drop_id !== null &&
      preExistingGroupMentions.includes(DropGroupMention.CONTRIBUTORS);
    const restrictedMention = ADMIN_ONLY_GROUP_MENTIONS.find(
      (group) =>
        model.mentioned_groups.includes(group) &&
        !(
          group === DropGroupMention.CONTRIBUTORS &&
          canRetainLegacyContributorMention
        )
    );
    if (restrictedMention && !isCreator && !isAdmin) {
      throw new ForbiddenException(
        `Only wave creators or admins can mention @${GROUP_MENTION_TOKENS[restrictedMention]}`
      );
    }
  }

  private getPermissionMentionSourceGroupIds({
    model,
    wave
  }: {
    model: CreateOrUpdateDropModel;
    wave: WaveEntity;
  }): string[] {
    return collections.distinct(
      [
        model.mentioned_groups.includes(DropGroupMention.CONTRIBUTORS)
          ? wave.chat_group_id
          : null,
        model.mentioned_groups.includes(DropGroupMention.ADMINS)
          ? wave.admin_group_id
          : null
      ].filter((groupId): groupId is string => groupId !== null)
    );
  }

  private collectPermissionMentionCandidates({
    model,
    wave,
    followerIdentityIds,
    permissionGroupMemberIds,
    configuredDeveloperIds
  }: {
    model: CreateOrUpdateDropModel;
    wave: WaveEntity;
    followerIdentityIds: string[];
    permissionGroupMemberIds: ReadonlySet<string>;
    configuredDeveloperIds: string[];
  }): string[] {
    return collections.distinct([
      ...Array.from(permissionGroupMemberIds),
      ...configuredDeveloperIds,
      ...(model.mentioned_groups.includes(DropGroupMention.ADMINS)
        ? [wave.created_by]
        : []),
      // Product rule: when Chat access is Anyone, every wave follower is
      // allowed to contribute and is therefore in the @contributors audience.
      // Followers provide the finite, wave-relevant subset of that otherwise
      // unbounded public audience. Visibility and mute filtering still apply.
      ...(model.mentioned_groups.includes(DropGroupMention.CONTRIBUTORS) &&
      wave.chat_group_id === null
        ? followerIdentityIds
        : [])
    ]);
  }

  private async resolvePermissionGroupMentionRecipients(
    {
      model,
      wave,
      followerIdentityIds
    }: {
      model: CreateOrUpdateDropModel;
      wave: WaveEntity;
      followerIdentityIds: string[];
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<string[]> {
    const permissionMentionGroups = [
      DropGroupMention.CONTRIBUTORS,
      DropGroupMention.ADMINS,
      DropGroupMention.DEVS_6529,
      DropGroupMention.DROPS_6529
    ];
    if (
      !permissionMentionGroups.some((group) =>
        model.mentioned_groups.includes(group)
      )
    ) {
      return [];
    }
    const sourceGroupIds = this.getPermissionMentionSourceGroupIds({
      model,
      wave
    });
    const configuredDeveloperIds = collections.distinct(
      [
        ...(model.mentioned_groups.includes(DropGroupMention.DEVS_6529)
          ? env.getStringArray('DEVS_6529_MENTION_PROFILE_IDS', ',')
          : []),
        ...(model.mentioned_groups.includes(DropGroupMention.DROPS_6529)
          ? env.getStringArray('DROP_FORGE_ALERT_PROFILE_IDS', ',')
          : [])
      ]
        .map((id) => id.trim())
        .filter(Boolean)
    );
    this.warnIfDeveloperMentionHasNoRecipients({
      model,
      configuredDeveloperIds
    });
    const permissionGroupMemberIds =
      await this.findPermissionMentionGroupMemberIds(sourceGroupIds, {
        timer,
        connection
      });
    const existingConfiguredDeveloperIds = configuredDeveloperIds.length
      ? await identitiesDb
          .getIdentitiesByIds(configuredDeveloperIds, connection)
          .then((identities) =>
            identities
              .map((identity) => identity.profile_id)
              .filter((profileId): profileId is string => profileId !== null)
          )
      : [];
    const candidates = this.collectPermissionMentionCandidates({
      model,
      wave,
      followerIdentityIds,
      permissionGroupMemberIds,
      configuredDeveloperIds: existingConfiguredDeveloperIds
    });
    if (wave.visibility_group_id === null || !candidates.length) {
      return candidates;
    }
    // Visibility applies uniformly to every permission-derived recipient,
    // including the wave creator and configured developers. This preserves
    // the pre-refactor behavior and prevents global mentions exposing profiles
    // that cannot view the wave.
    const visibleMemberships =
      await this.userGroupsService.findIdentityGroupMemberships(
        {
          groupIds: [wave.visibility_group_id],
          profileIds: candidates
        },
        { timer, connection }
      );
    const visibleRecipientIds = new Set(
      visibleMemberships.map((membership) => membership.profileId)
    );
    return candidates.filter((profileId) => visibleRecipientIds.has(profileId));
  }

  private getBroadcastPreferenceGroups(
    mentionedGroups: readonly DropGroupMention[]
  ): DropGroupMention[] {
    // The existing ALL follower preference is the persisted key for both
    // broadcast mention types, including @contributors-only drops.
    return ADMIN_ONLY_GROUP_MENTIONS.some((group) =>
      mentionedGroups.includes(group)
    )
      ? [DropGroupMention.ALL]
      : [];
  }

  private async resolvePreferenceAwarePermissionGroupMentionRecipients(
    {
      model,
      wave,
      followerRecipients
    }: {
      model: CreateOrUpdateDropModel;
      wave: WaveEntity;
      followerRecipients: readonly {
        identity_id: string;
        has_group_mention: boolean;
      }[];
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<string[]> {
    const contributorGroups = model.mentioned_groups.includes(
      DropGroupMention.CONTRIBUTORS
    )
      ? [DropGroupMention.CONTRIBUTORS]
      : [];
    const escalationGroups = model.mentioned_groups.filter((group) =>
      ESCALATION_GROUP_MENTIONS.has(group)
    );
    const followerIdentityIds = followerRecipients.map(
      (recipient) => recipient.identity_id
    );
    const [contributorIdentityIds, escalationIdentityIds] = await inSequence([
      () =>
        this.resolvePermissionGroupMentionRecipients(
          {
            model: { ...model, mentioned_groups: contributorGroups },
            wave,
            followerIdentityIds
          },
          { timer, connection }
        ),
      () =>
        this.resolvePermissionGroupMentionRecipients(
          {
            model: { ...model, mentioned_groups: escalationGroups },
            wave,
            followerIdentityIds
          },
          { timer, connection }
        )
    ]);
    const broadcastPreferenceIdentityIds = new Set(
      // has_group_mention reflects the persisted ALL key. Product semantics
      // intentionally reuse it for both @all and @contributors broadcasts;
      // contributor recipients must therefore be joined followers with the
      // shared broadcast preference enabled too, even when the Chat audience
      // comes from an explicit chat_group_id.
      followerRecipients
        .filter((recipient) => recipient.has_group_mention)
        .map((recipient) => recipient.identity_id)
    );
    return collections.distinct([
      ...contributorIdentityIds.filter((identityId) =>
        broadcastPreferenceIdentityIds.has(identityId)
      ),
      ...escalationIdentityIds
    ]);
  }

  private warnIfDeveloperMentionHasNoRecipients({
    model,
    configuredDeveloperIds
  }: {
    model: CreateOrUpdateDropModel;
    configuredDeveloperIds: string[];
  }): void {
    if (
      !model.mentioned_groups.includes(DropGroupMention.DEVS_6529) ||
      configuredDeveloperIds.length
    ) {
      return;
    }
    const now = Time.currentMillis();
    if (now < this.nextMissingDeveloperMentionWarningAt) {
      return;
    }
    this.nextMissingDeveloperMentionWarningAt =
      now + MISSING_DEVELOPER_MENTION_WARNING_INTERVAL_MS;
    this.logger.warn(
      `[${DEVS_6529_MENTION} is configured with no DEVS_6529_MENTION_PROFILE_IDS recipients]`
    );
  }

  private async findPermissionMentionGroupMemberIds(
    groupIds: string[],
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<Set<string>> {
    const memberIds = new Set<string>();
    if (!groupIds.length) {
      return memberIds;
    }

    // The database query is paged to keep each read bounded. The complete,
    // de-duplicated recipient set is retained because the notifier requires
    // the full audience for this drop.
    let cursor: { groupId: string; profileId: string } | null = null;
    do {
      const page = await this.userGroupsService.findIdentityGroupMembershipPage(
        { groupIds, after: cursor },
        { timer, connection }
      );
      for (const membership of page.memberships) {
        memberIds.add(membership.profileId);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return memberIds;
  }

  private async resolveDropRelationshipNotifications(
    { model }: { model: CreateOrUpdateDropModel },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<DropRelationshipNotifications> {
    timer?.start(
      `${CreateOrUpdateDropUseCase.name}->resolveDropRelationshipNotifications`
    );
    const dropId = this.getRequiredDropId(model);
    const authorId = this.getRequiredAuthorId(model);
    const relatedDropIds = collections.distinct([
      ...(model.reply_to ? [model.reply_to.drop_id] : []),
      ...model.parts.flatMap((part) =>
        part.quoted_drop ? [part.quoted_drop.drop_id] : []
      )
    ]);
    if (!relatedDropIds.length) {
      timer?.stop(
        `${CreateOrUpdateDropUseCase.name}->resolveDropRelationshipNotifications`
      );
      return { replyNotification: null, quoteNotifications: [] };
    }
    const relatedDropAuthors = new Map(
      (await this.dropsDb.getDropsByIds(relatedDropIds, connection)).map(
        (drop) => [drop.id, drop.author_id]
      )
    );
    const getRelatedDropAuthor = (relatedDropId: string): string => {
      const relatedDropAuthor = relatedDropAuthors.get(relatedDropId);
      if (!relatedDropAuthor) {
        throw new NotFoundException(`Drop ${relatedDropId} not found`);
      }
      return relatedDropAuthor;
    };
    const replyNotification = model.reply_to
      ? {
          reply_drop_id: dropId,
          reply_drop_author_id: authorId,
          replied_drop_id: model.reply_to.drop_id,
          replied_drop_part: model.reply_to.drop_part_id,
          replied_drop_author_id: getRelatedDropAuthor(model.reply_to.drop_id),
          wave_id: model.wave_id
        }
      : null;
    const quoteNotifications = model.parts.flatMap<DropQuoteNotificationData>(
      (part, index) => {
        const quotedDrop = part.quoted_drop;
        return quotedDrop
          ? [
              {
                quote_drop_id: dropId,
                quote_drop_part: index + 1,
                quote_drop_author_id: authorId,
                quoted_drop_id: quotedDrop.drop_id,
                quoted_drop_part: quotedDrop.drop_part_id,
                quoted_drop_author_id: getRelatedDropAuthor(quotedDrop.drop_id),
                wave_id: model.wave_id
              }
            ]
          : [];
      }
    );
    timer?.stop(
      `${CreateOrUpdateDropUseCase.name}->resolveDropRelationshipNotifications`
    );
    return { replyNotification, quoteNotifications };
  }

  private async resolveMentionedUsers(
    model: CreateOrUpdateDropModel,
    connection: ConnectionWrapper<any>
  ): Promise<ResolvedMentionedUsers> {
    const mentionedHandles = model.mentioned_users.map((it) => it.handle);
    const mentionedHandlesWithIds = Object.entries(
      await identitiesDb.getIdsByHandles(mentionedHandles, connection)
    );
    const dropId = this.getRequiredDropId(model);
    const waveId = model.wave_id;
    const mentionEntities = mentionedHandlesWithIds.map<
      Omit<DropMentionEntity, 'id'>
    >(([handle, id]) => ({
      drop_id: dropId,
      mentioned_profile_id: id,
      handle_in_content: handle,
      wave_id: waveId
    }));
    return {
      mentionEntities,
      mentionedUserIds: collections.distinct(
        mentionEntities.map((it) => it.mentioned_profile_id)
      )
    };
  }

  private async insertMentionsInDrop(
    mentionEntities: Omit<DropMentionEntity, 'id'>[],
    { timer, connection }: { connection: ConnectionWrapper<any>; timer?: Timer }
  ) {
    timer?.start(`${CreateOrUpdateDropUseCase.name}->insertMentionsInDrop`);
    await this.dropsDb.insertMentions(mentionEntities, connection);
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->insertMentionsInDrop`);
  }

  private async recordDropCreatedActivity(
    { model, wave }: { model: CreateOrUpdateDropModel; wave: WaveEntity },
    { timer, connection }: { connection: ConnectionWrapper<any>; timer?: Timer }
  ) {
    const replyTo = model.reply_to;
    const dropId = this.getRequiredDropId(model);
    const authorId = this.getRequiredAuthorId(model);
    await this.activityRecorder.recordDropCreated(
      {
        drop_id: dropId,
        creator_id: authorId,
        wave_id: model.wave_id,
        visibility_group_id: wave.visibility_group_id,
        reply_to: replyTo
          ? {
              drop_id: replyTo.drop_id,
              part_id: replyTo.drop_part_id
            }
          : null
      },
      connection,
      timer
    );
  }

  private async notifyWaveDropRecipients(
    {
      model,
      wave,
      directlyMentionedIdentityIds,
      groupMentionNotificationsEnabled,
      suppressFollowerNotifications = false
    }: {
      model: CreateOrUpdateDropModel;
      wave: WaveEntity;
      directlyMentionedIdentityIds: string[];
      groupMentionNotificationsEnabled: boolean;
      suppressFollowerNotifications?: boolean;
    },
    { timer, connection }: { timer?: Timer; connection: ConnectionWrapper<any> }
  ): Promise<number[]> {
    // History written from the 6529 relays notifies no one, on create or edit.
    if (model.notify === false) return [];
    timer?.start(`${CreateOrUpdateDropUseCase.name}->notifyWaveDropRecipients`);
    const dropId = this.getRequiredDropId(model);
    const authorId = this.getRequiredAuthorId(model);
    const notificationMentionedGroups = groupMentionNotificationsEnabled
      ? model.mentioned_groups
      : [];
    const broadcastPreferenceGroups = this.getBroadcastPreferenceGroups(
      notificationMentionedGroups
    );
    const [followerRecipients, relationshipNotifications] = await inSequence([
      () =>
        this.identitySubscriptionsDb.findWaveFollowersEligibleForDropNotifications(
          {
            waveId: wave.id,
            authorId,
            mentionedGroups: broadcastPreferenceGroups
          },
          connection
        ),
      () =>
        this.resolveDropRelationshipNotifications(
          { model },
          { timer, connection }
        )
    ]);
    const permissionGroupMentionIdentityIds =
      await this.resolvePreferenceAwarePermissionGroupMentionRecipients(
        {
          model: { ...model, mentioned_groups: notificationMentionedGroups },
          wave,
          followerRecipients
        },
        { timer, connection }
      );
    const candidateMentionedIdentityIds = collections.distinct([
      ...directlyMentionedIdentityIds,
      ...permissionGroupMentionIdentityIds
    ]);
    const eligibleNotificationIdentityIds = new Set(
      await this.filterIdentityIdsEligibleToReadWave(
        wave,
        [
          ...candidateMentionedIdentityIds,
          ...followerRecipients.map((recipient) => recipient.identity_id)
        ],
        { timer, connection }
      )
    );
    const eligibleMentionedIdentityIds = candidateMentionedIdentityIds.filter(
      (identityId) => eligibleNotificationIdentityIds.has(identityId)
    );
    const eligibleFollowerRecipients = followerRecipients.filter((recipient) =>
      eligibleNotificationIdentityIds.has(recipient.identity_id)
    );
    const mutedDirectMentionedIdentityIds = new Set(
      await this.identitySubscriptionsDb.findMutedWaveReaders(
        wave.id,
        eligibleMentionedIdentityIds,
        connection
      )
    );
    const directMentionIdentityIds = collections.distinct(
      eligibleMentionedIdentityIds.filter(
        (identityId) =>
          identityId !== authorId &&
          !mutedDirectMentionedIdentityIds.has(identityId)
      )
    );
    const mentionedIdentityIds = collections.distinct([
      ...directMentionIdentityIds,
      ...(notificationMentionedGroups.includes(DropGroupMention.ALL)
        ? eligibleFollowerRecipients
            .filter((recipient) => recipient.has_group_mention)
            .map((recipient) => recipient.identity_id)
        : [])
    ]);
    const mentionedIdentityIdsSet = new Set(mentionedIdentityIds);
    const allDropsSubscriberIds = eligibleFollowerRecipients
      .filter(
        (recipient) =>
          !suppressFollowerNotifications &&
          recipient.subscribed_to_all_drops &&
          !mentionedIdentityIdsSet.has(recipient.identity_id)
      )
      .map((recipient) => recipient.identity_id);

    const pendingPushNotificationIds =
      await this.userNotifier.notifyWaveDropCreatedRecipients(
        {
          waveId: wave.id,
          dropId,
          relatedIdentityId: authorId,
          replyNotification: relationshipNotifications.replyNotification,
          quoteNotifications: relationshipNotifications.quoteNotifications,
          mentionedIdentityIds,
          allDropsSubscriberIds
        },
        wave.visibility_group_id,
        { timer, connection }
      );
    timer?.stop(`${CreateOrUpdateDropUseCase.name}->notifyWaveDropRecipients`);
    return pendingPushNotificationIds;
  }

  private async filterIdentityIdsEligibleToReadWave(
    wave: WaveEntity,
    identityIds: string[],
    { timer, connection }: RequestContext
  ): Promise<string[]> {
    const visibilityGroupIds = [wave.visibility_group_id].filter(
      (groupId): groupId is string => groupId !== null
    );
    if (wave.parent_wave_id) {
      const parentWave = await this.wavesApiDb.findWaveById(
        wave.parent_wave_id,
        connection
      );
      if (!parentWave) {
        this.logger.warn(
          `Cannot resolve parent wave ${wave.parent_wave_id} while filtering notification recipients for wave ${wave.id}`
        );
        return [];
      }
      if (parentWave.visibility_group_id) {
        visibilityGroupIds.push(parentWave.visibility_group_id);
      }
    }
    const distinctIdentityIds = collections.distinct(identityIds);
    if (!visibilityGroupIds.length || !distinctIdentityIds.length) {
      return distinctIdentityIds;
    }

    const eligibleIdentitySets = await inSequence(
      collections.distinct(visibilityGroupIds).map((groupId) => async () => {
        const eligibleIdentityIds =
          await this.userGroupsService.findIdentitiesInGroups([groupId], {
            timer,
            connection
          });
        return new Set(eligibleIdentityIds);
      })
    );
    return distinctIdentityIds.filter((identityId) =>
      eligibleIdentitySets.every((eligibleIds) => eligibleIds.has(identityId))
    );
  }
}

export const createOrUpdateDrop = new CreateOrUpdateDropUseCase(
  dropsDb,
  dropVotingDb,
  userGroupsService,
  wavesApiDb,
  userNotifier,
  activityRecorder,
  identitySubscriptionsDb,
  profileProxyApiService,
  deleteDrop,
  metricsRecorder,
  dropNftLinksDb,
  artCurationTokenWatchService,
  attachmentsDb,
  dropMediaUploadsDb,
  prePublicationModerationService,
  contentModerationDb
);
