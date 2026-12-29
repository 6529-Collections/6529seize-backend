import * as Joi from 'joi';
import { AuthenticationContext } from '@/auth-context';
import { dropsDb } from '@/drops/drops.db';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { Timer } from '@/time';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { curationsApiService } from '@/api/curations/curations.api.service';
import { withStoredAuthorSignature } from '@/api/device-signing/author-signed-drop-response';
import {
  DeviceEventKind,
  dropIdOfEvent
} from '@/api/device-signing/device-event';
import {
  deviceSignedWritesService,
  stripDeviceSignature
} from '@/api/device-signing/device-signed-writes.service';
import { dropBookmarksApiService } from '@/api/drops/drop-bookmarks.api.service';
import { dropCheeringService } from '@/api/drops/drop-cheering.service';
import { dropCreationService } from '@/api/drops/drop-creation.api.service';
import { assertProxyMayEditDrops } from '@/api/drops/drop-proxy-rights';
import { dropSignatureVerifier } from '@/api/drops/drop-signature-verifier';
import {
  ApiAddReactionToDropRequestSchema,
  ApiDropRatingRequestSchema,
  NewDropSchema,
  UpdateDropSchema
} from '@/api/drops/drop.validator';
import { dropsService } from '@/api/drops/drops.api.service';
import { reactionsService } from '@/api/drops/reactions.service';
import { ApiCreateDropRequest } from '@/api/generated/models/ApiCreateDropRequest';
import { ApiDrop } from '@/api/generated/models/ApiDrop';
import { ApiDropCurationRequest } from '@/api/generated/models/ApiDropCurationRequest';
import { ApiDropSubscriptionActions } from '@/api/generated/models/ApiDropSubscriptionActions';
import { ApiDropSubscriptionTargetAction } from '@/api/generated/models/ApiDropSubscriptionTargetAction';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { ApiMarkDropUnreadResponse } from '@/api/generated/models/ApiMarkDropUnreadResponse';
import { ApiToggleHideLinkPreviewRequest } from '@/api/generated/models/ApiToggleHideLinkPreviewRequest';
import { ApiUpdateDropRequest } from '@/api/generated/models/ApiUpdateDropRequest';
import {
  AddDropCurationRequest,
  AddDropCurationResponse,
  BookmarkDropRequest,
  BoostDropRequest,
  BoostDropResponse,
  CreateDropRequest,
  DeleteDropBoostRequest,
  DeleteDropBoostResponse,
  DeleteDropByIdRequest,
  DeleteDropByIdResponse,
  MarkDropUnreadRequest,
  RateDropRequest,
  ReactToDropRequest,
  RemoveDropCurationRequest,
  RemoveDropCurationResponse,
  RemoveReactionFromDropRequest,
  SubscribeToDropActionsRequest,
  ToggleHideLinkPreviewRequest,
  UnbookmarkDropRequest,
  UnsubscribeFromDropActionsRequest,
  UpdateDropByIdRequest
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import {
  isReadStateSyncEnabled,
  readStateNotifier
} from '@/api/notifications/read-state-sync';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { getStructuredWalletSignatureAudienceForHost } from '@/api/wallet-signatures/structured-wallet-signatures';
import { invalidateWaveUnreadCacheForReaderWave } from '@/api/waves/wave-unread-cache';
import { assertWaveAndParentVisibleToProfileOrThrow } from '@/api/waves/wave-access.helpers';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { wsListenersNotifier } from '@/api/ws/ws-listeners-notifier';
import { DbPoolName } from '@/db-query.options';
import { helpBotTriggerService } from '@/help-bot/help-bot-trigger.service';
import { Logger } from '@/logging';

// The drop writes that drops.routes.ts served (wave 3 batch 6). Each handler
// keeps that route's checks, messages and answers.
const logger = Logger.get('DropsRoutes');

const ToggleHideLinkPreviewSchema: Joi.ObjectSchema<ApiToggleHideLinkPreviewRequest> =
  Joi.object({
    hide_link_preview: Joi.boolean().optional()
    // Preserve legacy behavior for callers that previously sent ignored body fields.
  }).unknown(true);

const DropSubscriptionActionsSchema = Joi.object<ApiDropSubscriptionActions>({
  actions: Joi.array()
    .items(
      Joi.string().valid(...Object.values(ApiDropSubscriptionTargetAction))
    )
    .required()
});

const DropCurationRequestSchema = Joi.object<ApiDropCurationRequest>({
  curation_id: Joi.string().required(),
  priority_order: Joi.number().integer().min(1).optional()
});

export async function handleCreateDrop(
  req: CreateDropRequest
): Promise<ApiDrop> {
  const { body: apiRequest, envelope: deviceSignature } = stripDeviceSignature(
    req.body
  );
  req.body = apiRequest;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const authorProfileId = authenticationContext.getActingAsId();
  if (!authorProfileId) {
    throw new ForbiddenException(
      isIdentityOnChain()
        ? 'Open https://6529.io/network/identity to check your wallet. You can post without a custom handle. If you just created your identity, wait for your profile to appear and sign in again.'
        : 'You need to create a profile before you can create a drop'
    );
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[
      ProfileProxyActionType.CREATE_DROP_TO_WAVE
    ]
  ) {
    throw new ForbiddenException(
      `Proxy doesn't have permission to create drops`
    );
  }
  const newDrop: ApiCreateDropRequest = getValidatedByJoiOrThrow(
    apiRequest,
    NewDropSchema
  );
  const invalidPart = newDrop.parts.find(
    (part) =>
      (part.content?.trim()?.length ?? 0) === 0 &&
      part.media.length === 0 &&
      (part.attachments?.length ?? 0) === 0
  );
  if (invalidPart) {
    throw new BadRequestException(
      'Each drop part must have content, media, or attachments'
    );
  }
  const createDropRequest: ApiCreateDropRequest & {
    author: { external_id: string };
  } = {
    author: { external_id: authorProfileId },
    collaborator_ids: newDrop.collaborator_ids,
    title: newDrop.title,
    parts: newDrop.parts,
    referenced_nfts: newDrop.referenced_nfts,
    mentioned_users: newDrop.mentioned_users,
    mentioned_groups: newDrop.mentioned_groups,
    mentioned_waves: newDrop.mentioned_waves,
    metadata: newDrop.metadata,
    poll: newDrop.poll,
    wave_id: newDrop.wave_id,
    reply_to: newDrop.reply_to,
    drop_type: newDrop.drop_type,
    signature: newDrop.signature,
    hide_link_preview: newDrop.hide_link_preview,
    is_additional_action_promised: newDrop.is_additional_action_promised,
    client_drop_id: newDrop.client_drop_id
  };
  // Idempotent retry (waves R11-5). This runs after validation, so the id
  // is Joi's normalized output, and before any signature check: a retry
  // resends the same body, and its wallet nonce or device envelope was
  // already used by the first attempt, so a signature check would refuse
  // a retry that changes nothing. The answer only returns the author's own
  // existing drop when wave and content match; nothing is written.
  if (createDropRequest.client_drop_id) {
    const replayedDrop = await dropCreationService.findClientDropReplay(
      { createDropRequest, authorId: authorProfileId },
      { timer, authenticationContext }
    );
    if (replayedDrop) {
      return deviceSignature === undefined
        ? replayedDrop
        : await withStoredAuthorSignature(replayedDrop, { timer });
    }
  }
  // A body changed after signing, including one that adds client_drop_id,
  // no longer matches its signature and is refused here.
  await assertDropIsCorrectlySigned(
    apiRequest,
    authorProfileId,
    req.headers.host
  );
  const createdDrop = await deviceSignedWritesService.createDrop(
    {
      envelope: deviceSignature,
      waveId: newDrop.wave_id,
      replyToDropId: newDrop.reply_to?.drop_id,
      body: apiRequest,
      // The same signed post again (sent twice, or written first from the
      // 6529 relays): its drop, under its event's id, is the answer.
      alreadyWritten: (eventId) =>
        dropCreationService.findAuthorsDrop(
          { dropId: dropIdOfEvent(eventId), authorId: authorProfileId },
          { timer, authenticationContext }
        )
    },
    (eventId) =>
      dropCreationService.createDrop(
        {
          createDropRequest,
          authorId: authorProfileId,
          representativeId: authenticationContext.isAuthenticatedAsProxy()
            ? authenticationContext.roleProfileId!
            : authorProfileId,
          hideLinkPreview: newDrop.hide_link_preview,
          // A signed post's id is its event's, as a relay-only post's is,
          // so a rebuild from the relays gives it. Unsigned: random.
          newDropId: eventId ? dropIdOfEvent(eventId) : undefined
        },
        {
          timer,
          authenticationContext,
          moderationRequestId: req.get('Idempotency-Key')
        }
      ),
    { timer, authenticationContext }
  );
  try {
    await helpBotTriggerService.handleCreatedDrop(
      {
        createDropRequest,
        createdDrop,
        authorProfileId
      },
      { timer, authenticationContext }
    );
  } catch (error) {
    logger.error(
      `Failed to handle help bot trigger for drop ${createdDrop.id}`,
      error
    );
  }
  return deviceSignature === undefined
    ? createdDrop
    : await withStoredAuthorSignature(createdDrop, { timer });
}

export async function handleUpdateDropById(
  req: UpdateDropByIdRequest
): Promise<ApiDrop> {
  const { body: apiRequest, envelope: deviceSignature } = stripDeviceSignature(
    req.body
  );
  req.body = apiRequest;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  if (!authenticationContext.isUserFullyAuthenticated()) {
    throw new ForbiddenException(`Create a profile before updating a drop`);
  }
  assertProxyMayEditDrops(authenticationContext);
  const dropId = req.params.dropId;
  const updateRequest: ApiUpdateDropRequest = getValidatedByJoiOrThrow(
    apiRequest,
    UpdateDropSchema
  );
  // The typed submission authorization does not identify an existing drop.
  // Never reinterpret it as authorization to update one.
  if (updateRequest.signature_message?.trimStart().startsWith('{')) {
    throw new BadRequestException(
      'Meme Card submission signatures can only create new submissions'
    );
  }
  const authorId = authenticationContext.getActingAsId()!;
  const waveId = await dropsDb.findWaveIdByDropId(dropId, { timer });
  if (!waveId) {
    throw new NotFoundException(`Could not find drop ${dropId}'s wave`);
  }
  await assertDropIsCorrectlySigned(
    {
      ...apiRequest,
      wave_id: waveId
    },
    authorId,
    req.headers.host
  );
  const ctx = { timer, authenticationContext };
  const { drop, changed } = await deviceSignedWritesService.mutateDrop(
    {
      envelope: deviceSignature,
      kind: DeviceEventKind.EDIT,
      dropId,
      waveId,
      body: apiRequest
    },
    () =>
      dropCreationService.updateDrop(
        {
          dropId: dropId,
          request: updateRequest,
          authorId: authorId,
          representativeId: authenticationContext.getLoggedInUsersProfileId()!
        },
        {
          ...ctx,
          moderationRequestId: req.get('Idempotency-Key')
        }
      ),
    ctx
  );
  const updatedDrop =
    deviceSignature === undefined
      ? drop
      : await withStoredAuthorSignature(drop, ctx);
  if (changed) {
    await wsListenersNotifier.notifyAboutDropUpdate(updatedDrop, ctx);
  }
  return updatedDrop;
}

export async function handleDeleteDropById(
  req: DeleteDropByIdRequest
): Promise<DeleteDropByIdResponse> {
  const { body, envelope: deviceSignature } = stripDeviceSignature(req.body);
  req.body = body;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const dropId = req.params.dropId;
  await deviceSignedWritesService.mutateDrop(
    {
      envelope: deviceSignature,
      kind: DeviceEventKind.TOMBSTONE,
      dropId,
      body: null
    },
    () =>
      dropCreationService.deleteDropById(
        {
          id: dropId
        },
        {
          timer,
          authenticationContext
        }
      ),
    { timer, authenticationContext }
  );
  return {};
}

export async function handleAddDropCuration(
  req: AddDropCurationRequest
): Promise<AddDropCurationResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(req.body, DropCurationRequestSchema);
  await curationsApiService.addDropCuration(req.params.dropId, request, {
    authenticationContext,
    timer
  });
  await giveReadReplicaTimeToCatchUp();
  return {};
}

