import { Request, Response } from 'express';
import * as Joi from 'joi';
import { dropsDb } from '../../../drops/drops.db';
import { ProfileProxyActionType } from '../../../entities/IProfileProxyAction';
import { enums } from '../../../enums';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '../../../exceptions';
import { numbers } from '../../../numbers';
import { Timer } from '../../../time';
import { ApiResponse } from '../api-response';
import { asyncRouter } from '../async.router';
import {
  getAuthenticationContext,
  maybeAuthenticatedUser,
  needsAuthenticatedUser
} from '../auth/auth';
import { userGroupsService } from '../community-members/user-groups.service';
import { ApiAddReactionToDropRequest } from '../generated/models/ApiAddReactionToDropRequest';
import { ApiCreateDropRequest } from '../generated/models/ApiCreateDropRequest';
import { ApiDrop } from '../generated/models/ApiDrop';
import { ApiDropRatingRequest } from '../generated/models/ApiDropRatingRequest';
import { ApiDropSubscriptionActions } from '../generated/models/ApiDropSubscriptionActions';
import { ApiDropSubscriptionTargetAction } from '../generated/models/ApiDropSubscriptionTargetAction';
import { ApiDropType } from '../generated/models/ApiDropType';
import { ApiMarkDropUnreadResponse } from '../generated/models/ApiMarkDropUnreadResponse';
import { ApiToggleHideLinkPreviewRequest } from '../generated/models/ApiToggleHideLinkPreviewRequest';
import { ApiUpdateDropRequest } from '../generated/models/ApiUpdateDropRequest';
import { identityFetcher } from '../identities/identity.fetcher';
import { getValidatedByJoiOrThrow } from '../validation';
import { wavesApiDb } from '../waves/waves.api.db';
import { invalidateWaveUnreadCacheForReaderWave } from '../waves/wave-unread-cache';
import { dropCheeringService } from './drop-cheering.service';
import { dropCreationService } from './drop-creation.api.service';
import { assertProxyMayEditDrops } from '@/api/drops/drop-proxy-rights';
import { dropSignatureVerifier } from './drop-signature-verifier';
import {
  ApiAddReactionToDropRequestSchema,
  ApiDropRatingRequestSchema,
  NewDropSchema,
  SerialNosQueryParamSchema,
  UpdateDropSchema
} from './drop.validator';
import { dropsService, GetDropsBoostsRequest } from './drops.api.service';
import { reactionsService } from './reactions.service';
import { dropBookmarksApiService } from './drop-bookmarks.api.service';
import { ApiPageSortDirection } from '../generated/models/ApiPageSortDirection';
import { DEFAULT_MAX_SIZE, DEFAULT_PAGE_SIZE } from '../page-request';
import { ApiDropBoostsPage } from '../generated/models/ApiDropBoostsPage';
import { curationsApiService } from '@/api/curations/curations.api.service';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { ApiDropCuration } from '@/api/generated/models/ApiDropCuration';
import { ApiDropCurationRequest } from '@/api/generated/models/ApiDropCurationRequest';
import { helpBotTriggerService } from '@/help-bot/help-bot-trigger.service';
import { Logger } from '@/logging';
import { wsListenersNotifier } from '@/api/ws/ws-listeners-notifier';
import { DbPoolName } from '@/db-query.options';
import { optionalQueryString } from '@/api/query-values';
import { assertWaveAndParentVisibleToProfileOrThrow } from '@/api/waves/wave-access.helpers';
import { getStructuredWalletSignatureAudienceForHost } from '@/api/wallet-signatures/structured-wallet-signatures';
import {
  deviceSignedWritesService,
  stripDeviceSignature
} from '@/api/device-signing/device-signed-writes.service';
import { withStoredAuthorSignature } from '@/api/device-signing/author-signed-drop-response';
import {
  DeviceEventKind,
  dropIdOfEvent
} from '@/api/device-signing/device-event';
import {
  isReadStateSyncEnabled,
  readStateNotifier
} from '@/api/notifications/read-state-sync';

