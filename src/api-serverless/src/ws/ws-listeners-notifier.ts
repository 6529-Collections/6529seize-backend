import { wakeWebSocketOutbox } from '@/websocket-outbox/wakeup';
import { ApiDrop } from '../generated/models/ApiDrop';
import { ANON_USER_ID, appWebSockets, AppWebSockets } from './ws';
import {
  wsConnectionRepository,
  WsConnectionRepository
} from './ws-connection.repository';
import { RequestContext } from '@/request.context';
import {
  attachmentStatusUpdateMessage,
  dropDeleteMessage,
  dropRatingUpdateMessage,
  dropReactionUpdateMessage,
  dropUpdateMessage,
  dmUnreadStateChangedMessage,
  dropUpdateRefMessage,
  DELIVERY_TIMESTAMPS_RESERVED_BYTES,
  DROP_UPDATE_MAX_UTF8_BYTES,
  DROP_UPDATE_REASON_REPLY_COLLAPSE,
  DropDeleteMessageData,
  DropUpdateRefType,
  DropUpdateRefMessageData,
  WsMessageType,
  nftLinkUpdatedMessage,
  identityNotificationsChangedMessage,
  userIsTypingMessage,
  withDeliveryTimestamps
} from './ws-message';
import {
  FanoutMeasurement,
  FanoutSendOutcome,
  serverReceivedAtFromTimer
} from '@/ws-delivery/wave-delivery-metrics';
import { ApiDropWithoutWave } from '../generated/models/ApiDropWithoutWave';
import { ApiQuotedDropResponse } from '@/api/generated/models/ApiQuotedDropResponse';
import { ApiDropType } from '../generated/models/ApiDropType';
import { ApiWaveCreditType } from '../generated/models/ApiWaveCreditType';
import { Logger } from '@/logging';
import { Time } from '@/time';
import { identitiesDb } from '@/identities/identities.db';
import { enums } from '@/enums';
import { getLevelFromScore } from '@/profiles/profile-level';
import { ApiProfileMin } from '../generated/models/ApiProfileMin';
import {
  identityChainIdOf,
  identityChainIds,
  IdentityChainIds
} from '@/identities/identity-chain-ids';
import { ApiProfileClassification } from '../generated/models/ApiProfileClassification';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { ApiNftLinkData } from '@/api/generated/models/ApiNftLinkData';
import { ApiAttachment } from '@/api/generated/models/ApiAttachment';
import { ApiDropModerationStatus } from '@/api/generated/models/ApiDropModerationStatus';
import {
  contentModerationDb,
  ContentModerationDb
} from '@/content-moderation/content-moderation.db';
import { ApiDmUnreadConversationState } from '@/api/generated/models/ApiDmUnreadConversationState';
import { AuthenticationContext } from '@/auth-context';
import { NotFoundException, UnauthorisedException } from '@/exceptions';
import { isExpectedClientError } from '@/operational-errors';
import { typingFailureDetails } from './ws-typing-failure';
import { forEachWebSocketRecipient } from '@/api/ws/ws-send-scheduler';
import {
  buildDropDeleteJobs,
  buildDropFramesJobs,
  DropDeleteJob,
  DropFramesJob,
  QueuedRecipient,
  WAVE_FANOUT_JOB_MAX_AGE_MS
} from '@/ws-delivery/wave-fanout-job';
import {
  fanoutChunkSize,
  inlineFanoutLimit,
  WaveFanoutQueue,
  waveFanoutQueue,
  wholeAudienceInlineMax
} from '@/ws-delivery/wave-fanout-queue';
import {
  FanoutFrameKey,
  waveFanoutLedger,
  WaveFanoutLedger
} from '@/ws-delivery/wave-fanout-ledger';
import { randomUUID } from 'node:crypto';
import { DeliveryBatch, DeliveryMetricsBatch } from '@/ws-delivery/ws-delivery';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import {
  anonymizeDropBroadcast,
  getEmbeddedDropIds
} from '@/api/ws/ws-competition-anonymity';
import { dropsDb } from '@/drops/drops.db';
import { DbPoolName } from '@/db-query.options';
import {
  DropReactionsResult,
  ReactionsDb,
  reactionsDb
} from '@/api/drops/reactions.db';
import { ApiDropReaction } from '@/api/generated/models/ApiDropReaction';
import {
  validatorBadges,
  validatorSinceOf
} from '@/validators/validator-badges';

const scalarForLog = (value: unknown): string =>
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean'
    ? String(value)
    : 'unknown';

const dropNotificationIdentityForLog = (drop: ApiDrop): string =>
  `drop_id=${scalarForLog(drop.id)} wave_id=${scalarForLog(
    drop.wave?.id
  )} serial_no=${scalarForLog(drop.serial_no)}`;

const DROP_DELETE_NOTIFICATION_BATCH_SIZE = 100;

const SEND_OUTCOMES: ReadonlySet<string> = new Set([
  'sent',
  'resync_pending',
  'gone',
  'failed'
]);

/** Older transport adapters and test doubles resolve without a status. */
function sendOutcome(result: unknown): FanoutSendOutcome {
  const status =
    result && typeof result === 'object'
      ? Reflect.get(result, 'status')
      : undefined;
  return typeof status === 'string' && SEND_OUTCOMES.has(status)
    ? (status as FanoutSendOutcome)
    : 'sent';
}

/** Typing frames handed to the socket or to the recipient's durable queue. */
function isAcceptedTypingOutcome(outcome: FanoutSendOutcome): boolean {
  return outcome === 'sent' || outcome === 'resync_pending';
}

export interface NotificationConnectionRecipient {
  readonly connectionId: string;
  readonly identityId: string;
}

/**
 * A wave fan-out recipient. Staging (#2111): recipient rows carry no stored
 * JWT expiry, because every send re-reads the connection row; queued jobs
 * therefore carry 0, which nothing on this branch reads.
 */
interface WaveRecipient {
  readonly connectionId: string;
  readonly profileId: string | null;
  readonly wave_id: string | null;
  readonly jwtExpiry?: number;
}

/** The audience-wide inputs of one drop frame. */
interface DropFrames {
  readonly audienceDrop: ApiDrop;
  readonly hiddenDropIds: ReadonlySet<string>;
  readonly authorIdsByDropId: ReadonlyMap<string, string>;
  readonly updateType: DropMessageType;
  readonly newDrop?: boolean;
  readonly reason?: string;
  /** Gap marker for a new drop's DROP_UPDATE (waves 1.5). */
  readonly prevSerialNo?: number | null;
}

interface AsyncFanoutSplit {
  readonly inline: WaveRecipient[];
  readonly deferred: WaveRecipient[];
}

/**
 * The worker checks between batches of this many sends that its chunk is
 * still current: about every sixth of a second at the usual send rate.
 */
const QUEUED_SEND_BATCH_SIZE = 50;

function fanoutFrameKey(frames: DropFrames): FanoutFrameKey {
  return {
    dropId: frames.audienceDrop.id,
    updateType: frames.updateType,
    reason: frames.reason,
    newDrop: frames.newDrop === true
  };
}

function queuedToRecipient(recipient: QueuedRecipient): WaveRecipient {
  return {
    connectionId: recipient.c,
    profileId: recipient.p,
    jwtExpiry: recipient.e,
    wave_id: null
  };
}

function recipientToQueued({
  connectionId,
  profileId,
  jwtExpiry
}: WaveRecipient): QueuedRecipient {
  return { c: connectionId, p: profileId, e: jwtExpiry ?? 0 };
}

/** The same frame for every recipient. */
function sendsOfOneFrame(
  message: string,
  recipients: readonly Pick<FanoutSend, 'connectionId'>[]
): FanoutSend[] {
  return recipients.map(({ connectionId }) => ({
    connectionId,
    message: () => message
  }));
}

/** The delete frame of the drop a queued drop-frames job carries. */
function dropDeleteFrameOf(drop: ApiDrop): string | null {
  const waveId: unknown = drop.wave?.id;
  const serialNo: unknown = drop.serial_no;
  if (typeof waveId !== 'string' || typeof serialNo !== 'number') return null;
  return JSON.stringify(
    dropDeleteMessage({
      drop_id: drop.id,
      wave_id: waveId,
      drop_serial: serialNo
    })
  );
}

interface FanoutSend {
  readonly connectionId: string;
  /** Resolved when the scheduler reaches this send, so payloads stay lazy. */
  readonly message: () => string;
}

const normalizedErrorForLog = (error: unknown): string => {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object') {
    const value = error as Record<string, unknown>;
    const metadata = Object.fromEntries(
      ['name', 'message', 'code', 'status', 'statusCode']
        .filter((key) => {
          const candidate = value[key];
          return (
            typeof candidate === 'string' ||
            typeof candidate === 'number' ||
            typeof candidate === 'boolean'
          );
        })
        .map((key) => [key, value[key]])
    );
    return Object.keys(metadata).length
      ? JSON.stringify(metadata)
      : 'Unknown error';
  }
  return 'Unknown error';
};

const logDropNotificationFailure = (
  logger: Logger,
  operation: string,
  drop: ApiDrop,
  error: unknown
): void => {
  logger.error(
    `${operation} websocket notification failed: ${dropNotificationIdentityForLog(
      drop
    )} error=${normalizedErrorForLog(error)}`
  );
};

function visibleReactions(
  reactions: ApiDropReaction[],
  blockedReactorIds: ReadonlySet<string>
): ApiDropReaction[] {
  if (!blockedReactorIds.size) return reactions;
  return reactions.flatMap((reaction) => {
    const profiles = reaction.profiles.filter(
      ({ id }) => !blockedReactorIds.has(id)
    );
    return profiles.length ? [{ ...reaction, profiles }] : [];
  });
}