export async function handleRemoveDropCuration(
  req: RemoveDropCurationRequest
): Promise<RemoveDropCurationResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(req.body, DropCurationRequestSchema);
  await curationsApiService.removeDropCuration(req.params.dropId, request, {
    authenticationContext,
    timer
  });
  await giveReadReplicaTimeToCatchUp();
  return {};
}

export async function handleToggleHideLinkPreview(
  req: ToggleHideLinkPreviewRequest
): Promise<ApiDrop> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(
    req.body ?? {},
    ToggleHideLinkPreviewSchema
  );
  return dropCreationService.toggleHideLinkPreview(
    {
      dropId: req.params.dropId,
      hideLinkPreview: request.hide_link_preview
    },
    { timer, authenticationContext }
  );
}

export async function handleRateDrop(req: RateDropRequest): Promise<ApiDrop> {
  const { rating } = getValidatedByJoiOrThrow(
    req.body,
    ApiDropRatingRequestSchema
  );
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  if (!authenticationContext.getActingAsId()) {
    throw new ForbiddenException(
      `No profile found for authenticated user ${authenticationContext.authenticatedWallet}`
    );
  }
  const dropId = req.params.dropId;
  const raterProfileId = authenticationContext.getActingAsId()!;
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[
      ProfileProxyActionType.RATE_WAVE_DROP
    ]
  ) {
    throw new ForbiddenException(`Proxy doesn't have permission to rate drops`);
  }
  const ctx = { timer, authenticationContext };
  await deviceSignedWritesService.assertUnsignedChatRatingAllowed(dropId, ctx);
  const group_ids_user_is_eligible_for =
    await userGroupsService.getGroupsUserIsEligibleFor(raterProfileId, timer);
  await dropCheeringService.updateCheers(
    {
      rater_profile_id: raterProfileId,
      groupIdsUserIsEligibleFor: group_ids_user_is_eligible_for,
      drop_id: dropId,
      newCheers: rating
    },
    ctx
  );
  return dropsService.findDropByIdOrThrow(
    {
      dropId
    },
    { authenticationContext, timer }
  );
}

