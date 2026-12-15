import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { curationsApiService } from '@/api/curations/curations.api.service';
import { WaveCurationSchema } from '@/api/curations/wave-curation.schema';
import { ApiSetPinnedDropRequest } from '@/api/generated/models/ApiSetPinnedDropRequest';
import { ApiWaveSubscriptionActions } from '@/api/generated/models/ApiWaveSubscriptionActions';
import { ApiWaveSubscriptionTargetAction } from '@/api/generated/models/ApiWaveSubscriptionTargetAction';
import { ApiWaveType } from '@/api/generated/models/ApiWaveType';
import type {
  CreateDirectMessageWaveRequest,
  CreateDirectMessageWaveResponse,
  CreateWaveCurationRequest,
  CreateWaveCurationResponse,
  CreateWaveRequest,
  CreateWaveResponse,
  DeleteWaveByIdRequest,
  DeleteWaveByIdResponse,
  DeleteWaveCurationRequest,
  DeleteWaveCurationResponse,
  DeleteWaveDecisionPauseRequest,
  DeleteWaveDecisionPauseResponse,
  MuteWaveRequest,
  MuteWaveResponse,
  PinWaveRequest,
  PinWaveResponse,
  SetWavePinnedDropRequest,
  SetWavePinnedDropResponse,
  SubscribeToWaveActionsRequest,
  SubscribeToWaveActionsResponse,
  UnmuteWaveRequest,
  UnmuteWaveResponse,
  UnPinWaveRequest,
  UnPinWaveResponse,
  UnsubscribeFromWaveActionsRequest,
  UnsubscribeFromWaveActionsResponse,
  UpdateWaveByIdRequest,
  UpdateWaveByIdResponse,
  UpdateWaveCurationRequest,
  UpdateWaveCurationResponse,
  UpdateWaveDecisionPauseRequest,
  UpdateWaveDecisionPauseResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { getGroupsUserIsEligibleForReadContext } from '@/api/waves/wave-access.helpers';
import {
  legacyWaveCreation,
  legacyWaveHubPatch
} from '@/api/waves/wave-hub.schemas';
import { invalidateAnonymousWaveResponse } from '@/api/waves/wave-response-cache';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';
import { waveApiService } from '@/api/waves/wave.api.service';
import { getValidatedDirectMessageRecipientAddresses } from '@/api/waves/direct-message-wave-request';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import {
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import {
  isLegacyDmClosed,
  LEGACY_DM_CLOSED_CODE,
  legacyDmClosedMessage
} from '@/legacy-dm/legacy-dm-retention';
import { RequestContext } from '@/request.context';
import { Time, Timer } from '@/time';
import { assertNotMovedOnChain } from '@/waves-freeze/waves-freeze-scope';
import * as Joi from 'joi';

const SetPinnedDropSchema = Joi.object<ApiSetPinnedDropRequest>({
  drop_id: Joi.string().required()
});

const WaveSubscriptionActionsSchema = Joi.object<ApiWaveSubscriptionActions>({
  actions: Joi.array()
    .items(
      Joi.string().valid(...Object.values(ApiWaveSubscriptionTargetAction))
    )
    .required()
});

type WaveIdRequest =
  | PinWaveRequest
  | UnPinWaveRequest
  | MuteWaveRequest
  | UnmuteWaveRequest;

/** Pins, unpins, mutes and unmutes: the same checks, then `{}`. */
async function handleSimpleWaveAction(
  req: WaveIdRequest,
  action: (waveId: string, ctx: RequestContext) => Promise<void>,
  options: { proxyErrorMessage: string }
): Promise<Record<string, never>> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req);
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  rejectProxySession(authenticationContext, options.proxyErrorMessage);
  await action(req.params.id, { authenticationContext, timer });
  await giveReadReplicaTimeToCatchUp();
  return {};
}

export async function handleCreateWave(
  req: CreateWaveRequest
): Promise<CreateWaveResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const requestContext: RequestContext = { authenticationContext, timer };
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[
      ProfileProxyActionType.CREATE_WAVE
    ]
  ) {
    throw new ForbiddenException(`Proxy is not allowed to create waves`);
  }
  let request = legacyWaveCreation(req.body);
  // Temporary hack to make sure old FE's work with new API's
  if (
    request.chat.scope.group_id === null &&
    request.participation.scope.group_id !== null &&
    request.wave.type === ApiWaveType.Chat
  ) {
    request = {
      ...request,
      chat: {
        ...request.chat,
        scope: { group_id: request.participation.scope.group_id },
        enabled: request.chat.enabled
      }
    };
  }
  return waveApiService.createWave(request, false, requestContext);
}