function applyGlobalModerationForRecipient(
  inputDrop: ApiDrop,
  profileId: string | null,
  authorIdsByDropId: ReadonlyMap<string, string>,
  reactionsByDropId: ReadonlyMap<string, DropReactionsResult> | undefined,
  blockedReactorIds: readonly string[]
): ApiDrop {
  const recipientDrop = structuredClone(inputDrop);
  const blockedReactors = new Set(blockedReactorIds);
  const apply = (
    drop: ApiDrop | ApiDropWithoutWave,
    visited: Set<string>
  ): void => {
    const status = drop.moderation?.status ?? ApiDropModerationStatus.Visible;
    const canView =
      status === ApiDropModerationStatus.Visible ||
      (profileId !== null &&
        (authorIdsByDropId.get(drop.id) ?? drop.author.id) === profileId);
    drop.moderation = { status, can_view: canView };
    if (reactionsByDropId && canView) {
      const currentReactions = reactionsByDropId.get(drop.id)?.reactions;
      if (currentReactions || drop.reactions?.length) {
        drop.reactions = visibleReactions(
          currentReactions ?? [],
          blockedReactors
        );
      }
    }
    const shouldRecurse = !visited.has(drop.id);
    const nextVisited = shouldRecurse ? new Set(visited).add(drop.id) : visited;
    if (shouldRecurse) {
      for (const part of drop.parts) {
        if (part.quoted_drop?.drop) {
          apply(part.quoted_drop.drop, nextVisited);
        }
      }
      if (drop.reply_to?.drop) {
        apply(drop.reply_to.drop, nextVisited);
      }
    }
    if (!canView) {
      drop.title = null;
      drop.parts = drop.parts.map((part) => ({
        ...part,
        content: null,
        media: [],
        attachments: []
      }));
      drop.referenced_nfts = [];
      drop.mentioned_users = [];
      drop.mentioned_groups = [];
      drop.mentioned_waves = [];
      drop.metadata = [];
      drop.reactions = [];
      drop.nft_links = [];
      delete drop.poll;
    }
  };
  apply(recipientDrop, new Set<string>());
  return recipientDrop;
}

function collectQuotedDropIds(
  drop: ApiDrop | ApiDropWithoutWave,
  quotedDropIds: Set<string>
): Set<string> {
  for (const part of drop.parts) {
    const quotedDrop = part.quoted_drop;
    if (quotedDrop) {
      quotedDropIds.add(quotedDrop.drop_id);
      if (quotedDrop.drop) {
        collectQuotedDropIds(quotedDrop.drop, quotedDropIds);
      }
    }
  }
  if (drop.reply_to?.drop) {
    collectQuotedDropIds(drop.reply_to.drop, quotedDropIds);
  }
  return quotedDropIds;
}

function redactQuotedDropsInPlace(
  drop: ApiDrop | ApiDropWithoutWave,
  visibleQuotedDropIds: ReadonlySet<string>
): void {
  for (const part of drop.parts) {
    const quotedDrop = part.quoted_drop;
    if (!quotedDrop) {
      continue;
    }
    if (!visibleQuotedDropIds.has(quotedDrop.drop_id)) {
      const reference: ApiQuotedDropResponse & { is_deleted: boolean } = {
        drop_id: quotedDrop.drop_id,
        drop_part_id: quotedDrop.drop_part_id,
        is_deleted: false
      };
      part.quoted_drop = reference;
    } else if (quotedDrop.drop) {
      redactQuotedDropsInPlace(quotedDrop.drop, visibleQuotedDropIds);
    }
  }
  if (drop.reply_to?.drop) {
    redactQuotedDropsInPlace(drop.reply_to.drop, visibleQuotedDropIds);
  }
}

export function getQuotedDropIds(drop: ApiDrop): string[] {
  return Array.from(collectQuotedDropIds(drop, new Set<string>()));
}

/**
 * Websocket payloads are built once and fanned out to the whole wave audience,
 * so a quote stays embedded only when that entire audience can read it. Other
 * quotes keep their reference and clients resolve them with their own access.
 */
export function redactQuotedDropsOutsideAudience(
  inputDrop: ApiDrop,
  visibleQuotedDropIds: ReadonlySet<string>
): ApiDrop {
  if (
    getQuotedDropIds(inputDrop).every((dropId) =>
      visibleQuotedDropIds.has(dropId)
    )
  ) {
    return inputDrop;
  }
  const audienceDrop = structuredClone(inputDrop);
  redactQuotedDropsInPlace(audienceDrop, visibleQuotedDropIds);
  return audienceDrop;
}

function collectMentionedWaveIdsWithDetails(
  drop: ApiDrop | ApiDropWithoutWave,
  waveIds: Set<string>
): Set<string> {
  for (const mentionedWave of drop.mentioned_waves ?? []) {
    if (mentionedWave.wave) {
      waveIds.add(mentionedWave.wave_id);
    }
  }
  for (const part of drop.parts) {
    if (part.quoted_drop?.drop) {
      collectMentionedWaveIdsWithDetails(part.quoted_drop.drop, waveIds);
    }
  }
  if (drop.reply_to?.drop) {
    collectMentionedWaveIdsWithDetails(drop.reply_to.drop, waveIds);
  }
  return waveIds;
}

/** Ids of mentioned waves (root and embedded drops) that carry wave details. */
export function getMentionedWaveIdsWithDetails(drop: ApiDrop): string[] {
  return Array.from(collectMentionedWaveIdsWithDetails(drop, new Set()));
}

function redactMentionedWavesInPlace(
  drop: ApiDrop | ApiDropWithoutWave,
  showableWaveIds: ReadonlySet<string>
): void {
  for (const mentionedWave of drop.mentioned_waves ?? []) {
    if (mentionedWave.wave && !showableWaveIds.has(mentionedWave.wave_id)) {
      delete mentionedWave.wave;
    }
  }
  for (const part of drop.parts) {
    if (part.quoted_drop?.drop) {
      redactMentionedWavesInPlace(part.quoted_drop.drop, showableWaveIds);
    }
  }
  if (drop.reply_to?.drop) {
    redactMentionedWavesInPlace(drop.reply_to.drop, showableWaveIds);
  }
}

/**
 * The wave summary on a mention does not say whether the wave is a subwave, so
 * the broadcast keeps mentioned wave details only for ids the server confirmed
 * as showable to any audience (public wave, and public parent for subwaves).
 * Other mentions keep their wave_id and clients resolve them with their access.
 */
export function redactMentionedWavesOutsideShowableSet(
  inputDrop: ApiDrop,
  showableWaveIds: ReadonlySet<string>
): ApiDrop {
  if (
    getMentionedWaveIdsWithDetails(inputDrop).every((waveId) =>
      showableWaveIds.has(waveId)
    )
  ) {
    return inputDrop;
  }
  const audienceDrop = structuredClone(inputDrop);
  redactMentionedWavesInPlace(audienceDrop, showableWaveIds);
  return audienceDrop;
}

function removeWaveAuthRequestContext(wave: object): void {
  const viewerScopedWave = wave as Record<string, unknown>;
  viewerScopedWave.authenticated_user_eligible_to_vote = undefined;
  viewerScopedWave.authenticated_user_eligible_to_participate = undefined;
  viewerScopedWave.authenticated_user_eligible_to_chat = undefined;
  viewerScopedWave.authenticated_user_eligible_to_reply = undefined;
  viewerScopedWave.authenticated_user_can_delete_replies = undefined;
  viewerScopedWave.authenticated_user_admin = undefined;
}

/**
 * Broadcast payloads reach the whole wave audience, so a mentioned wave keeps
 * its details only when it is public. Clients resolve the others by wave_id
 * with their own access.
 */
function removeMentionedWaveDetailsOutsidePublicWaves(
  drop: ApiDrop | ApiDropWithoutWave
): void {
  for (const mentionedWave of drop.mentioned_waves ?? []) {
    const wave = mentionedWave.wave;
    if (!wave) {
      continue;
    }
    if (wave.visibility_group_id !== null || wave.is_direct_message === true) {
      delete mentionedWave.wave;
    } else {
      removeWaveAuthRequestContext(wave);
    }
  }
}

function removeDropsAuthRequestContext(
  drop: ApiDrop | ApiDropWithoutWave,
  creditLeft: number,
  isRoot = true
): ApiDrop {
  const modifiedDrop: ApiDrop = JSON.parse(JSON.stringify(drop));
  const maybeWave = (drop as ApiDrop).wave;
  const modifiedWave = maybeWave ? { ...maybeWave } : undefined;
  if (modifiedWave) {
    removeWaveAuthRequestContext(modifiedWave);
    (modifiedWave as any).credit_left = creditLeft;
    (modifiedDrop.wave as any) = modifiedWave;
    (modifiedDrop.author as any).subscribed_actions = undefined;
    (modifiedDrop as any).context_profile_context = undefined;
  }
  if (!isRoot) {
    // Embedded (quoted or replied-to) drops carry the request maker's view.
    // The recipient's viewer_context is only injected for the root drop.
    modifiedDrop.context_profile_context = null;
    modifiedDrop.subscribed_actions = [];
    if (modifiedDrop.author) {
      modifiedDrop.author.subscribed_actions = [];
    }
    delete modifiedDrop.viewer_context;
  }
  removeMentionedWaveDetailsOutsidePublicWaves(modifiedDrop);
  if (modifiedDrop.poll?.anonymous) {
    modifiedDrop.poll.voted = [];
  }
  for (const part of modifiedDrop.parts) {
    if (part.quoted_drop?.drop) {
      part.quoted_drop.drop = removeDropsAuthRequestContext(
        part.quoted_drop.drop,
        creditLeft,
        false
      );
    }
  }
  if (modifiedDrop.reply_to?.drop) {
    modifiedDrop.reply_to.drop = removeDropsAuthRequestContext(
      modifiedDrop.reply_to.drop,
      creditLeft,
      false
    );
  }
  return modifiedDrop;
}