const router = asyncRouter();
const logger = Logger.get('DropsRoutes');

const LatestDropsSearchQuerySchema: Joi.ObjectSchema<{
  serial_nos: number[] | null;
  public_only: boolean;
}> = Joi.object({
  serial_nos: SerialNosQueryParamSchema,
  public_only: Joi.boolean().default(false)
});

const ToggleHideLinkPreviewSchema: Joi.ObjectSchema<ApiToggleHideLinkPreviewRequest> =
  Joi.object({
    hide_link_preview: Joi.boolean().optional()
    // Preserve legacy behavior for callers that previously sent ignored body fields.
  }).unknown(true);

router.get(
  '/',
  maybeAuthenticatedUser(),
  async (
    req: Request<
      any,
      any,
      any,
      {
        limit: number;
        group_id?: string;
        serial_no_less_than?: number;
        author?: string;
        wave_id?: string;
        curation_id?: string;
        curation_name?: string;
        include_replies?: string;
        drop_type?: ApiDropType;
        ids?: string;
        serial_nos?: string;
        contains_media?: string;
        public_only?: string;
      },
      any
    >,
    res: Response<ApiResponse<ApiDrop[]>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const {
      limit,
      wave_id,
      group_id,
      curation_id,
      curation_name,
      author_id,
      include_replies,
      drop_type,
      ids,
      serial_nos,
      contains_media,
      public_only
    } = await prepLatestDropsSearchQuery(req);
    const latestDrops = await dropsService.findLatestDrops(
      {
        amount: limit < 0 || limit > 20 ? 10 : limit,
        group_id: group_id,
        serial_no_less_than: numbers.parseIntOrNull(
          req.query.serial_no_less_than
        ),
        wave_id,
        curation_id,
        curation_name,
        author_id,
        include_replies,
        drop_type,
        ids,
        serial_nos,
        contains_media,
        public_only
      },
      { timer, authenticationContext }
    );
    res.send(latestDrops);
  }
);

// GET /drops/signed-events is served by the generated OpenAPI routes, which
// are mounted after this router; without this, '/:drop_id' below would read
// "signed-events" as a drop id and answer 404.
router.get('/signed-events', (_req: Request, _res: Response, next) =>
  next('router')
);

router.get(
  '/:drop_id',
  maybeAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const dropId = req.params.drop_id;
    const drop = await dropsService.findDropByIdOrThrow(
      {
        dropId
      },
      { timer, authenticationContext }
    );
    res.send(drop);
  }
);

router.post(
  '/',
  needsAuthenticatedUser(),
  async (
    req: Request<any, any, ApiCreateDropRequest, any, any>,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const { body: apiRequest, envelope: deviceSignature } =
      stripDeviceSignature(req.body);
    req.body = apiRequest;
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const authorProfileId = authenticationContext.getActingAsId();
    if (!authorProfileId) {
      throw new ForbiddenException(
        'You need to create a profile before you can create a drop'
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
        return res.send(
          deviceSignature === undefined
            ? replayedDrop
            : await withStoredAuthorSignature(replayedDrop, { timer })
        );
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
    res.send(
      deviceSignature === undefined
        ? createdDrop
        : await withStoredAuthorSignature(createdDrop, { timer })
    );
  }
);

router.post(
  '/:drop_id',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, ApiUpdateDropRequest, any, any>,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const { body: apiRequest, envelope: deviceSignature } =
      stripDeviceSignature(req.body);
    req.body = apiRequest;
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    if (!authenticationContext.isUserFullyAuthenticated()) {
      throw new ForbiddenException(`Create a profile before updating a drop`);
    }
    assertProxyMayEditDrops(authenticationContext);
    const dropId = req.params.drop_id;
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
    res.send(updatedDrop);
  }
);

router.delete(
  '/:drop_id',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<any>>
  ) => {
    const { body, envelope: deviceSignature } = stripDeviceSignature(req.body);
    req.body = body;
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const dropId = req.params.drop_id;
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
    res.send({});
  }
);