export async function handleSubscribeToDropActions(
  req: SubscribeToDropActionsRequest
): Promise<ApiDropSubscriptionActions> {
  const authenticationContext = await getAuthenticationContext(req);
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[ProfileProxyActionType.READ_WAVE]
  ) {
    throw new ForbiddenException(
      `Proxy is not allowed to read drops or subscribe to them`
    );
  }
  const request = getValidatedByJoiOrThrow(
    req.body,
    DropSubscriptionActionsSchema
  );
  const activeActions = await dropsService.addDropSubscriptionActions({
    dropId: req.params.dropId,
    subscriber: authenticatedProfileId,
    actions: request.actions.filter(
      (it) => it !== ApiDropSubscriptionTargetAction.Voted
    ),
    authenticationContext
  });
  return {
    actions: activeActions
  };
}

export async function handleUnsubscribeFromDropActions(
  req: UnsubscribeFromDropActionsRequest
): Promise<ApiDropSubscriptionActions> {
  const authenticationContext = await getAuthenticationContext(req);
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[ProfileProxyActionType.READ_WAVE]
  ) {
    throw new ForbiddenException(
      `Proxy is not allowed to read drops or unsubscribe for them`
    );
  }
  const request = getValidatedByJoiOrThrow(
    req.body,
    DropSubscriptionActionsSchema
  );
  const activeActions = await dropsService.removeDropSubscriptionActions({
    dropId: req.params.dropId,
    subscriber: authenticatedProfileId,
    actions: request.actions.filter(
      (it) => it !== ApiDropSubscriptionTargetAction.Voted
    ),
    authenticationContext
  });
  return {
    actions: activeActions
  };
}