/**
 * Serializes the exact recipient-scoped message that will be sent. The byte
 * check intentionally happens after auth-context removal, credit injection,
 * anonymous-poll redaction, and reason inclusion so a recipient's payload
 * cannot cross the application ceiling unexpectedly.
 */
type DropMessageType = DropUpdateRefType;

export function serializeDropMessageForRecipient(
  inputDrop: ApiDrop,
  creditLeft: number,
  updateType: DropMessageType,
  reason?: string,
  prevSerialNo?: number | null
): string {
  const recipientDrop = removeDropsAuthRequestContext(inputDrop, creditLeft);
  let fullMessage: string;
  if (updateType === WsMessageType.DROP_UPDATE) {
    fullMessage = JSON.stringify(
      dropUpdateMessage(recipientDrop, reason, prevSerialNo)
    );
  } else if (updateType === WsMessageType.DROP_RATING_UPDATE) {
    fullMessage = JSON.stringify(dropRatingUpdateMessage(recipientDrop));
  } else {
    fullMessage = JSON.stringify(dropReactionUpdateMessage(recipientDrop));
  }

  if (
    Buffer.byteLength(fullMessage, 'utf8') +
      DELIVERY_TIMESTAMPS_RESERVED_BYTES <=
    DROP_UPDATE_MAX_UTF8_BYTES
  ) {
    return fullMessage;
  }

  return serializeDropUpdateReference(inputDrop, updateType, reason);
}

function serializeDropUpdateReference(
  inputDrop: ApiDrop,
  updateType: DropMessageType,
  reason?: string
): string {
  const refData: DropUpdateRefMessageData = {
    drop_id: inputDrop.id,
    wave_id: inputDrop.wave.id,
    author_id: inputDrop.author.id,
    serial_no: inputDrop.serial_no,
    update_type: updateType,
    ...(inputDrop.collapsed_reply_thread
      ? { collapsed_reply_thread_id: inputDrop.collapsed_reply_thread.id }
      : {}),
    ...(reason === DROP_UPDATE_REASON_REPLY_COLLAPSE
      ? {
          collapse_replies: inputDrop.collapse_replies,
          reply_placement_has_replies: inputDrop.reply_placement_has_replies
        }
      : {}),
    ...(reason !== undefined && updateType === WsMessageType.DROP_UPDATE
      ? { reason }
      : {})
  };

  return JSON.stringify(dropUpdateRefMessage(refData));
}

export function serializeDropUpdateForRecipient(
  inputDrop: ApiDrop,
  creditLeft: number,
  reason?: string
): string {
  return serializeDropMessageForRecipient(
    inputDrop,
    creditLeft,
    WsMessageType.DROP_UPDATE,
    reason
  );
}

export function serializeDropRatingUpdateForRecipient(
  inputDrop: ApiDrop,
  creditLeft: number
): string {
  return serializeDropMessageForRecipient(
    inputDrop,
    creditLeft,
    WsMessageType.DROP_RATING_UPDATE
  );
}

export function serializeDropReactionUpdateForRecipient(
  inputDrop: ApiDrop,
  creditLeft: number
): string {
  return serializeDropMessageForRecipient(
    inputDrop,
    creditLeft,
    WsMessageType.DROP_REACTION_UPDATE
  );
}

const DEFAULT_VIEWER_CONTEXT = { author_blocked: false, drop_hidden: false };

/**
 * Authors whose identity changes what a recipient sees: those of drops in the
 * tree (root, quotes, reply targets) that are not publicly visible. Mirrors
 * the traversal and owner lookup in `applyGlobalModerationForRecipient`.
 */
function moderationRelevantAuthorIds(
  drop: ApiDrop,
  authorIdsByDropId: ReadonlyMap<string, string>
): Set<string> {
  const authors = new Set<string>();
  // Same path-scoped cycle guard as applyGlobalModerationForRecipient, so
  // both reach exactly the same nodes even when one id appears twice.
  const visit = (
    current: ApiDrop | ApiDropWithoutWave,
    path: ReadonlySet<string>
  ): void => {
    const status =
      current.moderation?.status ?? ApiDropModerationStatus.Visible;
    if (status !== ApiDropModerationStatus.Visible) {
      authors.add(authorIdsByDropId.get(current.id) ?? current.author.id);
    }
    if (path.has(current.id)) return;
    const nextPath = new Set(path).add(current.id);
    for (const part of current.parts) {
      if (part.quoted_drop?.drop) visit(part.quoted_drop.drop, nextPath);
    }
    if (current.reply_to?.drop) visit(current.reply_to.drop, nextPath);
  };
  visit(drop, new Set<string>());
  return authors;
}

/**
 * Returns the serialized frame for a recipient, building it once per
 * audience class. Everything recipient-specific in a drop frame is:
 * - whether the recipient authored a drop in the tree that is not publicly
 *   visible (moderation `can_view`),
 * - their `viewer_context`,
 * - their `credit_left` (participatory drops only),
 * - which reactors they have blocked.
 * Recipients with identical values share a payload, so a chat
 * message to 1,000 sockets is usually serialized once.
 */
export function createDropPayloadSerializer({
  audienceDrop,
  hiddenDropIds,
  authorIdsByDropId,
  viewerContexts,
  creditLefts,
  reactionsByDropId,
  blockedReactorsByViewer,
  useReference = false,
  updateType,
  reason,
  prevSerialNo,
  onSerialized
}: {
  audienceDrop: ApiDrop;
  hiddenDropIds: ReadonlySet<string>;
  authorIdsByDropId: ReadonlyMap<string, string>;
  viewerContexts: Readonly<Record<string, ApiDrop['viewer_context']>>;
  creditLefts: Readonly<Record<string, number>>;
  reactionsByDropId?: ReadonlyMap<string, DropReactionsResult>;
  blockedReactorsByViewer?: ReadonlyMap<string, readonly string[]>;
  useReference?: boolean;
  updateType: DropMessageType;
  reason?: string;
  /** Gap marker for a new drop's DROP_UPDATE (waves 1.5). */
  prevSerialNo?: number | null;
  onSerialized?: () => void;
}): (profileId: string | null) => string {
  if (useReference) {
    const payload = serializeDropUpdateReference(
      anonymizeDropBroadcast(audienceDrop, hiddenDropIds),
      updateType,
      reason
    );
    onSerialized?.();
    return () => payload;
  }
  const moderationAuthors = moderationRelevantAuthorIds(
    audienceDrop,
    authorIdsByDropId
  );
  const payloads = new Map<string, string>();
  return (profileId) => {
    const viewerContext =
      profileId === null
        ? DEFAULT_VIEWER_CONTEXT
        : (viewerContexts[profileId] ?? DEFAULT_VIEWER_CONTEXT);
    const creditLeft = profileId === null ? 0 : (creditLefts[profileId] ?? 0);
    const blockedReactorIds =
      (profileId && blockedReactorsByViewer?.get(profileId)) || [];
    const key = JSON.stringify([
      profileId !== null && moderationAuthors.has(profileId) ? profileId : null,
      viewerContext,
      creditLeft,
      blockedReactorIds
    ]);
    const cached = payloads.get(key);
    if (cached !== undefined) return cached;
    const recipientDrop = applyGlobalModerationForRecipient(
      audienceDrop,
      profileId,
      authorIdsByDropId,
      reactionsByDropId,
      blockedReactorIds
    );
    recipientDrop.viewer_context = viewerContext;
    const payload = serializeDropMessageForRecipient(
      anonymizeDropBroadcast(recipientDrop, hiddenDropIds),
      creditLeft,
      updateType,
      reason,
      prevSerialNo
    );
    onSerialized?.();
    payloads.set(key, payload);
    return payload;
  };
}

export class WsListenersNotifier {
  private readonly logger: Logger = Logger.get(this.constructor.name);

  constructor(
    private readonly appWebSockets: AppWebSockets,
    private readonly wsConnectionRepository: WsConnectionRepository,
    private readonly moderationDb: Pick<
      ContentModerationDb,
      'getViewerContextsForDrop' | 'findBlockedProfilePairs'
    > = contentModerationDb,
    private readonly wakeOutbox?: () => Promise<void>,
    private readonly fanoutQueue: WaveFanoutQueue = waveFanoutQueue,
    private readonly broadcastReactionsDb: Pick<
      ReactionsDb,
      'getByDropIds'
    > = reactionsDb,
    private readonly identityChainIdsFinder: Pick<
      IdentityChainIds,
      'findByProfileIds'
    > = identityChainIds,
    private readonly fanoutLedger: WaveFanoutLedger = waveFanoutLedger
  ) {}

  private get usesOutbox(): boolean {
    return !!this.wakeOutbox && process.env.NODE_ENV !== 'local';
  }

  private async legacyConnectionIds(
    ids: readonly string[],
    ctx: RequestContext = {}
  ): Promise<string[]> {
    return this.usesOutbox
      ? this.wsConnectionRepository.filterConnectionIdsByDeliveryMode(
          ids,
          false,
          ctx
        )
      : [...ids];
  }