router.post(
  '/:drop_id/curations',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, ApiDropCurationRequest, any, any>,
    res: Response<ApiResponse<any>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const request = getValidatedByJoiOrThrow(
      req.body,
      DropCurationRequestSchema
    );
    await curationsApiService.addDropCuration(req.params.drop_id, request, {
      authenticationContext,
      timer
    });
    await giveReadReplicaTimeToCatchUp();
    res.send({});
  }
);

router.get(
  '/:drop_id/curations',
  maybeAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiDropCuration[]>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const result = await curationsApiService.findDropCurations(
      req.params.drop_id,
      {
        timer,
        authenticationContext
      }
    );
    res.send(result);
  }
);

router.delete(
  '/:drop_id/curations',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, ApiDropCurationRequest, any, any>,
    res: Response<ApiResponse<any>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const request = getValidatedByJoiOrThrow(
      req.body,
      DropCurationRequestSchema
    );
    await curationsApiService.removeDropCuration(req.params.drop_id, request, {
      authenticationContext,
      timer
    });
    await giveReadReplicaTimeToCatchUp();
    res.send({});
  }
);

router.post(
  '/:drop_id/toggle-hide-link-preview',
  needsAuthenticatedUser(),
  async (
    req: Request<
      { drop_id: string },
      any,
      ApiToggleHideLinkPreviewRequest,
      any,
      any
    >,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const request = getValidatedByJoiOrThrow(
      req.body ?? {},
      ToggleHideLinkPreviewSchema
    );
    const drop = await dropCreationService.toggleHideLinkPreview(
      {
        dropId: req.params.drop_id,
        hideLinkPreview: request.hide_link_preview
      },
      { timer, authenticationContext }
    );
    res.send(drop);
  }
);

router.post(
  `/:drop_id/ratings`,
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, ApiDropRatingRequest, any, any>,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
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
    const dropId = req.params.drop_id;
    const raterProfileId = authenticationContext.getActingAsId()!;
    if (
      authenticationContext.isAuthenticatedAsProxy() &&
      !authenticationContext.activeProxyActions[
        ProfileProxyActionType.RATE_WAVE_DROP
      ]
    ) {
      throw new ForbiddenException(
        `Proxy doesn't have permission to rate drops`
      );
    }
    const ctx = { timer, authenticationContext };
    await deviceSignedWritesService.assertUnsignedChatRatingAllowed(
      dropId,
      ctx
    );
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
    const drop = await dropsService.findDropByIdOrThrow(
      {
        dropId
      },
      { authenticationContext, timer }
    );
    res.send(drop);
  }
);

router.post(
  '/:drop_id/subscriptions',
  needsAuthenticatedUser(),
  async (
    req: Request<
      { drop_id: string },
      any,
      ApiDropSubscriptionActions,
      any,
      any
    >,
    res: Response<ApiResponse<ApiDropSubscriptionActions>>
  ) => {
    const authenticationContext = await getAuthenticationContext(req);
    const authenticatedProfileId = authenticationContext.getActingAsId();
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    if (
      authenticationContext.isAuthenticatedAsProxy() &&
      !authenticationContext.activeProxyActions[
        ProfileProxyActionType.READ_WAVE
      ]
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
      dropId: req.params.drop_id,
      subscriber: authenticatedProfileId,
      actions: request.actions.filter(
        (it) => it !== ApiDropSubscriptionTargetAction.Voted
      ),
      authenticationContext
    });
    res.send({
      actions: activeActions
    });
  }
);