/**
 * The profile a reaction is added or removed as. Both reaction routes refuse
 * a caller without a profile, and a proxy without the right to rate drops,
 * with these messages.
 */
function reactingProfileIdOrThrow(
  authenticationContext: AuthenticationContext
): string {
  const profileId = authenticationContext.getActingAsId();
  if (!profileId) {
    throw new ForbiddenException(
      `No profile found for authenticated user ${authenticationContext.authenticatedWallet}`
    );
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[
      ProfileProxyActionType.RATE_WAVE_DROP
    ]
  ) {
    throw new ForbiddenException(
      `Proxy doesn't have permission to add reactions`
    );
  }
  return profileId;
}

export async function handleReactToDrop(
  req: ReactToDropRequest
): Promise<ApiDrop> {
  const { body, envelope: deviceSignature } = stripDeviceSignature(req.body);
  req.body = body;
  const { reaction } = getValidatedByJoiOrThrow(
    body,
    ApiAddReactionToDropRequestSchema
  );
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const profileId = reactingProfileIdOrThrow(authenticationContext);
  const dropId = req.params.dropId;
  return deviceSignedWritesService.mutateDrop(
    {
      envelope: deviceSignature,
      kind: DeviceEventKind.REACT,
      dropId,
      body: { on: true, reaction }
    },
    () =>
      reactionsService.addReaction(dropId, profileId, reaction, {
        timer,
        authenticationContext
      }),
    { timer, authenticationContext }
  );
}