  private async legacyRecipients<T extends { connectionId: string }>(
    rows: readonly T[],
    ctx: RequestContext = {}
  ): Promise<T[]> {
    if (!this.usesOutbox) return [...rows];
    const allowed = new Set(
      await this.legacyConnectionIds(
        rows.map((row) => row.connectionId),
        ctx
      )
    );
    return rows.filter((row) => allowed.has(row.connectionId));
  }

  private async sendLegacyNotification(input: {
    connectionId: string;
    message: string;
    batch?: DeliveryBatch;
  }): Promise<unknown> {
    return this.appWebSockets.send({
      ...input,
      ...(this.usesOutbox ? { legacyOnly: true } : {})
    });
  }

  private twoPhaseFanout = false;

  /**
   * Turns two-phase fan-out on for this process: drop frames go to open-wave
   * viewers here and to everyone else through the wave fan-out worker. The
   * API calls it at start, because a request waits for its sends. Every
   * other process that pushes frames keeps sending to everyone itself.
   */
  enableTwoPhaseFanout(): void {
    this.twoPhaseFanout = true;
  }

  async notifyAboutCompetitionUpdate(
    event: {
      event_id: string;
      event_version: number;
      event_type: string;
      occurred_at: number;
      wave_id: string;
      competition_id: string;
      competition_entry_id?: string;
      drop_id?: string;
    },
    visibilityGroupId: string | null,
    ctx: RequestContext
  ): Promise<void> {
    const recipients =
      await this.wsConnectionRepository.getCurrentlyOnlineCommunityMemberConnectionIdsForSystemBroadcast(
        { waveId: event.wave_id, groupId: visibilityGroupId },
        ctx
      );
    // Send invalidation identity only; signed commands and private draft rules
    // must never become websocket payloads. Draft suppression is producer-owned.
    const message = JSON.stringify({
      type: WsMessageType.COMPETITION_UPDATE,
      data: {
        event_id: event.event_id,
        event_version: event.event_version,
        event_type: event.event_type,
        occurred_at: event.occurred_at,
        wave_id: event.wave_id,
        competition_id: event.competition_id,
        competition_entry_id: event.competition_entry_id,
        drop_id: event.drop_id
      }
    });
    for (let offset = 0; offset < recipients.length; offset += 100) {
      await Promise.all(
        recipients
          .slice(offset, offset + 100)
          .map(({ connectionId }) =>
            this.appWebSockets.send({ connectionId, message })
          )
      );
    }
  }

  async notifyAboutIdentityNotificationsChanged(
    inputProfileIds: string[]
  ): Promise<void> {
    if (this.usesOutbox) await this.wakeOutbox!();

    const profileIds = Array.from(
      new Set(inputProfileIds.filter((profileId) => !!profileId))
    );
    if (!profileIds.length) {
      return;
    }
    try {
      const recipients = await this.legacyRecipients(
        await this.wsConnectionRepository.findNotificationConnectionIdsByIdentityIds(
          profileIds
        )
      );
      await forEachWebSocketRecipient(
        recipients,
        ({ connectionId, identityId }) =>
          this.sendLegacyNotification({
            connectionId,
            message: JSON.stringify(
              identityNotificationsChangedMessage(identityId)
            )
          })
      );
    } catch (error) {
      this.logger.error(
        `Sending notification invalidations to websockets failed. Profile ids: ${profileIds.join(',')}`,
        error
      );
    }
  }

  async notifyAboutDmUnreadStateChanged(
    states: ApiDmUnreadConversationState[],
    resolvedRecipients?: readonly NotificationConnectionRecipient[]
  ): Promise<void> {
    if (this.usesOutbox) await this.wakeOutbox!();

    const statesByProfileId = states.reduce((acc, state) => {
      const profileStates = acc.get(state.profile_id) ?? [];
      profileStates.push(state);
      acc.set(state.profile_id, profileStates);
      return acc;
    }, new Map<string, ApiDmUnreadConversationState[]>());
    if (!statesByProfileId.size) {
      return;
    }
    const profileIds = Array.from(statesByProfileId.keys());
    try {
      const recipients = await this.legacyRecipients(
        resolvedRecipients ??
          (await this.wsConnectionRepository.findNotificationConnectionIdsByIdentityIds(
            profileIds
          ))
      );
      // Each frame is independent: a failed conversation must not skip later
      // states for the same recipient. Generate lazily to keep fan-out bounded.
      const frames = function* () {
        for (const { connectionId, identityId } of recipients) {
          for (const state of statesByProfileId.get(identityId) ?? []) {
            yield { connectionId, state };
          }
        }
      };
      await forEachWebSocketRecipient(frames(), ({ connectionId, state }) =>
        this.sendLegacyNotification({
          connectionId,
          message: JSON.stringify(dmUnreadStateChangedMessage(state))
        })
      );
    } catch (error) {
      this.logger.error(
        `Sending DM unread states to websockets failed. Profile ids: ${profileIds.join(',')}`,
        error
      );
    }
  }

  async findConnectedNotificationRecipients(
    inputProfileIds: string[]
  ): Promise<NotificationConnectionRecipient[]> {
    const profileIds = Array.from(
      new Set(inputProfileIds.filter((profileId) => !!profileId))
    );
    if (!profileIds.length) {
      return [];
    }
    try {
      return await this.wsConnectionRepository.findNotificationConnectionIdsByIdentityIds(
        profileIds
      );
    } catch (error) {
      this.logger.error(
        `Resolving DM unread websocket recipients failed. Profile ids: ${profileIds.join(',')}`,
        error
      );
      return [];
    }
  }

  /**
   * `prevSerialNo`: pass it for a new drop only (waves 1.5 gap marker). It
   * is the serial of the previous surviving drop in the wave, or null.
   */
  async notifyAboutDropUpdate(
    inputDrop: ApiDrop,
    ctx: RequestContext,
    options: {
      reason?: string;
      useSystemBroadcastAudience?: boolean;
      prevSerialNo?: number | null;
      newDrop?: boolean;
    } = {}
  ): Promise<void> {
    await this.notifyDropMessage(
      inputDrop,
      ctx,
      WsMessageType.DROP_UPDATE,
      options
    );
  }

  async notifyAboutDropRatingUpdate(
    drop: ApiDrop,
    ctx: RequestContext
  ): Promise<void> {
    await this.notifyDropMessage(drop, ctx, WsMessageType.DROP_RATING_UPDATE);
  }

  async notifyAboutDropReactionUpdate(
    drop: ApiDrop,
    ctx: RequestContext
  ): Promise<void> {
    await this.notifyDropMessage(drop, ctx, WsMessageType.DROP_REACTION_UPDATE);
  }

  private async notifyDropMessage(
    inputDrop: ApiDrop,
    ctx: RequestContext,
    updateType: DropMessageType,
    {
      reason,
      useSystemBroadcastAudience = false,
      prevSerialNo,
      newDrop = prevSerialNo !== undefined
    }: {
      reason?: string;
      useSystemBroadcastAudience?: boolean;
      prevSerialNo?: number | null;
      newDrop?: boolean;
    } = {}
  ): Promise<void> {
    if (this.usesOutbox) await this.wakeOutbox!();

    const timerName = `${this.constructor.name}->${
      {
        [WsMessageType.DROP_UPDATE]: 'notifyAboutDrop',
        [WsMessageType.DROP_RATING_UPDATE]: 'notifyAboutDropRatingUpdate',
        [WsMessageType.DROP_REACTION_UPDATE]: 'notifyAboutDropReactionUpdate'
      }[updateType]
    }`;
    ctx.timer?.start(timerName);
    const serverReceivedAt = serverReceivedAtFromTimer(ctx.timer);
    const measurement = new FanoutMeasurement(updateType, serverReceivedAt);
    try {
      const onlineProfiles = await this.legacyRecipients(
        useSystemBroadcastAudience
          ? await this.wsConnectionRepository.getCurrentlyOnlineCommunityMemberConnectionIdsForSystemBroadcast(
              {
                groupId: inputDrop.wave.visibility_group_id,
                waveId: inputDrop.wave.id
              },
              ctx
            )
          : await this.wsConnectionRepository.getCurrentlyOnlineCommunityMemberConnectionIds(
              {
                groupId: inputDrop.wave.visibility_group_id,
                waveId: inputDrop.wave.id
              },
              ctx
            ),
        ctx
      );
      measurement.queryDone(onlineProfiles.length);
      if (!onlineProfiles.length) return;
      const audienceDrop = await this.restrictMentionedWavesToShowable(
        await this.restrictQuotesToWaveAudience(inputDrop, ctx),
        ctx
      );
      const { hiddenDropIds, authorIdsByDropId } =
        await this.getBroadcastAnonymity(audienceDrop, ctx);
      const frames: DropFrames = {
        audienceDrop,
        hiddenDropIds,
        authorIdsByDropId,
        newDrop,
        updateType,
        reason,
        ...(updateType === WsMessageType.DROP_UPDATE &&
        prevSerialNo !== undefined
          ? { prevSerialNo }
          : {})
      };
      const fanout = await this.planAsyncFanout(
        frames,
        onlineProfiles,
        inputDrop.wave.id,
        ctx
      );
      if (!fanout?.split) {
        await this.deliverDropFrames(
          frames,
          onlineProfiles,
          serverReceivedAt,
          measurement,
          ctx
        );
        return;
      }
      await this.deliverWithAsyncFanout(
        frames,
        fanout.split,
        fanout.fanoutId,
        serverReceivedAt,
        measurement,
        ctx
      );
    } catch (e) {
      logDropNotificationFailure(this.logger, updateType, inputDrop, e);
    } finally {
      ctx.timer?.stop(timerName);
      measurement.emit({
        drop_id: inputDrop.id,
        wave_id: inputDrop.wave?.id ?? null
      });
    }
  }