router.delete(
  '/:drop_id/subscriptions',
  needsAuthenticatedUser(),
  async (
    req: Request<
      { drop_id: string },
      any,
      ApiDropSubscriptionActions,
      any,
      any
    >,
    res: Response<ApiResponse<ApiDropSubscriptionActions>>
  ) => {
    const authenticationContext = await getAuthenticationContext(req);
    const authenticatedProfileId = authenticationContext.getActingAsId();
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    if (
      authenticationContext.isAuthenticatedAsProxy() &&
      !authenticationContext.activeProxyActions[
        ProfileProxyActionType.READ_WAVE
      ]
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
      dropId: req.params.drop_id,
      subscriber: authenticatedProfileId,
      actions: request.actions.filter(
        (it) => it !== ApiDropSubscriptionTargetAction.Voted
      ),
      authenticationContext
    });
    res.send({
      actions: activeActions
    });
  }
);

router.post(
  '/:drop_id/reaction',
  needsAuthenticatedUser(),
  async (
    req: Request<
      { drop_id: string },
      any,
      ApiAddReactionToDropRequest,
      any,
      any
    >,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const { body, envelope: deviceSignature } = stripDeviceSignature(req.body);
    req.body = body;
    const { reaction } = getValidatedByJoiOrThrow(
      body,
      ApiAddReactionToDropRequestSchema
    );

    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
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

    const dropId = req.params.drop_id;
    const drop = await deviceSignedWritesService.mutateDrop(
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

    return res.send(drop);
  }
);

router.delete(
  '/:drop_id/reaction',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const { body, envelope: deviceSignature } = stripDeviceSignature(req.body);
    req.body = body;
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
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

    const dropId = req.params.drop_id;
    const drop = await deviceSignedWritesService.mutateDrop(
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

    return res.send(drop);
  }
);

router.post(
  '/:drop_id/mark-unread',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiMarkDropUnreadResponse>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const identityId = authenticationContext.getActingAsId();
    if (!identityId) {
      throw new ForbiddenException(
        `You need to create a profile before you can mark drops as unread`
      );
    }
    const dropId = req.params.drop_id;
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
      return res.send({
        your_unread_drops_count: dmUnreadState?.unread_count ?? 0,
        first_unread_drop_serial_no:
          dmUnreadState?.first_unread_drop_serial_no ?? null,
        dm_unread_state: dmUnreadState ?? null
      });
    }
    await sendReadState();
    const unreadSummaries =
      await wavesApiDb.findIdentityUnreadDropsSummaryByWaveId(
        { identityId, waveIds: [waveId] },
        ctx
      );
    const unreadSummary = unreadSummaries[waveId];
    res.send({
      your_unread_drops_count: unreadSummary?.unread_drops_count ?? 0,
      first_unread_drop_serial_no:
        unreadSummary?.first_unread_drop_serial_no ?? null,
      dm_unread_state: null
    });
  }
);

router.get(
  '/:drop_id/boosts',
  maybeAuthenticatedUser(),
  async (
    req: Request<
      { drop_id: string },
      any,
      any,
      Omit<GetDropsBoostsRequest, 'drop_id'>,
      any
    >,
    res: Response<ApiResponse<ApiDropBoostsPage>>
  ) => {
    const timer = Timer.getFromRequest(req);

    const authenticationContext = await getAuthenticationContext(req, timer);
    const dropId = req.params.drop_id;
    const ctx = { timer, authenticationContext };
    const searchRequest: GetDropsBoostsRequest = getValidatedByJoiOrThrow(
      { drop_id: dropId, ...req.query },
      GetDropBoostsRequestSchema
    );
    const resultingPage = await dropsService.findPageOfDropBoosts(
      searchRequest,
      ctx
    );
    res.send(resultingPage);
  }
);

router.post(
  '/:drop_id/boosts',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<any>>
  ) => {
    const timer = Timer.getFromRequest(req);

    const authenticationContext = await getAuthenticationContext(req, timer);
    const dropId = req.params.drop_id;
    const ctx = { timer, authenticationContext };
    await dropsService.boostDrop(dropId, ctx);
    res.send({});
  }
);