export async function handleRemoveReactionFromDrop(
  req: RemoveReactionFromDropRequest
): Promise<ApiDrop> {
  const { body, envelope: deviceSignature } = stripDeviceSignature(req.body);
  req.body = body;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const profileId = reactingProfileIdOrThrow(authenticationContext);
  const dropId = req.params.dropId;
  return deviceSignedWritesService.mutateDrop(
    {
      envelope: deviceSignature,
      kind: DeviceEventKind.REACT,
      dropId,
      body: { on: false }
    },
    () =>
      reactionsService.removeReaction(dropId, profileId, {
        timer,
        authenticationContext
      }),
    { timer, authenticationContext }
  );
}

export async function handleMarkDropUnread(
  req: MarkDropUnreadRequest
): Promise<ApiMarkDropUnreadResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const identityId = authenticationContext.getActingAsId();
  if (!identityId) {
    throw new ForbiddenException(
      `You need to create a profile before you can mark drops as unread`
    );
  }
  const dropId = req.params.dropId;
  const drops = await dropsDb.getDropsByIds([dropId]);
  if (!drops.length) {
    throw new NotFoundException(`Drop ${dropId} not found`);
  }
  const drop = drops[0];
  const waveId = drop.wave_id;
  const newTimestamp = drop.created_at - 1;
  const { wave } = await assertWaveAndParentVisibleToProfileOrThrow({
    wave: await wavesApiDb.findById(waveId, undefined, DbPoolName.WRITE),
    profileId: identityId,
    userGroupsService,
    message: `Wave ${waveId} not found.`,
    wavesApiDb,
    ctx: { timer, authenticationContext }
  });
  if (wave.is_direct_message) {
    await wavesApiDb.setDirectMessageUnreadFromSerial(
      {
        waveId,
        readerId: identityId,
        firstUnreadSerialNo: drop.serial_no,
        latestReadTimestamp: newTimestamp
      },
      { timer }
    );
  } else if (isReadStateSyncEnabled()) {
    // Keep the serial watermark in step so the next read moves it forward.
    await wavesApiDb.setWaveReadWatermarkBeforeDrop(
      {
        waveId,
        readerId: identityId,
        dropSerialNo: drop.serial_no,
        dropCreatedAt: drop.created_at
      },
      { timer }
    );
  } else {
    await wavesApiDb.setWaveReaderMetricLatestReadTimestamp(
      waveId,
      identityId,
      newTimestamp,
      { timer }
    );
  }
  await invalidateWaveUnreadCacheForReaderWave({
    identityId,
    waveId
  });
  const ctx = { timer };
  const syncReadState = isReadStateSyncEnabled();
  // Resolved once for both frames.
  const recipients =
    syncReadState || wave?.is_direct_message
      ? await wsListenersNotifier.findConnectedNotificationRecipients([
          identityId
        ])
      : [];
  // Mark-unread moves the watermark back; other devices follow it. DM
  // state goes first, as in the read path, then READ_STATE.
  const sendReadState = async () => {
    if (!syncReadState || !recipients.length) return;
    const watermark = await wavesApiDb.findWaveReadWatermark(
      { waveId, readerId: identityId },
      ctx
    );
    if (watermark) {
      await readStateNotifier.notify(
        {
          profile_id: identityId,
          wave_id: waveId,
          latest_read_serial_no: watermark.latest_read_serial_no ?? 0,
          latest_read_timestamp: watermark.latest_read_timestamp,
          version: watermark.version
        },
        recipients
      );
    }
  };
  if (wave?.is_direct_message) {
    const dmRecipients = recipients;
    const dmUnreadState = (
      await wavesApiDb.findDmUnreadConversationStates(
        { identityId, waveIds: [waveId] },
        ctx,
        DbPoolName.WRITE
      )
    )[0];
    if (dmUnreadState && dmRecipients.length) {
      await wsListenersNotifier.notifyAboutDmUnreadStateChanged(
        [dmUnreadState],
        dmRecipients
      );
    }
    await sendReadState();
    return {
      your_unread_drops_count: dmUnreadState?.unread_count ?? 0,
      first_unread_drop_serial_no:
        dmUnreadState?.first_unread_drop_serial_no ?? null,
      dm_unread_state: dmUnreadState ?? null
    };
  }
  await sendReadState();
  const unreadSummaries =
    await wavesApiDb.findIdentityUnreadDropsSummaryByWaveId(
      { identityId, waveIds: [waveId] },
      ctx
    );
  const unreadSummary = unreadSummaries[waveId];
  return {
    your_unread_drops_count: unreadSummary?.unread_drops_count ?? 0,
    first_unread_drop_serial_no:
      unreadSummary?.first_unread_drop_serial_no ?? null,
    dm_unread_state: null
  };
}