  private async getBroadcastReactions({
    dropIds,
    viewerProfileIds,
    ctx
  }: {
    dropIds: string[];
    viewerProfileIds: string[];
    ctx: RequestContext;
  }) {
    if (!dropIds.length) return {};
    try {
      // Edits and votes also send full drop snapshots. A replica can replace
      // newer reactions with stale ones, and the author's list may be filtered.
      const reactionsByDropId = await this.broadcastReactionsDb.getByDropIds(
        dropIds,
        null,
        { connection: ctx.connection, timer: ctx.timer },
        DbPoolName.WRITE
      );
      const blockedReactorsByViewer = await this.getBlockedReactorsByViewer(
        reactionsByDropId,
        viewerProfileIds,
        ctx
      );
      return { reactionsByDropId, blockedReactorsByViewer };
    } catch (error) {
      // The reference lets each recipient refetch without disclosing reactions.
      this.logger.warn(
        `Sending a drop reference after reaction read failed: ${normalizedErrorForLog(error)}`
      );
      return null;
    }
  }

  private async getBlockedReactorsByViewer(
    reactionsByDropId: ReadonlyMap<string, DropReactionsResult>,
    viewerProfileIds: string[],
    ctx: RequestContext
  ) {
    const blockedReactorsByViewer = new Map<string, string[]>();
    if (!viewerProfileIds.length) return blockedReactorsByViewer;
    const reactorIds = new Set<string>();
    reactionsByDropId.forEach(({ reactions }) => {
      for (const reaction of reactions) {
        for (const profile of reaction.profiles) reactorIds.add(profile.id);
      }
    });
    if (!reactorIds.size) return blockedReactorsByViewer;
    const blockPairs = await this.moderationDb.findBlockedProfilePairs(
      viewerProfileIds,
      Array.from(reactorIds),
      ctx.connection,
      DbPoolName.WRITE
    );
    for (const { blocker_profile_id, blocked_profile_id } of blockPairs) {
      const blockedReactors =
        blockedReactorsByViewer.get(blocker_profile_id) ?? [];
      blockedReactors.push(blocked_profile_id);
      blockedReactorsByViewer.set(blocker_profile_id, blockedReactors);
    }
    blockedReactorsByViewer.forEach((ids) => {
      ids.sort((left, right) => left.localeCompare(right));
    });
    return blockedReactorsByViewer;
  }

  /**
   * Null in a process without two-phase fan-out. Otherwise the fan-out's id
   * and its split, if it has one. Every frame is recorded as the newest of
   * its kind, also one this request sends whole: an older frame of that kind
   * may still be queued and must not follow this one. If a caller's
   * transaction then rolls back, the record only makes the worker skip that
   * older frame.
   */
  private async planAsyncFanout(
    frames: DropFrames,
    recipients: readonly WaveRecipient[],
    waveId: string,
    ctx: RequestContext
  ): Promise<{ fanoutId: string; split: AsyncFanoutSplit | null } | null> {
    if (!this.twoPhaseFanout) return null;
    const fanoutId = randomUUID();
    const [split] = await Promise.all([
      this.splitForAsyncFanout(recipients, waveId, ctx),
      this.fanoutLedger.markLatest(fanoutFrameKey(frames), fanoutId)
    ]);
    return { fanoutId, split };
  }

  /**
   * Two-phase fan-out: the request sends only to the sockets that have the
   * wave open, and the wave fan-out worker sends to everyone else. Returns
   * null when the whole audience is sent here as before: the queue has
   * been failing, the caller is inside a transaction, the audience is
   * small, or the viewers could not be read.
   */
  private async splitForAsyncFanout(
    recipients: readonly WaveRecipient[],
    waveId: string,
    ctx: RequestContext
  ): Promise<AsyncFanoutSplit | null> {
    // The queue has been failing: do not make this request wait on it.
    if (this.fanoutQueue.isAccepting?.() === false) return null;
    // A caller inside a transaction has not committed yet: the worker would
    // read the state from before the change, or send a frame for a change
    // that is then rolled back.
    if (ctx.connection) return null;
    if (recipients.length <= wholeAudienceInlineMax()) return null;
    const viewingProfileIds = await this.findViewingProfileIds(waveId, ctx);
    if (!viewingProfileIds) return null;
    // A tab with the wave open has a socket subscribed to it (its typing
    // socket); the same profile's app sockets are the ones that receive the
    // frame. A signed-out viewer's socket is itself subscribed to the wave.
    const viewers: WaveRecipient[] = [];
    const others: WaveRecipient[] = [];
    for (const recipient of recipients) {
      const isViewer =
        recipient.wave_id === waveId ||
        (recipient.profileId !== null &&
          viewingProfileIds.has(recipient.profileId));
      (isViewer ? viewers : others).push(recipient);
    }
    const limit = inlineFanoutLimit();
    return {
      inline: viewers.slice(0, limit),
      deferred: [...viewers.slice(limit), ...others]
    };
  }

  /** Null when the read fails: the caller then sends to everyone itself. */
  private async findViewingProfileIds(
    waveId: string,
    ctx: RequestContext
  ): Promise<Set<string> | null> {
    try {
      return await this.wsConnectionRepository.findProfileIdsViewingWave(
        waveId,
        ctx
      );
    } catch (error) {
      this.logger.warn({
        code: 'WS_ASYNC_FANOUT_VIEWERS_UNAVAILABLE',
        error: normalizedErrorForLog(error)
      });
      return null;
    }
  }

  private async deliverWithAsyncFanout(
    frames: DropFrames,
    split: AsyncFanoutSplit,
    fanoutId: string,
    serverReceivedAt: number | null,
    measurement: FanoutMeasurement,
    ctx: RequestContext
  ): Promise<void> {
    const { jobs, unqueueable } = buildDropFramesJobs(
      {
        update_type: frames.updateType,
        ...(frames.reason === undefined ? {} : { reason: frames.reason }),
        ...(frames.prevSerialNo === undefined
          ? {}
          : { prev_serial_no: frames.prevSerialNo }),
        new_drop: frames.newDrop === true,
        fanout_id: fanoutId,
        server_received_at: serverReceivedAt,
        enqueued_at: Date.now(),
        drop: frames.audienceDrop,
        hidden_drop_ids: Array.from(frames.hiddenDropIds),
        author_ids_by_drop_id: Array.from(frames.authorIdsByDropId.entries())
      },
      split.deferred.map(recipientToQueued),
      fanoutChunkSize()
    );
    // The viewers' sends and the hand-off run together; both are awaited.
    const [, handOff] = await Promise.all([
      this.deliverDropFrames(
        frames,
        split.inline,
        serverReceivedAt,
        measurement,
        ctx
      ),
      this.handOff(fanoutId, jobs)
    ]);
    // Whatever the queue did not take is sent here, never dropped.
    const fallback = [...unqueueable, ...handOff.notTaken];
    if (jobs.length) {
      measurement.handedOff(
        split.deferred.length - fallback.length,
        handOff.milliseconds
      );
    }
    if (!fallback.length) return;
    measurement.fellBack(fallback.length);
    await this.deliverDropFrames(
      frames,
      fallback.map(queuedToRecipient),
      serverReceivedAt,
      measurement,
      ctx
    );
  }

  /**
   * Hands the jobs to the queue and returns the recipients it did not take.
   * A job reported as rejected may have reached the queue after all (a send
   * that timed out), so each rejected chunk is claimed first: whichever
   * side claims a chunk sends it, and the other leaves it alone.
   */
  private async handOff(
    fanoutId: string,
    jobs: readonly (DropFramesJob | DropDeleteJob)[]
  ): Promise<{ notTaken: QueuedRecipient[]; milliseconds: number }> {
    if (!jobs.length) return { notTaken: [], milliseconds: 0 };
    const startedAt = Date.now();
    const rejected = await this.fanoutQueue.enqueue(jobs);
    const milliseconds = Date.now() - startedAt;
    const claimed = await Promise.all(
      rejected.map(async (job) =>
        (await this.fanoutLedger.claim(fanoutId, job.chunk))
          ? job.recipients
          : []
      )
    );
    return { notTaken: claimed.flat(), milliseconds };
  }

  /**
   * Worker side of the two-phase fan-out: sends one queued chunk. Payload
   * inputs that depend on the recipient are read here, once per chunk. A
   * failure before the chunk is claimed is rethrown so SQS retries it. Once
   * it is claimed, failures are logged and a redelivery is skipped, because
   * sending it again would repeat frames to recipients that already have
   * them. A chunk is also skipped when a newer frame of the same kind went
   * out for the drop, the drop was deleted, or the job is older than the
   * queue keeps a message. The first two are checked on arrival, again
   * after the payload inputs are read, and between batches of sends.
   */
  async deliverQueuedDropFrames(job: DropFramesJob): Promise<void> {
    const startedAt = Date.now();
    const measurement = new FanoutMeasurement(
      job.update_type,
      job.server_received_at,
      Date.now,
      'async'
    );
    measurement.queryDone(job.recipients.length);
    const frames: DropFrames = {
      audienceDrop: job.drop,
      hiddenDropIds: new Set(job.hidden_drop_ids),
      authorIdsByDropId: new Map(job.author_ids_by_drop_id),
      updateType: job.update_type,
      newDrop: job.new_drop ?? job.prev_serial_no !== undefined,
      reason: job.reason,
      ...(job.prev_serial_no === undefined
        ? {}
        : { prevSerialNo: job.prev_serial_no })
    };
    let skipped: string | null = null;
    try {
      // Only a dead-letter redrive delivers a job this old, and the fan-out
      // record no longer knows whether it was sent, replaced or deleted.
      skipped =
        startedAt - job.enqueued_at > WAVE_FANOUT_JOB_MAX_AGE_MS
          ? 'expired'
          : await this.sendQueuedChunk(job, frames, measurement);
    } finally {
      measurement.emit({
        drop_id: job.drop.id,
        wave_id: job.drop.wave?.id ?? null,
        chunk: job.chunk,
        queue_wait_ms: startedAt - job.enqueued_at,
        ...(skipped === null ? {} : { skipped })
      });
    }
  }