router.delete(
  '/:drop_id/boosts',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<any>>
  ) => {
    const timer = Timer.getFromRequest(req);

    const authenticationContext = await getAuthenticationContext(req, timer);
    const dropId = req.params.drop_id;
    const ctx = { timer, authenticationContext };
    await dropsService.deleteDropBoost(dropId, ctx);
    res.send({});
  }
);

router.post(
  '/:drop_id/bookmark',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const dropId = req.params.drop_id;
    const ctx = { timer, authenticationContext };
    const drop = await dropBookmarksApiService.bookmarkDrop(dropId, ctx);
    res.send(drop);
  }
);

router.delete(
  '/:drop_id/bookmark',
  needsAuthenticatedUser(),
  async (
    req: Request<{ drop_id: string }, any, any, any, any>,
    res: Response<ApiResponse<ApiDrop>>
  ) => {
    const timer = Timer.getFromRequest(req);
    const authenticationContext = await getAuthenticationContext(req, timer);
    const dropId = req.params.drop_id;
    const ctx = { timer, authenticationContext };
    const drop = await dropBookmarksApiService.unbookmarkDrop(dropId, ctx);
    res.send(drop);
  }
);

export async function prepLatestDropsSearchQuery(
  req: Request<
    any,
    any,
    any,
    {
      limit: number;
      group_id?: string;
      serial_no_less_than?: number;
      author?: string;
      wave_id?: string;
      curation_id?: string;
      curation_name?: string;
      include_replies?: string;
      drop_type?: ApiDropType;
      ids?: string;
      serial_nos?: string;
      contains_media?: string;
      public_only?: string;
    },
    any
  >
) {
  const limit = numbers.parseIntOrNull(req.query.limit) ?? 10;
  const wave_id = optionalQueryString(req.query, 'wave_id') ?? null;
  const curation_id = optionalQueryString(req.query, 'curation_id') ?? null;
  const curation_name =
    optionalQueryString(req.query, 'curation_name')?.trim() || null;
  const group_id = optionalQueryString(req.query, 'group_id') ?? null;
  const include_replies = req.query.include_replies === 'true';
  const drop_type_str = optionalQueryString(req.query, 'drop_type');
  const drop_type_enum = enums.resolve(ApiDropType, drop_type_str) ?? null;
  const author = optionalQueryString(req.query, 'author');
  const author_id = author
    ? await identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey: author },
        { timer: Timer.getFromRequest(req) }
      )
    : null;
  const idsQuery = optionalQueryString(req.query, 'ids');
  const ids = idsQuery
    ? idsQuery
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    : null;
  const { serial_nos, public_only } = getValidatedByJoiOrThrow(
    { serial_nos: req.query.serial_nos, public_only: req.query.public_only },
    LatestDropsSearchQuerySchema
  );
  const contains_media = req.query.contains_media === 'true';
  return {
    limit,
    wave_id,
    curation_id,
    curation_name,
    group_id,
    author_id,
    include_replies,
    drop_type: drop_type_enum,
    ids,
    serial_nos,
    contains_media,
    public_only
  };
}

const DropSubscriptionActionsSchema = Joi.object<ApiDropSubscriptionActions>({
  actions: Joi.array()
    .items(
      Joi.string().valid(...Object.values(ApiDropSubscriptionTargetAction))
    )
    .required()
});

const GetDropBoostsRequestSchema = Joi.object<GetDropsBoostsRequest>({
  drop_id: Joi.string().required(),
  page_size: Joi.number()
    .integer()
    .default(DEFAULT_PAGE_SIZE)
    .max(DEFAULT_MAX_SIZE)
    .min(1),
  page: Joi.number().integer().default(1).min(1),
  sort_direction: Joi.string()
    .valid(...Object.values(ApiPageSortDirection))
    .default(ApiPageSortDirection.Desc),
  sort: Joi.string().valid('boosted_at').default('boosted_at')
});

const DropCurationRequestSchema = Joi.object<ApiDropCurationRequest>({
  curation_id: Joi.string().required(),
  priority_order: Joi.number().integer().min(1).optional()
});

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

export default router;