export async function handleBoostDrop(
  req: BoostDropRequest
): Promise<BoostDropResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = { timer, authenticationContext };
  await dropsService.boostDrop(req.params.dropId, ctx);
  return {};
}

export async function handleDeleteDropBoost(
  req: DeleteDropBoostRequest
): Promise<DeleteDropBoostResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = { timer, authenticationContext };
  await dropsService.deleteDropBoost(req.params.dropId, ctx);
  return {};
}

export async function handleBookmarkDrop(
  req: BookmarkDropRequest
): Promise<ApiDrop> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = { timer, authenticationContext };
  return dropBookmarksApiService.bookmarkDrop(req.params.dropId, ctx);
}

export async function handleUnbookmarkDrop(
  req: UnbookmarkDropRequest
): Promise<ApiDrop> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const ctx = { timer, authenticationContext };
  return dropBookmarksApiService.unbookmarkDrop(req.params.dropId, ctx);
}

async function assertDropIsCorrectlySigned(
  drop: ApiCreateDropRequest,
  authorProfileId: string,
  apiHostHeader: unknown
) {
  const hasTypedSignature =
    drop.signature_message?.trimStart().startsWith('{') ?? false;
  if (hasTypedSignature && drop.drop_type !== ApiDropType.Participatory) {
    throw new BadRequestException('Invalid drop signature');
  }
  if (drop.drop_type === ApiDropType.Participatory) {
    const waveEntity = await wavesApiDb.findWaveById(drop.wave_id);
    if (!waveEntity) {
      throw new NotFoundException(`Wave ${drop.wave_id} does not exist`);
    }
    const isSignatureRequired =
      waveEntity.participation_signature_required || hasTypedSignature;
    if (isSignatureRequired) {
      const signature = drop.signature;
      if (!signature) {
        throw new BadRequestException(`Drop is missing a signature`);
      }
      const wallets = await identityFetcher
        .getIdentityAndConsolidationsByIdentityKey(
          {
            identityKey: authorProfileId
          },
          {}
        )
        .then((it) => it?.wallets?.map((w) => w.wallet) ?? []);
      const isDropCorrectlySigned =
        await dropSignatureVerifier.isDropSignedByAnyOfGivenWallets({
          wallets,
          drop: drop,
          termsOfService: waveEntity.participation_terms,
          waveName: waveEntity.name,
          audience: getStructuredWalletSignatureAudienceForHost(apiHostHeader),
          recordAs: 'drop'
        });
      if (!isDropCorrectlySigned) {
        throw new BadRequestException(`Invalid drop signature`);
      }
    }
  }
}