  /** Returns why the chunk was not sent in full, or null when it was. */
  private async sendQueuedChunk(
    job: DropFramesJob,
    frames: DropFrames,
    measurement: FanoutMeasurement
  ): Promise<string | null> {
    // Jobs queued before the ledger existed carry no id and are just sent.
    const fanoutId = job.fanout_id;
    const staleReason = async () =>
      fanoutId === undefined
        ? null
        : this.fanoutLedger.staleReason(fanoutFrameKey(frames), fanoutId);
    const staleOnArrival = await staleReason();
    if (staleOnArrival) return staleOnArrival;
    const sends = await this.prepareDropFrames(
      frames,
      job.recipients.map(queuedToRecipient),
      measurement,
      {}
    );
    // Reading the inputs took a while: a newer frame may have gone out, or
    // the drop may have been deleted, since the first check.
    const staleAfterPrepare = await staleReason();
    if (staleAfterPrepare) return staleAfterPrepare;
    if (
      fanoutId !== undefined &&
      !(await this.fanoutLedger.claim(fanoutId, job.chunk))
    ) {
      return 'duplicate';
    }
    return this.sendQueuedInBatches(job, sends, measurement, staleReason);
  }

  /**
   * Sends a claimed chunk a batch at a time and checks after every batch
   * that it is still current, so a chunk that is replaced, or whose drop is
   * deleted, while it is being sent stops there. Returns why it stopped, or
   * null when everything was sent. A failed batch is logged and does not
   * stop the later ones.
   *
   * A delete that is recorded while a batch is being sent may reach a
   * recipient before that batch's frame does. The batch is then followed by
   * the drop's delete frame, so the delete stays the last frame of the drop.
   * Earlier batches had finished before the delete was recorded and need
   * nothing.
   */
  private async sendQueuedInBatches(
    job: DropFramesJob,
    sends: readonly FanoutSend[],
    measurement: FanoutMeasurement,
    staleReason: () => Promise<string | null>
  ): Promise<string | null> {
    for (
      let offset = 0;
      offset < sends.length;
      offset += QUEUED_SEND_BATCH_SIZE
    ) {
      const batch = sends.slice(offset, offset + QUEUED_SEND_BATCH_SIZE);
      try {
        await this.sendToAll(batch, job.server_received_at, measurement);
      } catch (error) {
        logDropNotificationFailure(
          this.logger,
          `${job.update_type} queued chunk ${job.chunk}`,
          job.drop,
          error
        );
      }
      const stale = await staleReason();
      if (stale === 'deleted') await this.followWithDropDelete(job, batch);
      const sentAll = offset + QUEUED_SEND_BATCH_SIZE >= sends.length;
      if (stale && !sentAll) return stale;
    }
    return null;
  }

  /** Sends the drop's delete frame to a batch that a delete may have passed. */
  private async followWithDropDelete(
    job: DropFramesJob,
    batch: readonly FanoutSend[]
  ): Promise<void> {
    const message = dropDeleteFrameOf(job.drop);
    if (message === null) {
      // Without the wave id and serial number there is no frame to build:
      // these recipients may keep the deleted drop until their next load.
      this.logger.warn({
        code: 'WAVE_FANOUT_DELETE_FOLLOW_UP_SKIPPED',
        drop_id: scalarForLog(job.drop.id),
        chunk: job.chunk,
        recipients: batch.length
      });
      return;
    }
    const measurement = new FanoutMeasurement(
      WsMessageType.DROP_DELETE,
      null,
      Date.now,
      'async'
    );
    measurement.queryDone(batch.length);
    measurement.prepareDone();
    measurement.serialized();
    try {
      await this.sendToAll(sendsOfOneFrame(message, batch), null, measurement);
    } catch (error) {
      logDropNotificationFailure(
        this.logger,
        `${WsMessageType.DROP_DELETE} after queued chunk ${job.chunk}`,
        job.drop,
        error
      );
    } finally {
      measurement.emit({
        drop_id: job.drop.id,
        wave_id: job.drop.wave?.id ?? null,
        chunk: job.chunk,
        resent_after: job.update_type
      });
    }
  }

  /**
   * Worker side of a split delete: sends one queued chunk of a drop's
   * delete frame. The frame is the same for every recipient and nothing
   * replaces a delete, so nothing is read and the fan-out record is asked
   * only to claim the chunk. A second delivery of a claimed chunk and a job
   * older than the queue keeps a message are skipped. After the claim a
   * failure is logged and not rethrown, as for drop frames, because a retry
   * would be skipped.
   */
  async deliverQueuedDropDelete(job: DropDeleteJob): Promise<void> {
    const startedAt = Date.now();
    const measurement = new FanoutMeasurement(
      WsMessageType.DROP_DELETE,
      job.server_received_at,
      Date.now,
      'async'
    );
    measurement.queryDone(job.recipients.length);
    let skipped: string | null = null;
    try {
      skipped = await this.sendQueuedDropDelete(job, startedAt, measurement);
    } finally {
      measurement.emit({
        drop_id: job.drop.drop_id,
        wave_id: job.drop.wave_id,
        chunk: job.chunk,
        queue_wait_ms: startedAt - job.enqueued_at,
        ...(skipped === null ? {} : { skipped })
      });
    }
  }

  /** Returns why the chunk was not sent, or null when it was. */
  private async sendQueuedDropDelete(
    job: DropDeleteJob,
    startedAt: number,
    measurement: FanoutMeasurement
  ): Promise<string | null> {
    if (startedAt - job.enqueued_at > WAVE_FANOUT_JOB_MAX_AGE_MS)
      return 'expired';
    if (!(await this.fanoutLedger.claim(job.fanout_id, job.chunk)))
      return 'duplicate';
    measurement.prepareDone();
    measurement.serialized();
    const message = JSON.stringify(dropDeleteMessage(job.drop));
    try {
      await this.sendToAll(
        sendsOfOneFrame(
          message,
          job.recipients.map(({ c }) => ({ connectionId: c }))
        ),
        job.server_received_at,
        measurement
      );
    } catch (error) {
      this.logger.error(
        `${WsMessageType.DROP_DELETE} queued chunk ${job.chunk} websocket notification failed: drop_id=${scalarForLog(
          job.drop.drop_id
        )} wave_id=${scalarForLog(job.drop.wave_id)} error=${normalizedErrorForLog(error)}`
      );
    }
    return null;
  }

  /** Reads per-recipient payload inputs once, then sends. */
  private async deliverDropFrames(
    frames: DropFrames,
    recipients: readonly WaveRecipient[],
    serverReceivedAt: number | null,
    measurement: FanoutMeasurement,
    ctx: RequestContext
  ): Promise<void> {
    if (!recipients.length) return;
    const sends = await this.prepareDropFrames(
      frames,
      recipients,
      measurement,
      ctx
    );
    await this.sendToAll(sends, serverReceivedAt, measurement);
  }

  private async prepareDropFrames(
    frames: DropFrames,
    recipients: readonly WaveRecipient[],
    measurement: FanoutMeasurement,
    ctx: RequestContext
  ): Promise<FanoutSend[]> {
    const { audienceDrop, authorIdsByDropId, newDrop } = frames;
    const viewerProfileIds = Array.from(
      new Set(
        recipients
          .map(({ profileId }) => profileId)
          .filter((profileId): profileId is string => profileId !== null)
      )
    );
    const creditLefts = await this.getCreditLeftsForOnlineProfiles(
      [...recipients],
      audienceDrop
    );
    const viewerContexts = await this.moderationDb.getViewerContextsForDrop(
      {
        dropId: audienceDrop.id,
        authorProfileId:
          authorIdsByDropId.get(audienceDrop.id) ?? audienceDrop.author.id,
        viewerProfileIds
      },
      ctx.connection
    );
    const reactionDropIds = getEmbeddedDropIds(audienceDrop).filter(
      (id) =>
        !newDrop || id !== audienceDrop.id || !!audienceDrop.reactions?.length
    );
    const reactionSnapshot = await this.getBroadcastReactions({
      dropIds: reactionDropIds,
      viewerProfileIds,
      ctx
    });
    const payloadFor = createDropPayloadSerializer({
      ...frames,
      viewerContexts,
      creditLefts,
      ...(reactionSnapshot ?? { useReference: true }),
      onSerialized: () => measurement.serialized()
    });
    measurement.prepareDone();
    return recipients.map(({ connectionId, profileId }) => ({
      connectionId,
      message: () => payloadFor(profileId)
    }));
  }

  /**
   * Sends one frame per recipient through #2111's send scheduler, with
   * bookkeeping and delivery metrics batched for the fan-out.
   */
  private async sendToAll(
    sends: readonly FanoutSend[],
    serverReceivedAt: number | null,
    measurement: FanoutMeasurement
  ): Promise<void> {
    await this.withDeliveryBatch(
      (batch) =>
        forEachWebSocketRecipient(sends, (send) => {
          // AppWebSockets.send re-reads the connection row before sending.
          measurement.connectionRead();
          return this.sendMeasured(
            send.connectionId,
            send.message(),
            serverReceivedAt,
            measurement,
            batch
          );
        }),
      measurement
    );
  }