export async function handleCreateDirectMessageWave(
  req: CreateDirectMessageWaveRequest
): Promise<CreateDirectMessageWaveResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const requestContext: RequestContext = { authenticationContext, timer };
  const authenticatedProfileId = authenticationContext.getActingAsId();

  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  const creatorProfile =
    await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
      {
        identityKey: authenticatedProfileId
      },
      { timer, authenticationContext }
    );
  if (!creatorProfile) {
    throw new NotFoundException(`Profile not found`);
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[
      ProfileProxyActionType.CREATE_WAVE
    ]
  ) {
    throw new ForbiddenException(`Proxy is not allowed to create waves`);
  }
  const recipientAddresses = getValidatedDirectMessageRecipientAddresses(
    req.body,
    [
      creatorProfile.primary_wallet,
      ...(creatorProfile.wallets ?? []).map((it) => it.wallet)
    ]
  );
  if (isLegacyDmClosed(Time.currentMillis())) {
    throw new CustomApiCompliantException(
      403,
      legacyDmClosedMessage(),
      LEGACY_DM_CLOSED_CODE
    );
  }

  const userGroup = await userGroupsService.findOrCreateDirectMessageGroup(
    creatorProfile,
    recipientAddresses,
    requestContext
  );

  return waveApiService.findOrCreateDirectMessageWave(
    userGroup,
    requestContext
  );
}

export async function handleUpdateWaveById(
  req: UpdateWaveByIdRequest
): Promise<UpdateWaveByIdResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const requestContext: RequestContext = { authenticationContext, timer };
  const request = legacyWaveHubPatch(req.body);
  const wave = await waveApiService.updateWaveHub(
    req.params.id,
    request,
    requestContext
  );
  await invalidateAnonymousWaveResponse(req.params.id);
  await giveReadReplicaTimeToCatchUp();
  return wave;
}

export async function handleDeleteWaveById(
  req: DeleteWaveByIdRequest
): Promise<DeleteWaveByIdResponse> {
  const { id } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  await waveApiService.deleteWave(id, { authenticationContext, timer });
  await invalidateAnonymousWaveResponse(id);
  return {};
}

export async function handleSubscribeToWaveActions(
  req: SubscribeToWaveActionsRequest
): Promise<SubscribeToWaveActionsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[ProfileProxyActionType.READ_WAVE]
  ) {
    throw new ForbiddenException(
      `Proxy is not allowed to read waves or subscribe to them`
    );
  }
  const request = getValidatedByJoiOrThrow(
    req.body,
    WaveSubscriptionActionsSchema
  );
  const activeActions = await waveApiService.addWaveSubscriptionActions({
    waveId: req.params.id,
    subscriber: authenticatedProfileId,
    actions: request.actions
  });
  await waveScoreService.requestWaveScoreRefreshBestEffort(
    [req.params.id],
    WaveScoreDirtyRefreshReason.WAVE_SUBSCRIPTION_CHANGED,
    { authenticationContext, timer }
  );
  return {
    actions: activeActions
  };
}

export async function handleUnsubscribeFromWaveActions(
  req: UnsubscribeFromWaveActionsRequest
): Promise<UnsubscribeFromWaveActionsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  if (
    authenticationContext.isAuthenticatedAsProxy() &&
    !authenticationContext.activeProxyActions[ProfileProxyActionType.READ_WAVE]
  ) {
    throw new ForbiddenException(
      `Proxy is not allowed to read waves or unsubscribe for them`
    );
  }
  const request = getValidatedByJoiOrThrow(
    req.body,
    WaveSubscriptionActionsSchema
  );
  const activeActions = await waveApiService.removeWaveSubscriptionActions({
    waveId: req.params.id,
    subscriber: authenticatedProfileId,
    actions: request.actions
  });
  await waveScoreService.requestWaveScoreRefreshBestEffort(
    [req.params.id],
    WaveScoreDirtyRefreshReason.WAVE_SUBSCRIPTION_CHANGED,
    { authenticationContext, timer }
  );
  return {
    actions: activeActions
  };
}