  /**
   * Batches post-send bookkeeping and delivery metrics for one fan-out; the
   * deferred bookkeeping is awaited before this returns.
   */
  private async withDeliveryBatch(
    run: (batch: DeliveryBatch) => Promise<void>,
    measurement?: FanoutMeasurement
  ): Promise<void> {
    const settlements: Promise<unknown>[] = [];
    const batch: DeliveryBatch = {
      defer: (settlement) => settlements.push(settlement),
      metrics: new DeliveryMetricsBatch(),
      ...(measurement && {
        claimTimed: (milliseconds: number) =>
          measurement.claimTimed(milliseconds),
        // One frame type per fan-out: delivery need not parse each frame.
        frameType: measurement.frameType
      })
    };
    try {
      await run(batch);
    } finally {
      const settled = await Promise.allSettled(settlements);
      const failed = settled.filter(
        (result) => result.status === 'rejected'
      ).length;
      if (failed) {
        this.logger.warn({
          code: 'WS_DELIVERY_BOOKKEEPING_FAILED',
          failed,
          total: settled.length
        });
      }
      batch.metrics.flush();
    }
  }

  /** Stamps delivery times on the frame and records the send's outcome. */
  private async sendMeasured(
    connectionId: string,
    message: string,
    serverReceivedAt: number | null,
    measurement: FanoutMeasurement,
    batch?: DeliveryBatch
  ): Promise<unknown> {
    const sentAt = Date.now();
    try {
      const result = await this.sendLegacyNotification({
        connectionId,
        message: withDeliveryTimestamps(message, { serverReceivedAt, sentAt }),
        ...(batch ? { batch } : {})
      });
      measurement.sendSettled(sentAt, sendOutcome(result));
      return result;
    } catch (error) {
      measurement.sendSettled(sentAt, 'error');
      throw error;
    }
  }

  /**
   * Sends the sender's typing frame to the wave's typing audience. Resolves
   * true when at least one recipient accepted it (inline send, or durable
   * queue for a durable-capable socket), false when nothing was accepted (no
   * recipient socket, or every send was gone/failed); access and send
   * failures reject as before.
   */
  async notifyAboutUserIsTyping({
    identityId,
    waveId
  }: {
    identityId: string;
    waveId: string;
  }): Promise<boolean> {
    let stage = 'identity';
    try {
      if (identityId === ANON_USER_ID) {
        throw new UnauthorisedException('Authentication required');
      }
      const identityEntity =
        await identitiesDb.getIdentityByProfileId(identityId);
      if (!identityEntity) {
        throw new UnauthorisedException('Authentication required');
      }
      stage = 'recipients';
      const recipients = await this.wsConnectionRepository
        .getCurrentlyOnlineCommunityMemberConnectionIds(
          { waveId, groupId: null },
          {
            authenticationContext:
              AuthenticationContext.fromProfileId(identityId)
          },
          // Typing rides on sockets subscribed to this wave, including the
          // typing-purpose socket that is left out of every other frame.
          { includeTypingSockets: true }
        )
        .then((res) => res.filter((it) => it.wave_id === waveId));
      // Group metadata visibility alone is insufficient: the sender must also
      // be in the current child/parent membership intersection on this wave.
      if (!recipients.some((it) => it.profileId === identityId)) {
        throw new NotFoundException('Wave not found');
      }
      const connectionIds = recipients.map((it) => it.connectionId);
      if (!connectionIds.length) return false;
      stage = 'profile_enrichment';
      const [
        mainStageSubscriptions,
        mainStageWins,
        artistOfPrevoteCards,
        waveCreatorIds,
        profileWaveIds,
        chainIds,
        validatorSince
      ] = await Promise.all([
        identitiesDb.getActiveMainStageDropIds([identityId], {}),
        identitiesDb.getMainStageWinnerDropIds([identityId], {}),
        identitiesDb.getArtistOfPrevoteCards([identityId], {}),
        identitiesDb.getWaveCreatorProfileIds([identityId]),
        profileWavesDb.findProfileWaveIdsByProfileIds([identityId], {}),
        this.identityChainIdsFinder.findByProfileIds([identityId], {}),
        validatorBadges.getValidatorSinceByProfileIds([identityId])
      ]);
      const profile: Omit<ApiProfileMin, 'subscribed_actions'> = {
        id: identityId,
        chain_id: identityChainIdOf(chainIds, identityId),
        handle: identityEntity.handle!,
        pfp: identityEntity.pfp,
        banner1_color: identityEntity.banner1,
        banner2_color: identityEntity.banner2,
        cic: identityEntity.cic,
        rep: identityEntity.rep,
        tdh: identityEntity.tdh,
        tdh_rate: identityEntity.basetdh_rate,
        xtdh: identityEntity.xtdh,
        xtdh_rate: identityEntity.xtdh_rate,
        level: getLevelFromScore(identityEntity.level_raw),
        classification: identityEntity.classification
          ? (enums.resolve(
              ApiProfileClassification,
              identityEntity.classification as string
            ) ?? ApiProfileClassification.Pseudonym)
          : ApiProfileClassification.Pseudonym,
        sub_classification: identityEntity.sub_classification,
        archived: false,
        primary_address: identityEntity.primary_address,
        profile_wave_id: profileWaveIds[identityId] ?? null,
        active_main_stage_submission_ids:
          mainStageSubscriptions[identityId] ?? [],
        winner_main_stage_drop_ids: mainStageWins[identityId] ?? [],
        artist_of_prevote_cards: artistOfPrevoteCards[identityId] ?? [],
        is_wave_creator: waveCreatorIds.has(identityId),
        ...validatorSinceOf(validatorSince, identityId)
      };
      // Serialized once: every recipient receives the identical frame.
      const message = JSON.stringify(
        userIsTypingMessage({
          wave_id: waveId,
          timestamp: Time.currentMillis(),
          profile: profile
        })
      );
      stage = 'delivery';
      let delivered = false;
      // The bounded recipient pool shared by every other fan-out, so a busy
      // wave's typing frames cannot open an unbounded number of sends.
      await forEachWebSocketRecipient(
        connectionIds,
        async (connectionId: string) => {
          const result = await this.appWebSockets.send({
            connectionId,
            message
          });
          // A durable-capable recipient's frame is accepted into its queue
          // (resync_pending) rather than sent inline; both count as accepted.
          if (isAcceptedTypingOutcome(sendOutcome(result))) delivered = true;
        }
      );
      return delivered;
    } catch (error) {
      if (!isExpectedClientError(error)) {
        try {
          this.logger.error({
            code: 'WS_TYPING_FAILED',
            stage,
            ...typingFailureDetails(error)
          });
        } catch {
          // Diagnostic failure must not replace the original operation error.
        }
      }
      throw error;
    }
  }

  private async getBroadcastAnonymity(drop: ApiDrop, ctx: RequestContext) {
    const hiddenDropIds = await competitionAnonymityService.hiddenDropIds(
      getEmbeddedDropIds(drop),
      ctx,
      { includeOwner: true }
    );
    // API mappers may already have hidden an author's public projection. Keep
    // real ownership in a separate map used only for moderation decisions.
    const hiddenDrops = hiddenDropIds.size
      ? await dropsDb.getDropsByIds(Array.from(hiddenDropIds), ctx.connection)
      : [];
    return {
      hiddenDropIds,
      authorIdsByDropId: new Map(
        hiddenDrops.map((entity) => [entity.id, entity.author_id])
      )
    };
  }

  private async restrictQuotesToWaveAudience(
    inputDrop: ApiDrop,
    ctx: RequestContext
  ): Promise<ApiDrop> {
    const quotedDropIds = getQuotedDropIds(inputDrop);
    if (!quotedDropIds.length) {
      return inputDrop;
    }
    const visibleQuotedDropIds =
      await this.wsConnectionRepository.findDropIdsReadableByWaveAudience(
        { waveId: inputDrop.wave.id, dropIds: quotedDropIds },
        ctx
      );
    return redactQuotedDropsOutsideAudience(inputDrop, visibleQuotedDropIds);
  }

  /** Resolves mentioned wave visibility once per broadcast frame. */
  private async restrictMentionedWavesToShowable(
    inputDrop: ApiDrop,
    ctx: RequestContext
  ): Promise<ApiDrop> {
    const mentionedWaveIds = getMentionedWaveIdsWithDetails(inputDrop);
    if (!mentionedWaveIds.length) {
      return inputDrop;
    }
    const showableWaveIds =
      await this.wsConnectionRepository.findWaveIdsShowableToAnyAudience(
        mentionedWaveIds,
        ctx
      );
    return redactMentionedWavesOutsideShowableSet(inputDrop, showableWaveIds);
  }

  private async getCreditLeftsForOnlineProfiles(
    onlineProfiles: { connectionId: string; profileId: string | null }[],
    inputDrop: ApiDrop
  ) {
    const profileIds = onlineProfiles
      .map((p) => p.profileId)
      .filter((it) => !!it) as string[];
    let creditLefts: Record<string, number> = {};
    if (inputDrop.drop_type === ApiDropType.Participatory) {
      if (inputDrop.wave.voting_credit_type === ApiWaveCreditType.Rep) {
        creditLefts =
          await this.wsConnectionRepository.getCreditLeftForProfilesForRepBasedWave(
            {
              profileIds,
              waveId: inputDrop.wave.id,
              dropId: inputDrop.id
            }
          );
      } else {
        creditLefts =
          await this.wsConnectionRepository.getCreditLeftForProfilesForTdhBasedWave(
            { waveId: inputDrop.wave.id, dropId: inputDrop.id, profileIds }
          );
      }
    }
    return creditLefts;
  }

  async notifyAboutDropDelete(
    dropInfo: { drop_id: string; wave_id: string; drop_serial: number },
    visibility_group_id: string | null,
    ctx: RequestContext
  ): Promise<void> {
    ctx.timer?.start(`${this.constructor.name}->notifyAboutDropDelete`);
    await this.notifyAboutDropDeletes([dropInfo], visibility_group_id, ctx);
    ctx.timer?.stop(`${this.constructor.name}->notifyAboutDropDelete`);
  }

  async notifyAboutDropDeletes(
    dropInfos: readonly DropDeleteMessageData[],
    visibility_group_id: string | null,
    ctx: RequestContext
  ): Promise<void> {
    if (this.usesOutbox) await this.wakeOutbox!();

    if (!dropInfos.length) {
      return;
    }
    const firstDrop = dropInfos[0];
    const timerName = `${this.constructor.name}->notifyAboutDropDeletes`;
    ctx.timer?.start(timerName);
    const serverReceivedAt = serverReceivedAtFromTimer(ctx.timer);
    const measurement = new FanoutMeasurement(
      WsMessageType.DROP_DELETE,
      serverReceivedAt
    );
    try {
      // Recorded before any delete frame is sent or queued: a frame of the
      // drop that is still queued, or is queued after this, must not follow
      // the delete. Today's callers push after their transaction commits.
      // A caller that pushed inside a transaction that then rolled back
      // would already have sent the delete frame to every socket; the
      // record would add that the worker skips the drop's queued frames and
      // follows a chunk on its way with a delete frame. Those sockets hide
      // a drop that still exists until they next load the wave.
      if (this.twoPhaseFanout) {
        await this.fanoutLedger.markDeleted(
          dropInfos.map((dropInfo) => dropInfo.drop_id)
        );
      }
      const onlineClients = await this.legacyRecipients(
        await this.wsConnectionRepository.getCurrentlyOnlineCommunityMemberConnectionIds(
          {
            groupId: visibility_group_id,
            waveId: firstDrop.wave_id
          },
          ctx
        ),
        ctx
      );
      measurement.queryDone(onlineClients.length * dropInfos.length);
      const split = await this.splitDropDeletes(dropInfos, onlineClients, ctx);
      measurement.prepareDone();
      if (!onlineClients.length) return;
      if (split) {
        measurement.serialized();
        await this.deliverDropDeleteWithAsyncFanout(
          firstDrop,
          JSON.stringify(dropDeleteMessage(firstDrop)),
          split,
          serverReceivedAt,
          measurement
        );
        return;
      }
      const connectionIds = onlineClients.map((it) => it.connectionId);
      let pendingSends: Promise<unknown>[] = [];
      const sendFailures: unknown[] = [];
      const flushPendingSends = async (): Promise<void> => {
        const results = await Promise.allSettled(pendingSends);
        sendFailures.push(
          ...results.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : []
          )
        );
        pendingSends = [];
      };
      for (const dropInfo of dropInfos) {
        const message = JSON.stringify(dropDeleteMessage(dropInfo));
        measurement.serialized();
        for (const connectionId of connectionIds) {
          measurement.connectionRead();
          pendingSends.push(
            this.sendMeasured(
              connectionId,
              message,
              serverReceivedAt,
              measurement
            )
          );
          if (pendingSends.length === DROP_DELETE_NOTIFICATION_BATCH_SIZE) {
            await flushPendingSends();
          }
        }
      }
      await flushPendingSends();
      if (sendFailures.length) {
        throw sendFailures[0];
      }
    } finally {
      ctx.timer?.stop(timerName);
      measurement.emit({
        drop_id: dropInfos.length === 1 ? firstDrop.drop_id : null,
        wave_id: firstDrop.wave_id
      });
    }
  }

  /**
   * The split of a delete push, or null when the request sends it whole.
   * One deleted drop is split like any drop frame. A batch (a chat history
   * purge) is always sent whole: its frames are the deleted drops times the
   * audience, and as queue jobs they would hold the worker's few slots, and
   * with them every wave's queued frames, for seconds.
   */
  private async splitDropDeletes(
    dropInfos: readonly DropDeleteMessageData[],
    recipients: readonly WaveRecipient[],
    ctx: RequestContext
  ): Promise<AsyncFanoutSplit | null> {
    if (!this.twoPhaseFanout || dropInfos.length !== 1) return null;
    return this.splitForAsyncFanout(recipients, dropInfos[0].wave_id, ctx);
  }

  /**
   * One drop's delete frame in two phases: the request sends to the sockets
   * that have the wave open and hands everyone else to the worker. Whatever
   * the queue does not take is sent here, never dropped. A failed send does
   * not stop the hand-off or the sends after it, and the first failure is
   * rethrown at the end, as when the request sends to everyone.
   */
  private async deliverDropDeleteWithAsyncFanout(
    drop: DropDeleteMessageData,
    message: string,
    split: AsyncFanoutSplit,
    serverReceivedAt: number | null,
    measurement: FanoutMeasurement
  ): Promise<void> {
    const fanoutId = randomUUID();
    const { jobs, unqueueable } = buildDropDeleteJobs(
      {
        fanout_id: fanoutId,
        server_received_at: serverReceivedAt,
        enqueued_at: Date.now(),
        drop
      },
      split.deferred.map(recipientToQueued),
      fanoutChunkSize()
    );
    const send = (recipients: readonly WaveRecipient[]) =>
      this.sendToAll(
        sendsOfOneFrame(message, recipients),
        serverReceivedAt,
        measurement
      );
    // The viewers' sends and the hand-off run together; both are awaited.
    const [[viewers], handOff] = await Promise.all([
      Promise.allSettled([send(split.inline)]),
      this.handOff(fanoutId, jobs)
    ]);
    const fallback = [...unqueueable, ...handOff.notTaken];
    if (jobs.length) {
      measurement.handedOff(
        split.deferred.length - fallback.length,
        handOff.milliseconds
      );
    }
    if (fallback.length) {
      measurement.fellBack(fallback.length);
      await send(fallback.map(queuedToRecipient));
    }
    if (viewers.status === 'rejected') throw viewers.reason;
  }

  async notifyAboutAttachmentStatusUpdate(
    {
      attachment,
      ownerProfileId,
      waveIds
    }: {
      attachment: ApiAttachment;
      ownerProfileId: string;
      waveIds: string[];
    },
    ctx: RequestContext
  ): Promise<void> {
    if (this.usesOutbox) await this.wakeOutbox!();

    ctx.timer?.start(
      `${this.constructor.name}->notifyAboutAttachmentStatusUpdate`
    );
    const message = JSON.stringify(attachmentStatusUpdateMessage(attachment));
    try {
      const ownerConnectionIds =
        await this.wsConnectionRepository.findConnectionIdsByIdentityId(
          ownerProfileId
        );
      const waveConnectionIdLists = await Promise.all(
        Array.from(new Set(waveIds.filter((it) => !!it))).map(
          async (waveId) => {
            const groupId =
              await this.wsConnectionRepository.findWaveVisibilityGroupId(
                waveId
              );
            if (groupId === undefined) {
              return [];
            }
            return await this.wsConnectionRepository
              .getCurrentlyOnlineCommunityMemberConnectionIdsForSystemBroadcast(
                {
                  groupId,
                  waveId
                },
                ctx
              )
              .then((rows) => rows.map((it) => it.connectionId));
          }
        )
      );
      const uniqueConnectionIds = await this.legacyConnectionIds(
        Array.from(
          new Set([...ownerConnectionIds, ...waveConnectionIdLists.flat()])
        ),
        ctx
      );
      if (!uniqueConnectionIds.length) {
        return;
      }
      await forEachWebSocketRecipient(
        uniqueConnectionIds,
        (connectionId: string) =>
          this.sendLegacyNotification({
            connectionId,
            message
          })
      );
    } catch (e) {
      this.logger.error(
        `Sending attachment status update to websockets failed. Params: ${message}`,
        e
      );
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->notifyAboutAttachmentStatusUpdate`
      );
    }
  }

  async notifyAboutNftLinkUpdate(
    nftLinkData: ApiNftLinkData,
    ctx: RequestContext,
    { legacyBroadcast = true }: { legacyBroadcast?: boolean } = {}
  ) {
    if (this.usesOutbox) await this.wakeOutbox!();
    // An unchanged refresh (#2336) only wakes the outbox for capable clients.
    if (!legacyBroadcast) return;

    ctx.timer?.start(`${this.constructor.name}->notifyAboutNftLinkUpdate`);
    const message = JSON.stringify(nftLinkUpdatedMessage(nftLinkData));
    try {
      const connections = await this.legacyConnectionIds(
        await this.wsConnectionRepository.findAllConnectionIds(),
        ctx
      );
      if (connections.length) {
        await forEachWebSocketRecipient(connections, (connectionId: string) =>
          this.sendLegacyNotification({
            connectionId,
            message
          })
        );
      }
    } catch (e) {
      this.logger.error(
        `Sending data to websockets failed. Params: ${message}`,
        e
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->notifyAboutNftLinkUpdate`);
    }
  }
}

export const wsListenersNotifier = new WsListenersNotifier(
  appWebSockets,
  wsConnectionRepository,
  contentModerationDb,
  wakeWebSocketOutbox
);