export async function handlePinWave(
  req: PinWaveRequest
): Promise<PinWaveResponse> {
  return handleSimpleWaveAction(
    req,
    (waveId, ctx) => waveApiService.pinWave({ waveId }, ctx),
    { proxyErrorMessage: `Proxy is not allowed to pin waves` }
  );
}

export async function handleUnPinWave(
  req: UnPinWaveRequest
): Promise<UnPinWaveResponse> {
  return handleSimpleWaveAction(
    req,
    (waveId, ctx) => waveApiService.unPinWave({ waveId }, ctx),
    { proxyErrorMessage: `Proxy is not allowed to unpin waves` }
  );
}

export async function handleMuteWave(
  req: MuteWaveRequest
): Promise<MuteWaveResponse> {
  return handleSimpleWaveAction(
    req,
    (waveId, ctx) => waveApiService.muteWave({ waveId }, ctx),
    { proxyErrorMessage: `Proxy is not allowed to mute waves` }
  );
}

export async function handleUnmuteWave(
  req: UnmuteWaveRequest
): Promise<UnmuteWaveResponse> {
  return handleSimpleWaveAction(
    req,
    (waveId, ctx) => waveApiService.unmuteWave({ waveId }, ctx),
    { proxyErrorMessage: `Proxy is not allowed to unmute waves` }
  );
}

export async function handleSetWavePinnedDrop(
  req: SetWavePinnedDropRequest
): Promise<SetWavePinnedDropResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(req.body, SetPinnedDropSchema);
  const wave = await waveApiService.setPinnedDrop(req.params.id, request, {
    authenticationContext,
    timer
  });
  await giveReadReplicaTimeToCatchUp();
  return wave;
}

export async function handleCreateWaveCuration(
  req: CreateWaveCurationRequest
): Promise<CreateWaveCurationResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(req.body, WaveCurationSchema);
  const created = await curationsApiService.createWaveCuration(
    req.params.id,
    request,
    { authenticationContext, timer }
  );
  await giveReadReplicaTimeToCatchUp();
  return created;
}

export async function handleUpdateWaveCuration(
  req: UpdateWaveCurationRequest
): Promise<UpdateWaveCurationResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const request = getValidatedByJoiOrThrow(req.body, WaveCurationSchema);
  const updated = await curationsApiService.updateWaveCuration(
    req.params.id,
    req.params.curationId,
    request,
    { authenticationContext, timer }
  );
  await giveReadReplicaTimeToCatchUp();
  return updated;
}

export async function handleDeleteWaveCuration(
  req: DeleteWaveCurationRequest
): Promise<DeleteWaveCurationResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  await curationsApiService.deleteWaveCuration(
    req.params.id,
    req.params.curationId,
    { authenticationContext, timer }
  );
  await giveReadReplicaTimeToCatchUp();
  return {};
}

/**
 * The legacy pause commands change nothing: they keep the administration
 * guard (an empty wave edit) and answer with the wave.
 */
async function answerLegacyPauseCommand(
  waveId: string,
  ctx: RequestContext
): Promise<UpdateWaveDecisionPauseResponse> {
  await waveApiService.updateWaveHub(waveId, {}, ctx);
  // A moved wave's decisions pause on the 6529 chain, not here.
  await assertNotMovedOnChain(waveId, ctx);
  const groups = await getGroupsUserIsEligibleForReadContext(
    userGroupsService,
    ctx
  );
  return waveApiService.findWaveByIdOrThrow(waveId, groups, ctx);
}

export async function handleUpdateWaveDecisionPause(
  req: UpdateWaveDecisionPauseRequest
): Promise<UpdateWaveDecisionPauseResponse> {
  const { id } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  // Keep the administration guard while ignoring the legacy pause command.
  return answerLegacyPauseCommand(id, { timer, authenticationContext });
}

export async function handleDeleteWaveDecisionPause(
  req: DeleteWaveDecisionPauseRequest
): Promise<DeleteWaveDecisionPauseResponse> {
  const { waveId } = req.params;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  return answerLegacyPauseCommand(waveId, { timer, authenticationContext });
}
