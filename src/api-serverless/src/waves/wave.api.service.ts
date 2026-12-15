import { inSequence } from '@/db/in-sequence';
import {
  applyWaveHubPatch,
  waveHubAccessChanged
} from '@/api/waves/wave-hub-update';
import {
  withLegacyPrimaryMutation,
  reconcileAcceptedLegacySettings
} from '@/competitions/legacy-competition-mutation';
import { competitionHistoryRepository } from '@/competitions/competition-history.repository';
import {
  assertWaveCreationOpen,
  assertWaveWritable
} from '@/waves-freeze/waves-freeze-scope';
import { wavesChangedNotifier } from '@/api/waves/waves-changed.notifier';
import { waveGroupIds } from '@/waves/wave-group-ids';
import { randomUUID } from 'crypto';
import { GRADIENT_CONTRACT, MEMES_CONTRACT } from '@/constants';
import { DbPoolName } from '@/db-query.options';
import { Logger } from '@/logging';
import {
  activityRecorder,
  ActivityRecorder
} from '../../../activity/activity.recorder';
import { assertUnreachable } from '../../../assertions';
import { AuthenticationContext } from '../../../auth-context';
import { collections } from '../../../collections';
import {
  createOrUpdateDrop,
  CreateOrUpdateDropUseCase
} from '../../../drops/create-or-update-drop.use-case';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '../../../entities/IActivityEvent';
import { IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH } from '../../../entities/IIdentitySubscription';
import { ProfileProxyActionType } from '../../../entities/IProfileProxyAction';
import { UserGroupEntity } from '../../../entities/IUserGroup';
import {
  WaveEntity,
  WaveOutcomeCredit,
  WaveOutcomeDistributionItemEntity,
  WaveOutcomeEntity,
  WaveOutcomeSubType,
  WaveOutcomeType
} from '../../../entities/IWave';
import { enums } from '../../../enums';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '../../../exceptions';
import {
  userNotifier,
  UserNotifier
} from '../../../notifications/user.notifier';
import { numbers } from '../../../numbers';
import { RequestContext } from '../../../request.context';
import { Time, Timer } from '../../../time';
import { giveReadReplicaTimeToCatchUp } from '../api-helpers';
import {
  userGroupsService,
  UserGroupsService
} from '../community-members/user-groups.service';
import {
  dropVotingService,
  DropVotingService
} from '../drops/drop-voting.service';
import { dropsMappers, DropsMappers } from '../drops/drops.mappers';
import { reactionsService, ReactionsService } from '../drops/reactions.service';
import { ApiCreateNewWave } from '../generated/models/ApiCreateNewWave';
import { ApiDropType } from '../generated/models/ApiDropType';
import { ApiGroupFull } from '../generated/models/ApiGroupFull';
import { ApiSetPinnedDropRequest } from '../generated/models/ApiSetPinnedDropRequest';
import { ApiUpdateWaveDecisionPause } from '../generated/models/ApiUpdateWaveDecisionPause';
import { ApiUpdateWaveRequest } from '../generated/models/ApiUpdateWaveRequest';
import { ApiUpdateWaveHubRequest } from '@/api/generated/models/ApiUpdateWaveHubRequest';
import { ApiWave } from '../generated/models/ApiWave';
import { ApiWaveCreditScope } from '../generated/models/ApiWaveCreditScope';
import { ApiWaveCreditType } from '../generated/models/ApiWaveCreditType';
import { ApiWaveDecisionsStrategy } from '../generated/models/ApiWaveDecisionsStrategy';
import { ApiWaveOutcomeSubType } from '../generated/models/ApiWaveOutcomeSubType';
import { ApiWaveOutcomeType } from '../generated/models/ApiWaveOutcomeType';
import { ApiWaveSubscriptionTargetAction } from '../generated/models/ApiWaveSubscriptionTargetAction';
import { ApiWaveType } from '../generated/models/ApiWaveType';
import { ApiWavesOverviewType } from '../generated/models/ApiWavesOverviewType';
import { ApiWaveScoreSort } from '../generated/models/ApiWaveScoreSort';
import { ApiWaveGroupRole } from '../generated/models/ApiWaveGroupRole';
import { ApiWaveGroupValidationRequest } from '../generated/models/ApiWaveGroupValidationRequest';
import { ApiWavesPinFilter } from '../generated/models/ApiWavesPinFilter';
import {
  IdentityFetcher,
  identityFetcher
} from '../identities/identity.fetcher';
import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '../identity-subscriptions/identity-subscriptions.db';
import { SearchWavesParams, wavesApiDb, WavesApiDb } from './waves.api.db';
import { wavesMappers, WavesMappers } from './waves.mappers';
import {
  metricsRecorder,
  MetricsRecorder
} from '../../../metrics/MetricsRecorder';
import { CurationsDb, curationsDb } from '@/api/curations/curations.db';
import { DropsDb, dropsDb } from '@/drops/drops.db';
import {
  resolveWaveSubmissionStrategyFieldsForWrite,
  validateWaveSubmissionStrategy
} from '@/api/waves/wave-submission-strategy';
import { WaveType } from '@/entities/IWave';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import {
  normalizeWaveVotingCreditNfts,
  waveVotingCreditNftKey
} from '@/waves/wave-voting-credit-nfts';
import {
  WaveGroupNotificationSubscriptionsDb,
  waveGroupNotificationSubscriptionsDb
} from '@/notifications/wave-group-notification-subscriptions.db';
import { sendIdentityPushNotifications } from '@/api/push-notifications/push-notifications.service';
import { isWaveCreatorOrAdmin } from '@/waves/wave-admin.helpers';
import {
  assertWaveAndParentVisibleOrThrow,
  getWaveReadContextProfileId
} from '@/api/waves/wave-access.helpers';

import { waveMetadataDb } from '@/api/waves/wave-metadata.db';
import { dropPollsDb } from '@/api/drops/drop-polls.db';
import { RateMatter } from '@/entities/IRating';
import { ratingsDb } from '@/rates/ratings.db';
import {
  invalidateWaveUnreadCacheForReaderWave,
  invalidateWaveUnreadCacheForWave
} from '@/api/waves/wave-unread-cache';
import {
  waveScoreService,
  WaveScoreDirtyRefreshReason
} from '@/api/waves/wave-score.service';
import {
  wsListenersNotifier as defaultWsListenersNotifier,
  WsListenersNotifier
} from '@/api/ws/ws-listeners-notifier';

const CARD_SET_TDH_SUPPORTED_CONTRACTS = new Set(
  [MEMES_CONTRACT, GRADIENT_CONTRACT].map((contract) => contract.toLowerCase())
);
const FIRST_DECISION_TIME_IN_FUTURE_ERROR =
  'first_decision_time must be in the future';

type ComparableDecisionStrategy = Pick<
  ApiWaveDecisionsStrategy,
  'first_decision_time' | 'subsequent_decisions' | 'is_rolling'
>;

type RequestContextWithConnection = RequestContext & {
  connection: NonNullable<RequestContext['connection']>;
};

type WavePrivilegeGroup = {
  readonly role: ApiWaveGroupRole;
  readonly groupId: string | null;
};

const WAVE_GROUP_ROLE_ORDER: readonly ApiWaveGroupRole[] = [
  ApiWaveGroupRole.Participation,
  ApiWaveGroupRole.Voting,
  ApiWaveGroupRole.Chat,
  ApiWaveGroupRole.Admin
];

export class WaveApiService {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly wavesApiDb: WavesApiDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly waveMappers: WavesMappers,
    private readonly activityRecorder: ActivityRecorder,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly createOrUpdateDrop: CreateOrUpdateDropUseCase,
    private readonly dropsMappers: DropsMappers,
    _dropVotingService: DropVotingService,
    private readonly reactionsService: ReactionsService,
    private readonly userNotifier: UserNotifier,
    private readonly identityFetcher: IdentityFetcher,
    private readonly metricsRecorder: MetricsRecorder,
    private readonly curationsDb: CurationsDb,
    private readonly dropsDb: DropsDb,
    private readonly waveGroupNotificationSubscriptionsDb: WaveGroupNotificationSubscriptionsDb,
    private readonly wsListenersNotifier: WsListenersNotifier = defaultWsListenersNotifier
  ) {}

  private getRequiredTimer(
    ctx: RequestContext
  ): NonNullable<RequestContext['timer']> {
    const timer = ctx.timer;
    if (!timer) {
      throw new Error('Timer is required');
    }
    return timer;
  }

  private getRequiredAuthenticationContext(
    ctx: RequestContext
  ): AuthenticationContext {
    const authenticationContext = ctx.authenticationContext;
    if (!authenticationContext) {
      throw new ForbiddenException(`User must be authenticated`);
    }
    return authenticationContext;
  }

  private getRequiredActingAsId(
    authenticationContext: AuthenticationContext
  ): string {
    const actingAsId = authenticationContext.getActingAsId();
    if (!actingAsId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    return actingAsId;
  }

  private isSupportedCardSetTdhContract(contract: string): boolean {
    return CARD_SET_TDH_SUPPORTED_CONTRACTS.has(contract.toLowerCase());
  }

  private getActivePrivilegeGroups(
    request: ApiCreateNewWave | ApiUpdateWaveRequest
  ): WavePrivilegeGroup[] {
    const groups: WavePrivilegeGroup[] = [];
    const adminGroupId = request.wave.admin_group?.group_id ?? null;
    if (adminGroupId !== null) {
      groups.push({
        role: ApiWaveGroupRole.Admin,
        groupId: adminGroupId
      });
    }
    if (request.chat.enabled) {
      groups.push({
        role: ApiWaveGroupRole.Chat,
        groupId: request.chat.scope.group_id
      });
    }
    if (request.wave.type !== ApiWaveType.Chat) {
      groups.push(
        {
          role: ApiWaveGroupRole.Participation,
          groupId: request.participation.scope.group_id
        },
        {
          role: ApiWaveGroupRole.Voting,
          groupId: request.voting.scope.group_id
        }
      );
    }
    return groups;
  }

  private getReferencedGroupIds(
    request: ApiCreateNewWave | ApiUpdateWaveRequest
  ): string[] {
    return collections.distinct(
      [
        request.visibility.scope.group_id,
        ...this.getActivePrivilegeGroups(request).map((group) => group.groupId)
      ].filter((id): id is string => id !== null)
    );
  }

  private getPreviousGroupId(
    role: ApiWaveGroupRole,
    wave: WaveEntity
  ): string | null {
    switch (role) {
      case ApiWaveGroupRole.Participation:
        return wave.participation_group_id;
      case ApiWaveGroupRole.Voting:
        return wave.voting_group_id;
      case ApiWaveGroupRole.Chat:
        return wave.chat_group_id;
      case ApiWaveGroupRole.Admin:
        return wave.admin_group_id;
    }
  }

  private async findInvalidWaveGroupRoles(
    {
      visibilityGroupId,
      privilegeGroups,
      referencedGroupIds,
      authenticatedAdminProfileId,
      enforceRequesterVisibility = false,
      preloadedGroups = []
    }: {
      readonly visibilityGroupId: string | null;
      readonly privilegeGroups: readonly WavePrivilegeGroup[];
      readonly referencedGroupIds: readonly string[];
      readonly authenticatedAdminProfileId?: string | null;
      readonly enforceRequesterVisibility?: boolean;
      readonly preloadedGroups?: readonly ApiGroupFull[];
    },
    ctx: RequestContext
  ): Promise<ApiWaveGroupRole[]> {
    const preloadedGroupsById = new Map(
      preloadedGroups.map((group) => [group.id, group])
    );
    const groupIdsToLoad = Array.from(referencedGroupIds).filter(
      (groupId) => !preloadedGroupsById.has(groupId)
    );
    const groupEntities = enforceRequesterVisibility
      ? await this.userGroupsService.getApiGroupsVisibleToRequesterByIds(
          groupIdsToLoad,
          ctx
        )
      : await this.userGroupsService.getApiGroupsByIds(groupIdsToLoad, ctx);
    const groupsById = new Map<string, ApiGroupFull>(
      preloadedGroups.map((group) => [group.id, group])
    );
    groupEntities.forEach((group) => groupsById.set(group.id, group));
    const missingGroupIds = referencedGroupIds.filter(
      (groupId) => !groupsById.has(groupId)
    );
    if (missingGroupIds.length) {
      throw new BadRequestException(
        enforceRequesterVisibility
          ? `One or more Wave groups were not found or aren't available`
          : `Group(s) not found: ${missingGroupIds.join(', ')}`
      );
    }
    if (visibilityGroupId === null) {
      return [];
    }

    const invalidRoles = new Set<ApiWaveGroupRole>();
    const explicitPrivilegeGroups = new Map<string, ApiGroupFull>();
    for (const privilegeGroup of privilegeGroups) {
      if (privilegeGroup.groupId === null) {
        invalidRoles.add(privilegeGroup.role);
      } else if (privilegeGroup.groupId !== visibilityGroupId) {
        explicitPrivilegeGroups.set(
          privilegeGroup.groupId,
          groupsById.get(privilegeGroup.groupId)!
        );
      }
    }

    if (explicitPrivilegeGroups.size) {
      const outsideGroupIds = new Set(
        await this.userGroupsService.findGroupIdsWithMembersOutsideContainingGroup(
          groupsById.get(visibilityGroupId)!,
          Array.from(explicitPrivilegeGroups.values()),
          ctx
        )
      );
      privilegeGroups.forEach((privilegeGroup) => {
        if (
          privilegeGroup.groupId !== null &&
          outsideGroupIds.has(privilegeGroup.groupId)
        ) {
          invalidRoles.add(privilegeGroup.role);
        }
      });
    }

    if (authenticatedAdminProfileId) {
      const eligibleGroupIds =
        await this.userGroupsService.getGroupsUserIsEligibleForByIds(
          authenticatedAdminProfileId,
          [visibilityGroupId],
          ctx.timer
        );
      if (!eligibleGroupIds.includes(visibilityGroupId)) {
        invalidRoles.add(ApiWaveGroupRole.Admin);
      }
    }
    return WAVE_GROUP_ROLE_ORDER.filter((role) => invalidRoles.has(role));
  }

  private assertNoInvalidWaveGroupRoles(
    invalidRoles: readonly ApiWaveGroupRole[]
  ): void {
    if (!invalidRoles.length) {
      return;
    }
    throw new BadRequestException(
      `Wave ${invalidRoles.join(', ')} group members must also belong to the View group`
    );
  }

  private assertImmutableWaveUpdateFieldsUnchanged({
    request,
    waveBeforeUpdate
  }: {
    request: ApiUpdateWaveRequest;
    waveBeforeUpdate: Pick<
      WaveEntity,
      | 'type'
      | 'submission_type'
      | 'identity_submission_strategy'
      | 'identity_submission_duplicates'
    >;
  }) {
    const requestedWaveType = enums.resolveOrThrow(WaveType, request.wave.type);
    if (waveBeforeUpdate.type !== requestedWaveType) {
      throw new BadRequestException(
        `Wave type cannot be changed after creation`
      );
    }

    const resolvedSubmissionStrategy =
      resolveWaveSubmissionStrategyFieldsForWrite({
        strategy: request.participation.submission_strategy,
        existingStrategy: waveBeforeUpdate
      });
    if (
      resolvedSubmissionStrategy.submission_type !==
        waveBeforeUpdate.submission_type ||
      resolvedSubmissionStrategy.identity_submission_strategy !==
        waveBeforeUpdate.identity_submission_strategy ||
      resolvedSubmissionStrategy.identity_submission_duplicates !==
        waveBeforeUpdate.identity_submission_duplicates
    ) {
      throw new BadRequestException(
        `Wave identity submission strategy cannot be changed after creation`
      );
    }
  }

  private assertMaxVotesPerIdentityToDropCanBeUpdated({
    request,
    waveBeforeUpdate
  }: {
    request: ApiUpdateWaveRequest;
    waveBeforeUpdate: Pick<WaveEntity, 'max_votes_per_identity_to_drop'>;
  }) {
    const currentLimit = waveBeforeUpdate.max_votes_per_identity_to_drop;
    const requestedLimit = request.wave.max_votes_per_identity_to_drop;
    if (requestedLimit === undefined || currentLimit === requestedLimit) {
      return;
    }
    if (currentLimit === null && requestedLimit !== null) {
      throw new BadRequestException(
        `max_votes_per_identity_to_drop can only be increased after creation`
      );
    }
    if (
      currentLimit !== null &&
      requestedLimit !== null &&
      requestedLimit < currentLimit
    ) {
      throw new BadRequestException(
        `max_votes_per_identity_to_drop can only be increased after creation`
      );
    }
  }

  private assertChangedDecisionStrategyStartsInFuture({
    request,
    waveBeforeUpdate,
    currentMillis
  }: {
    request: ApiUpdateWaveRequest;
    waveBeforeUpdate: Pick<WaveEntity, 'decisions_strategy'>;
    currentMillis: number;
  }) {
    const requestedDecisionStrategy = request.wave.decisions_strategy ?? null;
    if (
      this.areDecisionStrategiesEqual(
        requestedDecisionStrategy,
        waveBeforeUpdate.decisions_strategy
      )
    ) {
      return;
    }
    if (
      requestedDecisionStrategy !== null &&
      requestedDecisionStrategy.first_decision_time < currentMillis
    ) {
      throw new BadRequestException(FIRST_DECISION_TIME_IN_FUTURE_ERROR);
    }
  }

  private areDecisionStrategiesEqual(
    left: ComparableDecisionStrategy | null,
    right: ComparableDecisionStrategy | null
  ): boolean {
    if (left === null || right === null) {
      return left === right;
    }
    if (
      left.first_decision_time !== right.first_decision_time ||
      left.is_rolling !== right.is_rolling ||
      left.subsequent_decisions.length !== right.subsequent_decisions.length
    ) {
      return false;
    }
    return left.subsequent_decisions.every(
      (decisionGap, index) => decisionGap === right.subsequent_decisions[index]
    );
  }

  private getNextDecisionTimeForWaveUpdate({
    request,
    waveBeforeUpdate,
    waveUpdateTime
  }: {
    request: ApiUpdateWaveRequest;
    waveBeforeUpdate: Pick<
      WaveEntity,
      'decisions_strategy' | 'next_decision_time'
    >;
    waveUpdateTime: number;
  }): number | null {
    const requestedDecisionStrategy = request.wave.decisions_strategy ?? null;
    if (
      this.areDecisionStrategiesEqual(
        requestedDecisionStrategy,
        waveBeforeUpdate.decisions_strategy
      )
    ) {
      return waveBeforeUpdate.next_decision_time;
    }
    return this.calculateNextDecisionTimeRelativeToNow(
      waveUpdateTime,
      requestedDecisionStrategy
    );
  }

  public async prepareWaveCreation(
    createWaveRequest: ApiCreateNewWave,
    ctx: RequestContext
  ) {
    const actingAsId = this.getRequiredActingAsId(
      this.getRequiredAuthenticationContext(ctx)
    );
    const id = randomUUID();
    const descriptionDropModel = this.dropsMappers.createDropApiToUseCaseModel({
      request: {
        ...createWaveRequest.description_drop,
        wave_id: id,
        drop_type: ApiDropType.Chat
      },
      authorId: actingAsId
    });
    const descriptionPrePublication =
      await this.createOrUpdateDrop.preparePrePublication(
        descriptionDropModel,
        ctx
      );
    return { id, descriptionDropModel, descriptionPrePublication };
  }

  public async createWave(
    createWaveRequest: ApiCreateNewWave,
    isDirectMessage: boolean,
    ctx: RequestContext,
    deferredEffects?: Array<() => Promise<void>>,
    prepared?: Awaited<ReturnType<WaveApiService['prepareWaveCreation']>>
  ): Promise<ApiWave> {
    // Waves move to the 6529 chain: no new waves here once they are frozen.
    // Direct messages are chat and stay open.
    if (!isDirectMessage) assertWaveCreationOpen();
    const timer = this.getRequiredTimer(ctx);
    const authenticationContext = this.getRequiredAuthenticationContext(ctx);
    const actingAsId = this.getRequiredActingAsId(authenticationContext);
    if (createWaveRequest.wave.type !== ApiWaveType.Chat) {
      throw new BadRequestException('Only CHAT waves can be created');
    }
    timer.start(`${this.constructor.name}->createWave`);
    await this.validateWaveRelations(createWaveRequest, ctx);
    this.validateOutcomes(createWaveRequest);
    await this.validateSubwaveCreationParent({
      request: createWaveRequest,
      actingAsId,
      ctx: { ...ctx, connection: undefined }
    });
    const { id, descriptionDropModel, descriptionPrePublication } =
      prepared ?? (await this.prepareWaveCreation(createWaveRequest, ctx));
    // DM members other than the creator were added to the new wave.
    let addedMemberIds: string[] = [];
    const { createdWave, pendingPushNotificationIds, dmUnreadRecipientIds } =
      await this.withWaveCreationTransaction(
        async (connection) => {
          const ctxWithConnection = { ...ctx, connection };
          await this.validateSubwaveCreationParent({
            request: createWaveRequest,
            actingAsId,
            ctx: ctxWithConnection
          });
          const waveCreationTime = Time.currentMillis();
          const newEntity = await this.waveMappers.createWaveToNewWaveEntity({
            id,
            serial_no: null,
            created_at: waveCreationTime,
            updated_at: null,
            request: createWaveRequest,
            created_by: actingAsId,
            descriptionDropId: randomUUID(),
            nextDecisionTime: this.calculateNextDecisionTimeRelativeToNow(
              waveCreationTime,
              createWaveRequest.wave.decisions_strategy
            ),
            isDirectMessage
          });
          // The request may have waited past the freeze: check again here.
          if (!isDirectMessage) assertWaveCreationOpen();
          await this.wavesApiDb.insertWave(newEntity, ctxWithConnection);
          const {
            drop_id: descriptionDropId,
            pending_push_notification_ids,
            dm_unread_recipient_ids
          } = await this.createOrUpdateDrop.execute(
            descriptionDropModel,
            true,
            {
              timer: ctxWithConnection.timer,
              connection: ctxWithConnection.connection,
              prePublication: descriptionPrePublication,
              // The description drop takes the creator's profile lock, after
              // the wave row is written: check again after that wait.
              recheckWavesFreeze: isDirectMessage
                ? undefined
                : () => assertWaveCreationOpen()
            }
          );
          await this.wavesApiDb.updateDescriptionDropId(
            {
              waveId: id,
              newDescriptionDropId: descriptionDropId
            },
            connection
          );
          await this.metricsRecorder.recordActiveIdentity(
            { identityId: newEntity.created_by },
            ctxWithConnection
          );
          await this.identitySubscriptionsDb.addIdentitySubscription(
            {
              subscriber_id: newEntity.created_by,
              target_id: id,
              target_type: ActivityEventTargetType.WAVE,
              target_action: ActivityEventAction.DROP_CREATED,
              wave_id: id,
              subscribed_to_all_drops: newEntity.is_direct_message
            },
            connection,
            timer
          );
          await this.waveGroupNotificationSubscriptionsDb.addDefaultGroupsForWaveSubscription(
            newEntity.created_by,
            id,
            connection
          );
          timer.start(`${this.constructor.name}->findWaveById`);
          const waveEntity = await this.wavesApiDb.findWaveById(id, connection);
          timer.stop(`${this.constructor.name}->findWaveById`);

          if (!waveEntity) {
            throw new Error(`Something went wrong while creating wave ${id}`);
          }

          const waveGroups = Array.from(
            new Set<string>(
              [
                waveEntity.visibility_group_id,
                waveEntity.participation_group_id,
                waveEntity.chat_group_id,
                waveEntity.admin_group_id
              ].filter((it): it is string => it !== null)
            )
          );

          await this.activityRecorder.recordWaveCreated(
            {
              creator_id: waveEntity.created_by,
              wave_id: id,
              visibility_group_id: waveEntity.visibility_group_id
            },
            ctxWithConnection
          );
          let usersToNotify: string[];
          if (waveEntity.is_direct_message) {
            usersToNotify = await this.userGroupsService.findIdentitiesInGroups(
              waveGroups,
              ctxWithConnection
            );
          } else {
            usersToNotify =
              await this.userGroupsService.findFollowersOfUserInGroups(
                waveEntity.created_by,
                waveGroups,
                ctxWithConnection
              );
          }
          if (waveEntity.is_direct_message) {
            addedMemberIds = usersToNotify.filter(
              (it) => it !== waveEntity.created_by
            );
          }
          await this.userNotifier.notifyOfWaveCreated(
            waveEntity.id,
            waveEntity.created_by,
            usersToNotify,
            ctxWithConnection
          );

          // The new wave is not committed yet, so an all-wave candidate
          // query cannot see a group referenced only by this wave.
          const groupIdsUserIsEligibleFor =
            await this.userGroupsService.getGroupsUserIsEligibleForByIds(
              actingAsId,
              waveGroupIds(waveEntity),
              timer
            );
          const noRightToVote =
            authenticationContext.isAuthenticatedAsProxy() &&
            !authenticationContext.activeProxyActions[
              ProfileProxyActionType.RATE_WAVE_DROP
            ];
          const noRightToParticipate =
            authenticationContext.isAuthenticatedAsProxy() &&
            !authenticationContext.activeProxyActions[
              ProfileProxyActionType.CREATE_DROP_TO_WAVE
            ];
          return {
            createdWave: await this.waveMappers.waveEntityToApiWave(
              {
                waveEntity,
                groupIdsUserIsEligibleFor,
                noRightToVote,
                noRightToParticipate
              },
              ctxWithConnection
            ),
            pendingPushNotificationIds: pending_push_notification_ids,
            dmUnreadRecipientIds: dm_unread_recipient_ids ?? []
          };
        },
        ctx,
        deferredEffects
      );
    const postCommitCtx = { ...ctx, connection: undefined };
    const afterCommit = async () => {
      await waveScoreService.requestWaveScoreRefreshBestEffort(
        [createdWave.id],
        WaveScoreDirtyRefreshReason.DROP_CHANGED,
        postCommitCtx
      );
      await invalidateWaveUnreadCacheForWave(createdWave.id);
      await this.broadcastDmUnreadStates(
        dmUnreadRecipientIds,
        createdWave.id,
        postCommitCtx
      );
      await giveReadReplicaTimeToCatchUp();
      await this.userGroupsService.onWaveRelatedGroupsChanged(
        [
          createWaveRequest.visibility.scope.group_id,
          createWaveRequest.participation.scope.group_id,
          createWaveRequest.chat.scope.group_id,
          createWaveRequest.voting.scope.group_id,
          createWaveRequest.wave.admin_group?.group_id
        ],
        postCommitCtx
      );
      await sendIdentityPushNotifications(pendingPushNotificationIds);
      // Waves 1.3: the creator now follows the wave and DM members were
      // added to it, so their sockets refetch their wave lists.
      await wavesChangedNotifier.notify([
        {
          profileId: actingAsId,
          waveIds: [createdWave.id],
          reason: 'FOLLOWED'
        },
        ...addedMemberIds.map((profileId) => ({
          profileId,
          waveIds: [createdWave.id],
          reason: 'ADDED' as const
        }))
      ]);
    };
    if (deferredEffects) deferredEffects.push(afterCommit);
    else await afterCommit();
    timer.stop(`${this.constructor.name}->createWave`);
    return createdWave;
  }

  private async withWaveCreationTransaction<T>(
    callback: (
      connection: NonNullable<RequestContext['connection']>
    ) => Promise<T>,
    ctx: RequestContext,
    deferredEffects?: Array<() => Promise<void>>
  ): Promise<T> {
    if (ctx.connection && deferredEffects) return callback(ctx.connection);
    return this.wavesApiDb.executeNativeQueriesInTransaction(callback);
  }

  private async withWaveSettingsTransaction<T>(
    callback: (
      connection: NonNullable<RequestContext['connection']>
    ) => Promise<T>,
    ctx: RequestContext
  ): Promise<T> {
    return ctx.connection
      ? callback(ctx.connection)
      : this.wavesApiDb.executeNativeQueriesInTransaction(callback);
  }

  public async createOrUpdateWavePause(
    waveId: string,
    model: ApiUpdateWaveDecisionPause,
    ctx: RequestContext,
    reason?: string
  ): Promise<ApiWave> {
    const wave = await this.assertUserAllowedToModifyPauses(ctx, waveId);
    await this.assertProposedPauseValidForAddOrUpdate(wave, model, ctx);
    await this.withWaveSettingsTransaction(
      async (connection) =>
        withLegacyPrimaryMutation(waveId, { ...ctx, connection }, async () => {
          const current = await this.assertUserAllowedToModifyPauses(
            { ...ctx, connection },
            waveId
          );
          await this.assertProposedPauseValidForAddOrUpdate(current, model, {
            ...ctx,
            connection
          });
          if (model.id) {
            await this.wavesApiDb.deletePause(waveId, model.id, connection);
          }
          await this.wavesApiDb.insertPause(
            {
              startTime: model.start_time,
              endTime: model.end_time,
              waveId,
              ...(reason === undefined ? {} : { reason })
            },
            connection
          );
        }),
      ctx
    );
    if (!ctx.connection) await giveReadReplicaTimeToCatchUp();
    const actingAsId = ctx.authenticationContext?.getActingAsId();
    if (!actingAsId) {
      throw new ForbiddenException(`User must be authenticated`);
    }
    const groupsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(actingAsId);
    return this.findWaveByIdOrThrow(waveId, groupsUserIsEligibleFor, ctx);
  }

  public async deleteWavePause(
    waveId: string,
    pauseId: number,
    ctx: RequestContext
  ): Promise<ApiWave> {
    const wave = await this.assertUserAllowedToModifyPauses(ctx, waveId);
    await this.assertProposedPauseValidForDeletion(wave, pauseId, ctx);
    await this.withWaveSettingsTransaction(
      async (connection) =>
        withLegacyPrimaryMutation(waveId, { ...ctx, connection }, async () => {
          const current = await this.assertUserAllowedToModifyPauses(
            { ...ctx, connection },
            waveId
          );
          await this.assertProposedPauseValidForDeletion(current, pauseId, {
            ...ctx,
            connection
          });
          await this.wavesApiDb.deletePause(waveId, pauseId, connection);
        }),
      ctx
    );
    if (!ctx.connection) await giveReadReplicaTimeToCatchUp();
    const actingAsId = ctx.authenticationContext?.getActingAsId();
    if (!actingAsId) {
      throw new ForbiddenException(`User must be authenticated`);
    }
    const groupsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(actingAsId);
    return this.findWaveByIdOrThrow(waveId, groupsUserIsEligibleFor, ctx);
  }

  private async assertProposedPauseValidForAddOrUpdate(
    wave: WaveEntity,
    model: ApiUpdateWaveDecisionPause,
    ctx: RequestContext
  ) {
    const decisionStrategy = wave.decisions_strategy;
    if (wave.type !== WaveType.APPROVE && decisionStrategy === null) {
      throw new BadRequestException(
        `Can't add pauses to wave without a results strategy`
      );
    }
    const nextDecisionTime = wave.next_decision_time
      ? Time.millis(wave.next_decision_time)
      : null;
    if (wave.type !== WaveType.APPROVE && !nextDecisionTime) {
      throw new BadRequestException(
        `Can't add pauses to wave without a next result time`
      );
    }
    const proposedEndTime = Time.millis(model.end_time);
    if (proposedEndTime.isInPast()) {
      throw new BadRequestException(`Can't modify end_time to be in past`);
    }
    if (nextDecisionTime?.isInPast()) {
      throw new BadRequestException(
        `Can't modify pauses of a wave with pending results`
      );
    }
    const currentPauses = await this.wavesApiDb.getWavePauses(wave.id, ctx);
    const proposedStartTime = Time.millis(model.start_time);
    const pauseIdToUpdate = model.id;
    const otherPauses = currentPauses.filter(
      (it) =>
        numbers.parseIntOrNull(it.id) !==
        numbers.parseIntOrNull(pauseIdToUpdate)
    );
    const overLappingPause = otherPauses.find((it) => {
      const otherPausesStart = Time.millis(it.start_time);
      const otherPausesEnd = Time.millis(it.end_time);
      return proposedStartTime.isInInterval(otherPausesStart, otherPausesEnd);
    });
    if (overLappingPause) {
      throw new BadRequestException(
        `Can not create a pause which is overlapping with another pause`
      );
    }
    if (pauseIdToUpdate) {
      const pauseToModify = currentPauses.find((it) => it.id === model.id);
      if (!pauseToModify) {
        throw new NotFoundException(
          `Pause ${pauseIdToUpdate} for wave ${wave.id} not found`
        );
      }
      if (Time.millis(pauseToModify.end_time).isInPast()) {
        throw new BadRequestException(
          `Can't modify a past which's end_time is already over`
        );
      }
      const oldStartTime = Time.millis(+pauseToModify.start_time);
      const newStartTime = Time.millis(model.start_time);
      if (!oldStartTime.eq(newStartTime)) {
        throw new BadRequestException(`Pause start time can not be updated`);
      }
    }
  }

  private async assertProposedPauseValidForDeletion(
    wave: WaveEntity,
    pauseId: number,
    ctx: RequestContext
  ) {
    const nextDecisionTime = wave.next_decision_time
      ? Time.millis(wave.next_decision_time)
      : null;
    if (wave.type !== WaveType.APPROVE && !nextDecisionTime) {
      throw new BadRequestException(
        `Can't add pauses to wave without a next result time`
      );
    }
    if (nextDecisionTime?.isInPast()) {
      throw new BadRequestException(
        `Can't modify pauses of a wave with pending results`
      );
    }
    const currentPauses = await this.wavesApiDb.getWavePauses(wave.id, ctx);
    const pauseToDelete = currentPauses.find((it) => it.id === pauseId);
    if (!pauseToDelete) {
      throw new NotFoundException(
        `Pause ${pauseToDelete} for wave ${wave.id} not found`
      );
    }
    if (Time.millis(pauseToDelete.end_time).isInPast()) {
      throw new BadRequestException(
        `Can't modify a pause which's end_time is already over`
      );
    }
  }

  private async assertUserAllowedToModifyPauses(
    ctx: RequestContext,
    waveId: string
  ) {
    const authContext = ctx.authenticationContext;
    const authenticatedUserId = authContext?.getActingAsId();
    if (!authenticatedUserId) {
      throw new ForbiddenException(`User must be authenticated`);
    }
    if (authContext?.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`This action can not be done as proxy`);
    }
    const wave = ctx.connection
      ? await this.wavesApiDb.findWaveById(waveId, ctx.connection)
      : await this.wavesApiDb.findById(waveId);
    if (!wave) {
      throw new NotFoundException(`Wave not found`);
    }
    if (wave.created_by !== authenticatedUserId) {
      const adminGroupId = wave.admin_group_id;
      if (!adminGroupId) {
        throw new ForbiddenException(
          `Wave modification not allowed for authenticated user`
        );
      }
      const isUserInAdminGroup = await this.userGroupsService
        .getGroupsUserIsEligibleFor(authenticatedUserId, ctx.timer)
        .then((it) => it.includes(adminGroupId));
      if (!isUserInAdminGroup) {
        throw new ForbiddenException(
          `Wave modification not allowed for authenticated user`
        );
      }
    }
    return wave;
  }

  private async validateSubwaveCreationParent({
    request,
    actingAsId,
    ctx
  }: {
    request: ApiCreateNewWave;
    actingAsId: string;
    ctx: RequestContext;
  }) {
    const parentWaveId = request.parent_wave_id ?? null;
    if (!parentWaveId) {
      return;
    }
    const parentWave = ctx.connection
      ? await this.wavesApiDb.findWaveByIdForUpdate(parentWaveId, ctx)
      : await this.wavesApiDb.findWaveById(parentWaveId, ctx.connection);
    const groupIdsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        actingAsId,
        ctx.timer
      );
    const visibleParentWave = await assertWaveAndParentVisibleOrThrow({
      wave: parentWave,
      groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
      message: `Parent wave ${parentWaveId} not found`,
      wavesApiDb: this.wavesApiDb,
      ctx
    });
    if (visibleParentWave.parent_wave_id !== null) {
      throw new BadRequestException(`Subwaves cannot be parent waves`);
    }
    if (visibleParentWave.is_direct_message) {
      throw new BadRequestException(
        `Direct message waves cannot be parent waves`
      );
    }
    if (
      !isWaveCreatorOrAdmin({
        authenticatedProfileId: actingAsId,
        wave: visibleParentWave,
        groupIdsUserIsEligibleFor
      })
    ) {
      throw new ForbiddenException(
        `You can't create a subwave for a wave you didn't create and are not an admin of`
      );
    }
  }

  private async validateWaveParentOnUpdate({
    waveBeforeUpdate,
    groupIdsUserIsEligibleFor,
    ctx
  }: {
    waveBeforeUpdate: Pick<WaveEntity, 'id' | 'parent_wave_id'>;
    groupIdsUserIsEligibleFor: string[];
    ctx: RequestContextWithConnection;
  }) {
    const parentWaveId = waveBeforeUpdate.parent_wave_id;
    if (parentWaveId) {
      const parentWave = await assertWaveAndParentVisibleOrThrow({
        wave: await this.wavesApiDb.findWaveByIdForUpdate(parentWaveId, ctx),
        groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
        message: `Wave ${waveBeforeUpdate.id} not found`,
        wavesApiDb: this.wavesApiDb,
        ctx
      });
      if (parentWave.parent_wave_id !== null) {
        throw new BadRequestException(`Subwaves cannot be parent waves`);
      }
    }
  }

  public async findOrCreateDirectMessageWave(
    userGroup: ApiGroupFull | UserGroupEntity,
    ctx: RequestContext
  ) {
    const existingWave = await this.wavesApiDb.findWaveByGroupId(
      userGroup.id,
      ctx
    );
    if (existingWave) {
      if (!getWaveReadContextProfileId(ctx.authenticationContext)) {
        throw new ForbiddenException(`Proxy is not allowed to read waves`);
      }
      return this.findWaveByIdOrThrow(existingWave.id, [userGroup.id], ctx);
    }
    const waveRequest: ApiCreateNewWave = {
      name: userGroup.name,
      description_drop: {
        title: null,
        signature: null,
        parts: [
          {
            content: 'gm! :gm1:',
            quoted_drop: null,
            media: []
          }
        ],
        referenced_nfts: [],
        mentioned_users: [],
        metadata: []
      },
      picture: null,
      voting: {
        scope: {
          group_id: null
        },
        credit_type: ApiWaveCreditType.Tdh,
        credit_scope: ApiWaveCreditScope.Wave,
        credit_category: null,
        credit_nfts: null,
        creditor_id: null,
        signature_required: false,
        period: {
          min: null,
          max: null
        },
        forbid_negative_votes: false
      },
      visibility: {
        scope: {
          group_id: userGroup.id
        }
      },
      participation: {
        scope: {
          group_id: userGroup.id
        },
        no_of_applications_allowed_per_participant: null,
        required_media: [],
        required_metadata: [],
        signature_required: false,
        period: {
          min: null,
          max: null
        },
        terms: null,
        submission_strategy: null
      },
      chat: {
        scope: {
          group_id: userGroup.id
        },
        enabled: true
      },
      wave: {
        type: ApiWaveType.Chat,
        winning_threshold: null,
        max_winners: null,
        max_votes_per_identity_to_drop: null,
        time_lock_ms: null,
        admin_group: {
          group_id: userGroup.id
        },
        decisions_strategy: null,
        admin_drop_deletion_enabled: false
      },
      outcomes: []
    };

    return await this.createWave(waveRequest, true, ctx);
  }

  public async validateWaveGroupContainmentPreview(
    request: ApiWaveGroupValidationRequest,
    authenticatedProfileId: string | null,
    ctx: RequestContext
  ): Promise<ApiWaveGroupRole[]> {
    const privilegeGroups: WavePrivilegeGroup[] = [];
    if (request.participation_group_id !== undefined) {
      privilegeGroups.push({
        role: ApiWaveGroupRole.Participation,
        groupId: request.participation_group_id
      });
    }
    if (request.voting_group_id !== undefined) {
      privilegeGroups.push({
        role: ApiWaveGroupRole.Voting,
        groupId: request.voting_group_id
      });
    }
    if (request.chat_group_id !== undefined) {
      privilegeGroups.push({
        role: ApiWaveGroupRole.Chat,
        groupId: request.chat_group_id
      });
    }
    if (
      request.admin_group_id !== undefined &&
      request.admin_group_id !== null
    ) {
      privilegeGroups.push({
        role: ApiWaveGroupRole.Admin,
        groupId: request.admin_group_id
      });
    }
    const referencedGroupIds = collections.distinct(
      [
        request.visibility_group_id,
        ...privilegeGroups.map((group) => group.groupId)
      ].filter((groupId): groupId is string => groupId !== null)
    );
    return await this.findInvalidWaveGroupRoles(
      {
        visibilityGroupId: request.visibility_group_id,
        privilegeGroups,
        referencedGroupIds,
        enforceRequesterVisibility: true,
        authenticatedAdminProfileId: request.include_authenticated_user_as_admin
          ? authenticatedProfileId
          : null
      },
      ctx
    );
  }

  public async assertGroupReplacementPreservesWaveViewAccess(
    {
      currentGroup,
      replacedGroupId
    }: {
      readonly currentGroup: ApiGroupFull;
      readonly replacedGroupId: string;
    },
    ctx: RequestContext
  ): Promise<void> {
    const affectedWaves = await this.wavesApiDb.findWavesUsingGroupId(
      replacedGroupId,
      ctx
    );
    for (const wave of affectedWaves) {
      const replaceGroupId = (groupId: string | null): string | null =>
        groupId === replacedGroupId ? currentGroup.id : groupId;
      const privilegeGroups: WavePrivilegeGroup[] = [];
      const adminGroupId = replaceGroupId(wave.admin_group_id);
      if (adminGroupId !== null) {
        privilegeGroups.push({
          role: ApiWaveGroupRole.Admin,
          groupId: adminGroupId
        });
      }
      if (wave.chat_enabled) {
        privilegeGroups.push({
          role: ApiWaveGroupRole.Chat,
          groupId: replaceGroupId(wave.chat_group_id)
        });
      }
      if (wave.type !== WaveType.CHAT) {
        privilegeGroups.push(
          {
            role: ApiWaveGroupRole.Participation,
            groupId: replaceGroupId(wave.participation_group_id)
          },
          {
            role: ApiWaveGroupRole.Voting,
            groupId: replaceGroupId(wave.voting_group_id)
          }
        );
      }
      const rolesToValidate =
        wave.visibility_group_id === replacedGroupId
          ? privilegeGroups
          : privilegeGroups.filter(
              (group) =>
                this.getPreviousGroupId(group.role, wave) === replacedGroupId
            );
      if (!rolesToValidate.length) {
        continue;
      }
      const visibilityGroupId = replaceGroupId(wave.visibility_group_id);
      const referencedGroupIds = collections.distinct(
        [
          visibilityGroupId,
          ...rolesToValidate.map((group) => group.groupId)
        ].filter((groupId): groupId is string => groupId !== null)
      );
      const invalidRoles = await this.findInvalidWaveGroupRoles(
        {
          visibilityGroupId,
          privilegeGroups: rolesToValidate,
          referencedGroupIds,
          preloadedGroups: [currentGroup]
        },
        ctx
      );
      this.assertNoInvalidWaveGroupRoles(invalidRoles);
    }
  }

  public async validateNativeCompetitionConfiguration(
    request: ApiCreateNewWave,
    ctx: RequestContext
  ): Promise<void> {
    await this.validateWaveRelations(request, ctx, undefined, true);
    this.validateOutcomes(request);
  }

  private async validateWaveRelations(
    request: ApiCreateNewWave | ApiUpdateWaveRequest,
    ctx: RequestContext,
    waveBeforeUpdate?: WaveEntity | undefined,
    nativeCompetition = false
  ) {
    const timer = ctx.timer;
    timer?.start(`${this.constructor.name}->validateWaveRelations`);
    if (request.wave.type === ApiWaveType.Chat && !request.chat.enabled) {
      throw new BadRequestException(`Chat waves need to have chat enabled`);
    }
    if (request.voting.signature_required && !nativeCompetition) {
      throw new BadRequestException(
        `Creating a wave with signed votes requirement is not yet supported`
      );
    }
    if (
      request.voting.credit_type === ApiWaveCreditType.CardSetTdh &&
      request.wave.type === ApiWaveType.Chat
    ) {
      throw new BadRequestException(
        `Only APPROVE and RANK waves support CARD_SET_TDH`
      );
    }
    if (request.voting.credit_type === ApiWaveCreditType.CardSetTdh) {
      const creditNfts = normalizeWaveVotingCreditNfts(
        (request.voting.credit_nfts ?? []).map((creditNft) => ({
          contract: creditNft.contract,
          tokenId: creditNft.token_id
        }))
      );
      if (!creditNfts.length) {
        throw new BadRequestException(
          `CARD_SET_TDH requires credit_nfts configuration`
        );
      }
      const unsupportedCreditNft = creditNfts.find(
        (creditNft) => !this.isSupportedCardSetTdhContract(creditNft.contract)
      );
      if (unsupportedCreditNft) {
        throw new BadRequestException(
          `Only MEMES and GRADIENTS currently support CARD_SET_TDH`
        );
      }
      const existingCreditNftKeys =
        await this.wavesApiDb.findExistingCardSetCreditNftKeys(creditNfts, ctx);
      const missingCreditNft = creditNfts.find(
        (creditNft) =>
          !existingCreditNftKeys.has(
            waveVotingCreditNftKey(creditNft.contract, creditNft.tokenId)
          )
      );
      if (missingCreditNft) {
        throw new NotFoundException(
          `NFT ${missingCreditNft.contract}/${missingCreditNft.tokenId} not found`
        );
      }
    }
    if (request.wave.type === ApiWaveType.Approve) {
      if (
        request.wave.winning_threshold == null ||
        request.wave.winning_threshold < 1
      ) {
        throw new BadRequestException(
          `Approve waves require a positive winning_threshold`
        );
      }
    } else if (request.wave.winning_threshold != null) {
      throw new BadRequestException(
        `Only APPROVE waves support a winning_threshold`
      );
    }
    if (
      request.wave.type !== ApiWaveType.Approve &&
      request.wave.winning_threshold_min_duration_ms != null
    ) {
      throw new BadRequestException(
        `Only APPROVE waves support a winning_threshold_min_duration_ms`
      );
    }
    if (request.wave.type === ApiWaveType.Approve) {
      if (request.wave.max_winners != null && request.wave.max_winners < 1) {
        throw new BadRequestException(
          `Approve waves require max_winners to be positive when set`
        );
      }
    } else if (request.wave.max_winners != null) {
      throw new BadRequestException(`Only APPROVE waves support max_winners`);
    }
    if (request.wave.type === ApiWaveType.Chat) {
      if (request.wave.max_votes_per_identity_to_drop != null) {
        throw new BadRequestException(
          `Only APPROVE and RANK waves support max_votes_per_identity_to_drop`
        );
      }
    } else if (
      request.wave.max_votes_per_identity_to_drop != null &&
      request.wave.max_votes_per_identity_to_drop < 1
    ) {
      throw new BadRequestException(
        `max_votes_per_identity_to_drop must be positive when set`
      );
    }
    validateWaveSubmissionStrategy(
      request.participation.submission_strategy,
      request.wave.type
    );
    const decisionStrategy = request.wave.decisions_strategy;
    if (decisionStrategy !== null) {
      if (request.wave.type !== ApiWaveType.Rank) {
        throw new BadRequestException(
          `Only waves of type RANK support a results strategy.`
        );
      }
      if (
        decisionStrategy.is_rolling &&
        !decisionStrategy.subsequent_decisions.length
      ) {
        throw new BadRequestException(
          `On rolling results strategy subsequent results are mandatory`
        );
      }
    }
    const activePrivilegeGroups = this.getActivePrivilegeGroups(request);
    const privilegeGroupsToValidate =
      waveBeforeUpdate?.visibility_group_id !==
      request.visibility.scope.group_id
        ? activePrivilegeGroups
        : activePrivilegeGroups.filter(
            (group) =>
              (group.role === ApiWaveGroupRole.Chat &&
                request.chat.enabled &&
                !waveBeforeUpdate.chat_enabled) ||
              this.getPreviousGroupId(group.role, waveBeforeUpdate) !==
                group.groupId
          );
    const invalidGroupRoles = await this.findInvalidWaveGroupRoles(
      {
        visibilityGroupId: request.visibility.scope.group_id,
        privilegeGroups: privilegeGroupsToValidate,
        referencedGroupIds: this.getReferencedGroupIds(request)
      },
      ctx
    );
    this.assertNoInvalidWaveGroupRoles(invalidGroupRoles);
    const referencedCreditorIdentity = request.voting.creditor_id;
    if (referencedCreditorIdentity) {
      const profileId = await this.identityFetcher.getProfileIdByIdentityKey(
        {
          identityKey: referencedCreditorIdentity
        },
        ctx
      );
      if (!profileId) {
        throw new NotFoundException(
          `${referencedCreditorIdentity} doesn't have a profile`
        );
      }
    }
    timer?.stop(`${this.constructor.name}->validateWaveRelations`);
  }

  private validateOutcomes(createWave: ApiCreateNewWave) {
    const waveType = createWave.wave.type;
    switch (waveType) {
      case ApiWaveType.Approve: {
        if (createWave.outcomes.find((it) => it.distribution?.length)) {
          throw new BadRequestException(
            `Waves of type ${ApiWaveType.Approve} can't have distribution in outcomes`
          );
        }
        break;
      }
      case ApiWaveType.Rank: {
        const creditDistributionOutcomes = createWave.outcomes.filter(
          (it) =>
            it.type == ApiWaveOutcomeType.Automatic &&
            it.subtype === ApiWaveOutcomeSubType.CreditDistribution
        );
        if (
          creditDistributionOutcomes.length &&
          !creditDistributionOutcomes.find((it) => it.distribution?.length)
        ) {
          throw new BadRequestException(
            `Credit distribution outcomes for waves of type ${ApiWaveType.Rank} need to have distribution described`
          );
        }
        const non100PercentDistributions = creditDistributionOutcomes.filter(
          (outcome) =>
            outcome.distribution?.reduce(
              (acc, it) => acc + (it.amount ?? 0),
              0
            ) !== (outcome.amount ?? 0)
        );
        if (non100PercentDistributions.length) {
          throw new BadRequestException(
            `There are ${non100PercentDistributions.length} credit distribution outcomes where the distribution does not add up to total amount`
          );
        }
        const manualOutcomes = createWave.outcomes.filter(
          (it) => it.type === ApiWaveOutcomeType.Manual
        );
        if (manualOutcomes.length) {
          for (const manualOutcome of manualOutcomes) {
            if (!manualOutcome.distribution?.length) {
              throw new BadRequestException(
                `Outcome "${manualOutcome.description}" is missing described distribution`
              );
            }
            if (
              manualOutcome.distribution?.find(
                (it) => !it.description?.trim()?.length
              )
            ) {
              throw new BadRequestException(
                `Outcome "${manualOutcome.description}" has at least one distribution item with missing description`
              );
            }
          }
        }

        break;
      }
      case ApiWaveType.Chat: {
        if (createWave.outcomes.length) {
          throw new BadRequestException(
            `Waves of type ${ApiWaveType.Chat} can't have outcomes`
          );
        }
        break;
      }
      default: {
        assertUnreachable(waveType);
      }
    }
  }

  async searchWaves(
    params: SearchWavesParams,
    ctx: RequestContext
  ): Promise<ApiWave[]> {
    const authenticationContext = ctx.authenticationContext;
    let groupsUserIsEligibleFor: string[];
    if (!authenticationContext?.isUserFullyAuthenticated()) {
      groupsUserIsEligibleFor = [];
    } else {
      const authenticatedProfileId = authenticationContext.getActingAsId();
      if (
        authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.READ_WAVE
        ]
      ) {
        groupsUserIsEligibleFor = [];
      } else {
        groupsUserIsEligibleFor =
          await this.userGroupsService.getGroupsUserIsEligibleFor(
            authenticatedProfileId
          );
      }
    }
    const entities = await this.wavesApiDb.searchWaves(
      params,
      groupsUserIsEligibleFor,
      ctx
    );
    const noRightToVote =
      !authenticationContext ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.RATE_WAVE_DROP
        ]);
    const noRightToParticipate =
      !authenticationContext ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.CREATE_DROP_TO_WAVE
        ]);
    return await this.waveMappers.waveEntitiesToApiWaves(
      {
        waveEntities: entities,
        groupIdsUserIsEligibleFor: groupsUserIsEligibleFor,
        noRightToVote,
        noRightToParticipate
      },
      ctx
    );
  }

  async findWavesByIdsOrThrow(
    ids: string[],
    groupIdsUserIsEligibleFor: string[],
    authenticationContext?: AuthenticationContext
  ): Promise<Record<string, ApiWave>> {
    const entities = await this.wavesApiDb.findWavesByIds(
      ids,
      groupIdsUserIsEligibleFor
    );
    const missingWaves = ids.filter((it) => !entities.find((e) => e.id === it));
    if (missingWaves.length) {
      throw new NotFoundException(
        `Wave(s) not found: ${missingWaves.join(', ')}`
      );
    }
    const noRightToVote =
      !authenticationContext ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.RATE_WAVE_DROP
        ]);
    const noRightToParticipate =
      !authenticationContext ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.CREATE_DROP_TO_WAVE
        ]);
    return await this.waveMappers
      .waveEntitiesToApiWaves(
        {
          waveEntities: entities,
          groupIdsUserIsEligibleFor,
          noRightToVote,
          noRightToParticipate
        },
        { authenticationContext }
      )
      .then((res) =>
        res.reduce(
          (acc, it) => {
            acc[it.id] = it;
            return acc;
          },
          {} as Record<string, ApiWave>
        )
      );
  }

  async findWaveByIdOrThrow(
    id: string,
    groupIdsUserIsEligibleFor: string[],
    ctx: RequestContext,
    sharedConfiguration = false
  ): Promise<ApiWave> {
    const authenticationContext = ctx.authenticationContext;
    const timerKey = `${this.constructor.name}->findWaveByIdOrThrow`;
    const wave = await Timer.timed(ctx.timer, `${timerKey}.loadWave`, () =>
      sharedConfiguration
        ? this.wavesApiDb.findWaveHubById(id, false, ctx)
        : this.wavesApiDb.findWaveById(id)
    );
    const entity = await Timer.timed(
      ctx.timer,
      `${timerKey}.assertVisible`,
      () =>
        assertWaveAndParentVisibleOrThrow({
          wave,
          groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
          message: `Wave ${id} not found`,
          wavesApiDb: this.wavesApiDb,
          ctx
        })
    );
    const noRightToVote =
      !authenticationContext?.isUserFullyAuthenticated() ||
      (authenticationContext?.isAuthenticatedAsProxy() &&
        !authenticationContext?.hasProxyAction(
          ProfileProxyActionType.RATE_WAVE_DROP
        ));
    const noRightToParticipate =
      !authenticationContext?.isUserFullyAuthenticated() ||
      (authenticationContext?.isAuthenticatedAsProxy() &&
        !authenticationContext?.hasProxyAction(
          ProfileProxyActionType.CREATE_DROP_TO_WAVE
        ));
    return await Timer.timed(ctx.timer, `${timerKey}.mapWave`, () =>
      this.waveMappers.waveEntityToApiWave(
        {
          waveEntity: entity,
          groupIdsUserIsEligibleFor,
          noRightToVote,
          noRightToParticipate
        },
        ctx
      )
    );
  }

  /**
   * Follows (or adds actions to) a wave. After the change commits, a follow
   * sends WAVES_CHANGED (waves 1.3) so the profile's sockets refetch their
   * wave list.
   */
  async addWaveSubscriptionActions(params: {
    subscriber: string;
    waveId: string;
    actions: ApiWaveSubscriptionTargetAction[];
  }): Promise<ApiWaveSubscriptionTargetAction[]> {
    const active = await this.addWaveSubscriptionActionsInTransaction(params);
    if (
      params.actions.includes(ApiWaveSubscriptionTargetAction.DropCreated) &&
      active.includes(ApiWaveSubscriptionTargetAction.DropCreated)
    ) {
      await wavesChangedNotifier.notify([
        {
          profileId: params.subscriber,
          waveIds: [params.waveId],
          reason: 'FOLLOWED'
        }
      ]);
    }
    return active;
  }

  /** Unfollows (or removes actions from) a wave; an unfollow sends WAVES_CHANGED. */
  async removeWaveSubscriptionActions(params: {
    subscriber: string;
    waveId: string;
    actions: ApiWaveSubscriptionTargetAction[];
  }): Promise<ApiWaveSubscriptionTargetAction[]> {
    const active =
      await this.removeWaveSubscriptionActionsInTransaction(params);
    if (
      params.actions.includes(ApiWaveSubscriptionTargetAction.DropCreated) &&
      !active.includes(ApiWaveSubscriptionTargetAction.DropCreated)
    ) {
      await wavesChangedNotifier.notify([
        {
          profileId: params.subscriber,
          waveIds: [params.waveId],
          reason: 'UNFOLLOWED'
        }
      ]);
    }
    return active;
  }

  private async addWaveSubscriptionActionsInTransaction({
    subscriber,
    waveId,
    actions
  }: {
    subscriber: string;
    waveId: string;
    actions: ApiWaveSubscriptionTargetAction[];
  }): Promise<ApiWaveSubscriptionTargetAction[]> {
    const groupsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(subscriber);
    await this.findWaveByIdOrThrow(waveId, groupsUserIsEligibleFor, {});
    if (waveId.length > IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH) {
      // A wave made on the 6529 Network has a 66-character id, which the
      // subscriptions table can't hold until its column is widened.
      throw new CustomApiCompliantException(
        409,
        `Joining waves made on the 6529 Network isn't open yet.`,
        'CHAIN_WAVE_JOIN_NOT_OPEN'
      );
    }
    const proposedActions = Object.values(actions).map((it) =>
      enums.resolveOrThrow(ActivityEventAction, it)
    );
    return await this.identitySubscriptionsDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const existingActions =
          await this.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTarget(
            {
              subscriber_id: subscriber,
              target_id: waveId,
              target_type: ActivityEventTargetType.WAVE
            },
            connection
          );
        const actionsToAdd = proposedActions.filter(
          (it) => !existingActions.includes(it)
        );
        for (const action of actionsToAdd) {
          await this.identitySubscriptionsDb.addIdentitySubscription(
            {
              subscriber_id: subscriber,
              target_id: waveId,
              target_type: ActivityEventTargetType.WAVE,
              target_action: action,
              wave_id: waveId,
              subscribed_to_all_drops: false
            },
            connection
          );
          if (action === ActivityEventAction.DROP_CREATED) {
            await this.waveGroupNotificationSubscriptionsDb.addDefaultGroupsForWaveSubscription(
              subscriber,
              waveId,
              connection
            );
          }
        }
        await this.metricsRecorder.recordActiveIdentity(
          { identityId: subscriber },
          { connection }
        );
        return await this.identitySubscriptionsDb
          .findIdentitySubscriptionActionsOfTarget(
            {
              subscriber_id: subscriber,
              target_id: waveId,
              target_type: ActivityEventTargetType.WAVE
            },
            connection
          )
          .then((result) =>
            result.map((it) =>
              enums.resolveOrThrow(ApiWaveSubscriptionTargetAction, it)
            )
          );
      }
    );
  }

  private async removeWaveSubscriptionActionsInTransaction({
    subscriber,
    waveId,
    actions
  }: {
    subscriber: string;
    waveId: string;
    actions: ApiWaveSubscriptionTargetAction[];
  }): Promise<ApiWaveSubscriptionTargetAction[]> {
    const groupsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(subscriber);
    await this.findWaveByIdOrThrow(waveId, groupsUserIsEligibleFor, {});
    return this.identitySubscriptionsDb.executeNativeQueriesInTransaction(
      async (connection) => {
        for (const action of actions) {
          await this.identitySubscriptionsDb.deleteIdentitySubscription(
            {
              subscriber_id: subscriber,
              target_id: waveId,
              target_type: ActivityEventTargetType.WAVE,
              target_action: enums.resolveOrThrow(ActivityEventAction, action)
            },
            connection
          );
          if (
            enums.resolveOrThrow(ActivityEventAction, action) ===
            ActivityEventAction.DROP_CREATED
          ) {
            await this.waveGroupNotificationSubscriptionsDb.deleteForWave(
              subscriber,
              waveId,
              connection
            );
          }
        }
        await this.metricsRecorder.recordActiveIdentity(
          { identityId: subscriber },
          { connection }
        );
        return await this.identitySubscriptionsDb
          .findIdentitySubscriptionActionsOfTarget(
            {
              subscriber_id: subscriber,
              target_id: waveId,
              target_type: ActivityEventTargetType.WAVE
            },
            connection
          )
          .then((result) =>
            result.map((it) =>
              enums.resolveOrThrow(ApiWaveSubscriptionTargetAction, it)
            )
          );
      }
    );
  }

  public async getWavesOverview(
    {
      type,
      limit,
      offset,
      only_waves_followed_by_authenticated_user,
      direct_message,
      pinned
    }: WavesOverviewParams,
    ctx: RequestContext
  ) {
    const authenticationContext = ctx?.authenticationContext;
    const authenticatedProfileId =
      authenticationContext?.getActingAsId() ?? null;
    if (!authenticatedProfileId) {
      if (only_waves_followed_by_authenticated_user) {
        throw new BadRequestException(
          `You can't see waves organised by your behaviour unless you're authenticated`
        );
      }
    }
    const eligibleGroups =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.READ_WAVE
        ])
        ? []
        : await this.userGroupsService.getGroupsUserIsEligibleFor(
            authenticatedProfileId,
            ctx.timer
          );
    const entities = await this.findWaveEntitiesByType({
      type,
      limit,
      authenticatedUserId: authenticatedProfileId ?? null,
      eligibleGroups,
      only_waves_followed_by_authenticated_user,
      direct_message,
      offset,
      pinned
    });
    const noRightToVote =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.RATE_WAVE_DROP
        ]);
    const noRightToParticipate =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.CREATE_DROP_TO_WAVE
        ]);
    return this.waveMappers.waveEntitiesToApiWaves(
      {
        waveEntities: entities,
        groupIdsUserIsEligibleFor: eligibleGroups,
        noRightToVote,
        noRightToParticipate
      },
      ctx
    );
  }

  public async getHotWaves(
    params: RankedWavesOverviewParams,
    ctx: RequestContext
  ): Promise<ApiWave[]> {
    const authenticationContext = ctx?.authenticationContext;
    const authenticatedProfileId =
      authenticationContext?.getActingAsId() ?? null;
    const { exclude_followed } = params;
    if (exclude_followed && !authenticatedProfileId) {
      throw new BadRequestException(
        `You can't exclude followed waves unless you're authenticated`
      );
    }
    const eligibleGroups =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.READ_WAVE
        ])
        ? []
        : await this.userGroupsService.getGroupsUserIsEligibleFor(
            authenticatedProfileId,
            ctx.timer
          );
    const cutoffTimestamp = Time.currentMillis() - Time.hours(24).toMillis();
    const waveEntities = await this.wavesApiDb.findHotWaves(
      {
        cutoffTimestamp,
        limit: 25,
        authenticated_user_id: authenticatedProfileId,
        exclude_followed
      },
      ctx
    );
    const noRightToVote =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.RATE_WAVE_DROP
        ]);
    const noRightToParticipate =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.CREATE_DROP_TO_WAVE
        ]);
    return this.waveMappers.waveEntitiesToApiWaves(
      {
        waveEntities,
        groupIdsUserIsEligibleFor: eligibleGroups,
        noRightToVote,
        noRightToParticipate
      },
      ctx
    );
  }

  public async getFavouriteWavesOfIdentity(
    { identityKey, limit, offset }: FavouriteWavesOfIdentityParams,
    ctx: RequestContext
  ): Promise<ApiWave[]> {
    const authenticationContext = ctx?.authenticationContext;
    const authenticatedProfileId =
      authenticationContext?.getActingAsId() ?? null;
    const eligibleGroups =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.READ_WAVE
        ])
        ? []
        : await this.userGroupsService.getGroupsUserIsEligibleFor(
            authenticatedProfileId,
            ctx.timer
          );
    const targetProfileId =
      await this.identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey },
        ctx
      );
    const waveEntities = await this.wavesApiDb.findFavouriteWavesOfIdentity(
      {
        identityId: targetProfileId,
        eligibleGroups,
        limit,
        offset
      },
      ctx
    );
    const noRightToVote =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.RATE_WAVE_DROP
        ]);
    const noRightToParticipate =
      !authenticationContext ||
      !authenticatedProfileId ||
      (authenticationContext.isAuthenticatedAsProxy() &&
        !authenticationContext.activeProxyActions[
          ProfileProxyActionType.CREATE_DROP_TO_WAVE
        ]);
    return this.waveMappers.waveEntitiesToApiWaves(
      {
        waveEntities,
        groupIdsUserIsEligibleFor: eligibleGroups,
        noRightToVote,
        noRightToParticipate
      },
      ctx
    );
  }

  private async findWaveEntitiesByType({
    eligibleGroups,
    type,
    authenticatedUserId,
    limit,
    only_waves_followed_by_authenticated_user,
    direct_message,
    offset,
    pinned
  }: {
    eligibleGroups: string[];
    type: ApiWavesOverviewType;
    limit: number;
    offset: number;
    only_waves_followed_by_authenticated_user: boolean;
    authenticatedUserId: string | null;
    direct_message?: boolean;
    pinned: ApiWavesPinFilter | null;
  }): Promise<WaveEntity[]> {
    switch (type) {
      case ApiWavesOverviewType.MostSubscribed:
        return await this.wavesApiDb.findMostSubscribedWaves({
          only_waves_followed_by_authenticated_user,
          authenticated_user_id: authenticatedUserId,
          eligibleGroups,
          limit,
          offset,
          direct_message,
          pinned
        });
      case ApiWavesOverviewType.RecentlyDroppedTo:
        return await this.wavesApiDb.findRecentlyDroppedToWaves({
          eligibleGroups,
          only_waves_followed_by_authenticated_user,
          authenticated_user_id: authenticatedUserId,
          limit,
          offset,
          direct_message,
          pinned
        });
      case ApiWavesOverviewType.ScoredRecentlyDroppedTo:
        return await this.wavesApiDb.findScoredRecentlyDroppedToWaves({
          eligibleGroups,
          only_waves_followed_by_authenticated_user,
          authenticated_user_id: authenticatedUserId,
          limit,
          offset,
          direct_message,
          pinned,
          score_sort: ApiWaveScoreSort.Balanced,
          exclude_followed: false
        });
      default:
        assertUnreachable(type);
    }
    return []; // unreachable code but TS doesn't know that
  }

  async deleteWave(waveId: string, ctx: RequestContext) {
    const authenticationContext = this.getRequiredAuthenticationContext(ctx);
    const authenticatedUserId = authenticationContext.getActingAsId();
    if (!authenticatedUserId) {
      throw new ForbiddenException(
        `You need to be authenticated and have a profile to delete a wave`
      );
    }
    if (authenticationContext.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`Proxies can't delete waves`);
    }
    await this.wavesApiDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const ctxWithConnection = { ...ctx, connection };
        const waveEntity = await this.wavesApiDb.findWaveById(
          waveId,
          connection
        );
        if (!waveEntity) {
          throw new NotFoundException(`Wave ${waveId} not found`);
        }
        // Direct messages are chat and stay open through the waves freeze,
        // as does every wave that stays on 6529.io.
        if (!waveEntity.is_direct_message)
          await assertWaveWritable(waveId, ctxWithConnection);
        const groupsUserIsEligibleFor =
          await this.userGroupsService.getGroupsUserIsEligibleFor(
            authenticatedUserId
          );
        if (waveEntity.created_by !== authenticatedUserId) {
          if (
            waveEntity.admin_group_id === null ||
            !groupsUserIsEligibleFor.includes(waveEntity.admin_group_id)
          ) {
            throw new ForbiddenException(
              `You can't delete a wave you didn't create and are not an admin of`
            );
          }
        }

        if (
          waveEntity.next_decision_time !== null &&
          waveEntity.next_decision_time < Time.currentMillis()
        ) {
          throw new ForbiddenException(
            `Wave has pending results and can't be edited at the moment. Try again later`
          );
        }

        const subwaveIds = await this.wavesApiDb.findSubwaveIdsByParentWaveId(
          waveId,
          ctxWithConnection
        );

        for (const subwaveId of subwaveIds) {
          await this.deleteWaveData(subwaveId, ctxWithConnection);
        }
        await this.deleteWaveData(waveId, ctxWithConnection);

        await this.metricsRecorder.recordActiveIdentity(
          { identityId: authenticatedUserId },
          ctxWithConnection
        );
      }
    );
  }

  private async deleteWaveData(
    waveId: string,
    ctx: RequestContextWithConnection
  ) {
    await competitionHistoryRepository.assertWaveCanBeDeleted(waveId, ctx);
    await inSequence([
      () => this.wavesApiDb.deleteDropPartsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropMentionsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropMentionedWavesByWaveId(waveId, ctx),
      () => this.dropsDb.deleteDropGroupMentionsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropMediaByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropReferencedNftsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropMetadataByWaveId(waveId, ctx),
      () => this.reactionsService.deleteReactionsByWave(waveId, ctx),
      () => this.wavesApiDb.deleteDropFeedItemsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropNotificationsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropSubscriptionsByWaveId(waveId, ctx),
      () => dropPollsDb.deleteByWaveId(waveId, ctx),
      () =>
        this.waveGroupNotificationSubscriptionsDb.deleteByWaveId(
          waveId,
          ctx.connection
        ),
      () => profileWavesDb.deleteByWaveId(waveId, ctx),
      () => this.curationsDb.deleteDropCurationsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropEntitiesByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteWaveMetrics(waveId, ctx),
      () => this.wavesApiDb.deleteWave(waveId, ctx),
      () => this.curationsDb.deleteWaveCurationsByWaveId(waveId, ctx),
      () => this.wavesApiDb.deleteDropRelations(waveId, ctx),
      () => this.wavesApiDb.deleteBoosts(waveId, ctx),
      () => waveMetadataDb.deleteByWaveId(waveId, ctx),
      () =>
        ratingsDb.deleteRatingsForMatter(
          {
            matter_target_id: waveId,
            matter: RateMatter.WAVE_REP
          },
          ctx
        )
    ]);
  }

  private async validateWaveUpdateAccessAndConstraints({
    waveId,
    request,
    waveBeforeUpdate,
    authenticatedProfileId,
    groupsUserIsEligibleFor,
    ctxWithConnection,
    currentMillis
  }: {
    waveId: string;
    request: ApiUpdateWaveRequest;
    waveBeforeUpdate: WaveEntity;
    authenticatedProfileId: string;
    groupsUserIsEligibleFor: string[];
    ctxWithConnection: RequestContextWithConnection;
    currentMillis: number;
  }): Promise<void> {
    if (
      waveBeforeUpdate.next_decision_time !== null &&
      waveBeforeUpdate.next_decision_time < currentMillis
    ) {
      throw new ForbiddenException(
        `Wave has pending results and can't be edited at the moment. Try again later`
      );
    }
    if (
      waveBeforeUpdate.visibility_group_id !== null &&
      !groupsUserIsEligibleFor.includes(waveBeforeUpdate.visibility_group_id)
    ) {
      throw new ForbiddenException(`You can't update a wave you can't view`);
    }
    if (
      waveBeforeUpdate.created_by !== authenticatedProfileId &&
      (waveBeforeUpdate.admin_group_id === null ||
        !groupsUserIsEligibleFor.includes(waveBeforeUpdate.admin_group_id))
    ) {
      throw new ForbiddenException(
        `You can't update a wave you didn't create and are not an admin of`
      );
    }
    const isSelectedProfileWave = await profileWavesDb
      .findSelectedWaveIdsByWaveIds([waveId], ctxWithConnection)
      .then((waveIds) => waveIds.has(waveId));
    if (isSelectedProfileWave && request.visibility.scope.group_id !== null) {
      throw new BadRequestException(`Profile waves must remain public`);
    }
    if (
      waveBeforeUpdate.type === WaveType.APPROVE &&
      request.wave.max_winners !== null
    ) {
      const noOfDecisionsDone = await this.wavesApiDb
        .countWaveDecisionsByWaveIds([waveId], ctxWithConnection)
        .then((it) => it[waveId] ?? 0);
      if (request.wave.max_winners < noOfDecisionsDone) {
        throw new BadRequestException(
          `max_winners can't be lower than already declared winners count`
        );
      }
    }
  }

  private async mapEditedWaveHub(
    wave: WaveEntity,
    actor: string,
    ctx: RequestContext
  ): Promise<ApiWave> {
    const eligible =
      await this.userGroupsService.getGroupsUserIsEligibleForByIds(
        actor,
        waveGroupIds(wave)
      );
    return this.waveMappers.waveEntityToApiWave(
      {
        waveEntity: wave,
        groupIdsUserIsEligibleFor: eligible,
        noRightToVote: false,
        noRightToParticipate: false
      },
      ctx
    );
  }

  private async validateWaveHubUpdate(
    before: WaveEntity,
    after: WaveEntity,
    actor: string,
    groups: string[],
    ctx: RequestContextWithConnection
  ): Promise<void> {
    const waveId = before.id;
    if (
      before.is_direct_message &&
      (after.visibility_group_id !== before.visibility_group_id ||
        after.chat_group_id !== before.chat_group_id ||
        !after.chat_enabled)
    ) {
      throw new BadRequestException('Direct message access cannot be changed');
    }
    if (
      after.visibility_group_id !== null &&
      (await profileWavesDb.findSelectedWaveIdsByWaveIds([waveId], ctx)).has(
        waveId
      )
    ) {
      throw new BadRequestException('Profile waves must remain public');
    }
    if (waveHubAccessChanged(before, after)) {
      const privilegeGroups: WavePrivilegeGroup[] = [
        { role: ApiWaveGroupRole.Admin, groupId: after.admin_group_id }
      ];
      if (after.chat_enabled)
        privilegeGroups.push({
          role: ApiWaveGroupRole.Chat,
          groupId: after.chat_group_id
        });
      const referencedGroupIds = collections.distinct(
        [
          after.visibility_group_id,
          ...privilegeGroups.map((group) => group.groupId)
        ].filter((id): id is string => id !== null)
      );
      this.assertNoInvalidWaveGroupRoles(
        await this.findInvalidWaveGroupRoles(
          {
            visibilityGroupId: after.visibility_group_id,
            privilegeGroups,
            referencedGroupIds,
            authenticatedAdminProfileId: actor,
            enforceRequesterVisibility: true
          },
          ctx
        )
      );
    }
    await this.validateWaveParentOnUpdate({
      waveBeforeUpdate: before,
      groupIdsUserIsEligibleFor: groups,
      ctx
    });
  }

  /** Shared-wave edits never validate or rewrite native competition rules. */
  async updateWaveHub(
    waveId: string,
    patch: ApiUpdateWaveHubRequest,
    ctx: RequestContext
  ): Promise<ApiWave> {
    const authentication = this.getRequiredAuthenticationContext(ctx);
    const actor = authentication.authenticatedProfileId;
    if (!actor || authentication.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(
        'Only an authenticated wave administrator can edit a wave'
      );
    }
    const groups = await this.userGroupsService.getGroupsUserIsEligibleFor(
      actor,
      ctx.timer
    );
    const result = await this.withWaveSettingsTransaction(
      async (connection) => {
        const tx = { ...ctx, connection };
        const before = await assertWaveAndParentVisibleOrThrow({
          wave: await this.wavesApiDb.findWaveHubById(waveId, true, tx),
          groupsUserIsEligibleFor: groups,
          message: `Wave ${waveId} not found`,
          wavesApiDb: this.wavesApiDb,
          ctx: tx
        });
        if (
          before.created_by !== actor &&
          (!before.admin_group_id || !groups.includes(before.admin_group_id))
        ) {
          throw new ForbiddenException(
            'Only wave administrators can edit a wave'
          );
        }
        if (Object.keys(patch).length === 0) {
          return {
            wave: await this.mapEditedWaveHub(before, actor, tx),
            changed: false,
            groupIds: []
          };
        }
        // An empty patch (the legacy pause routes send one) changes nothing.
        // Direct messages are chat and stay open through the waves freeze,
        // as does every wave that stays on 6529.io.
        if (!before.is_direct_message) await assertWaveWritable(waveId, tx);
        const after = applyWaveHubPatch(before, patch);
        await this.validateWaveHubUpdate(before, after, actor, groups, tx);
        const hubConfiguration =
          await this.wavesApiDb.findWaveHubConfigurationForUpdate(waveId, tx);
        await this.wavesApiDb.deleteWave(waveId, tx);
        await this.wavesApiDb.insertWave(
          {
            ...after,
            is_direct_message: after.is_direct_message ?? false,
            voting_credit_nfts: []
          },
          tx,
          {
            preserveHubConfigurationFrom: hubConfiguration
          }
        );
        if (after.visibility_group_id !== before.visibility_group_id) {
          await this.wavesApiDb.updateVisibilityInFeedEntities(
            { waveId, newVisibilityGroupId: after.visibility_group_id },
            tx
          );
          await this.wavesApiDb.updateVisibilityInNotifications(
            { waveId, newVisibilityGroupId: after.visibility_group_id },
            tx
          );
        }
        // While waves are frozen the edit must leave a staying wave staying
        // (it can't drop the group that keeps it on 6529.io).
        if (!before.is_direct_message) await assertWaveWritable(waveId, tx);
        await this.metricsRecorder.recordActiveIdentity(
          { identityId: actor },
          tx
        );
        return {
          wave: await this.mapEditedWaveHub(after, actor, tx),
          changed: true,
          groupIds: collections.distinct(
            [
              before.visibility_group_id,
              before.chat_group_id,
              before.admin_group_id,
              after.visibility_group_id,
              after.chat_group_id,
              after.admin_group_id
            ].filter((id): id is string => id !== null)
          )
        };
      },
      ctx
    );
    if (!ctx.connection && result.changed) {
      await this.userGroupsService.onWaveRelatedGroupsChanged(
        result.groupIds,
        ctx
      );
    }
    return result.wave;
  }

  async updateWave(
    waveId: string,
    request: ApiUpdateWaveRequest,
    ctx: RequestContext
  ): Promise<ApiWave> {
    const authenticationContext = this.getRequiredAuthenticationContext(ctx);
    const authenticatedProfileId = authenticationContext.authenticatedProfileId;
    if (!authenticatedProfileId) {
      throw new ForbiddenException(
        `You need to be authenticated and have a profile to update a wave`
      );
    }
    if (authenticationContext.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`Proxies can't update waves`);
    }
    const groupsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        authenticatedProfileId
      );
    return await this.withWaveSettingsTransaction(
      async (connection) =>
        withLegacyPrimaryMutation(
          waveId,
          { ...ctx, connection },
          async (nativeOwner) => {
            const ctxWithConnection = { ...ctx, connection };
            const waveBeforeUpdate =
              await this.wavesApiDb.findWaveByIdForUpdate(
                waveId,
                ctxWithConnection
              );
            if (!waveBeforeUpdate) {
              throw new NotFoundException(`Wave ${waveId} not found`);
            }
            // Direct messages are chat and stay open through the freeze, as
            // does every wave that stays on 6529.io.
            if (!waveBeforeUpdate.is_direct_message)
              await assertWaveWritable(waveId, ctxWithConnection);
            const currentMillis = Time.currentMillis();
            await this.validateWaveUpdateAccessAndConstraints({
              waveId,
              request,
              waveBeforeUpdate,
              authenticatedProfileId,
              groupsUserIsEligibleFor,
              ctxWithConnection,
              currentMillis
            });
            this.assertMaxVotesPerIdentityToDropCanBeUpdated({
              request,
              waveBeforeUpdate
            });
            this.assertChangedDecisionStrategyStartsInFuture({
              request,
              waveBeforeUpdate,
              currentMillis
            });
            this.assertImmutableWaveUpdateFieldsUnchanged({
              request,
              waveBeforeUpdate
            });
            await this.validateWaveRelations(
              request,
              ctxWithConnection,
              waveBeforeUpdate
            );
            await this.validateWaveParentOnUpdate({
              waveBeforeUpdate,
              groupIdsUserIsEligibleFor: groupsUserIsEligibleFor,
              ctx: ctxWithConnection
            });
            // The public original-primary projection contains competition
            // rules. Its separately owned shared hub policy must survive this
            // shared-row replacement without copying those rules into it.
            const preservedHubConfiguration = nativeOwner
              ? await this.wavesApiDb.findWaveHubConfigurationForUpdate(
                  waveId,
                  ctxWithConnection
                )
              : undefined;
            await this.wavesApiDb.deleteWave(waveId, ctxWithConnection);
            const waveUpdateTime = Time.currentMillis();
            const updatedEntity =
              await this.waveMappers.createWaveToNewWaveEntity({
                id: waveId,
                serial_no: waveBeforeUpdate.serial_no,
                created_at: waveBeforeUpdate.created_at,
                updated_at: waveUpdateTime,
                request,
                created_by: waveBeforeUpdate.created_by,
                descriptionDropId: waveBeforeUpdate.description_drop_id,
                nextDecisionTime: this.getNextDecisionTimeForWaveUpdate({
                  request,
                  waveBeforeUpdate,
                  waveUpdateTime
                }),
                isDirectMessage: waveBeforeUpdate.is_direct_message ?? false,
                existingSubmissionStrategy: waveBeforeUpdate,
                existingWaveSettings: waveBeforeUpdate
              });

            await this.wavesApiDb.insertWave(
              updatedEntity,
              ctxWithConnection,
              preservedHubConfiguration
                ? { preserveHubConfigurationFrom: preservedHubConfiguration }
                : undefined
            );
            if (nativeOwner)
              await reconcileAcceptedLegacySettings(
                nativeOwner,
                authenticatedProfileId,
                request,
                updatedEntity.next_decision_time,
                ctxWithConnection
              );
            // While waves are frozen the update must leave a staying wave
            // staying (it can't drop the group that keeps it on 6529.io).
            if (!waveBeforeUpdate.is_direct_message)
              await assertWaveWritable(waveId, ctxWithConnection);

            await this.metricsRecorder.recordActiveIdentity(
              { identityId: authenticatedProfileId },
              ctxWithConnection
            );
            const newVisibilityGroupId = request.visibility.scope.group_id;
            const oldVisibilityGroupId = waveBeforeUpdate.visibility_group_id;
            if (newVisibilityGroupId !== oldVisibilityGroupId) {
              await inSequence([
                () =>
                  this.wavesApiDb.updateVisibilityInFeedEntities(
                    { waveId, newVisibilityGroupId },
                    ctxWithConnection
                  ),
                () =>
                  this.wavesApiDb.updateVisibilityInNotifications(
                    { waveId, newVisibilityGroupId },
                    ctxWithConnection
                  )
              ]);
            }
            const noRightToVote =
              authenticationContext.isAuthenticatedAsProxy() &&
              !authenticationContext.activeProxyActions[
                ProfileProxyActionType.RATE_WAVE_DROP
              ];
            const noRightToParticipate =
              authenticationContext.isAuthenticatedAsProxy() &&
              !authenticationContext.activeProxyActions[
                ProfileProxyActionType.CREATE_DROP_TO_WAVE
              ];
            const waveEntity = await this.wavesApiDb.findWaveById(
              waveId,
              connection
            );
            if (!waveEntity) {
              throw new NotFoundException(`Wave ${waveId} not found`);
            }
            // Evaluate the final roles explicitly; the catalogue query in a
            // separate transaction cannot observe the uncommitted wave edit.
            const responseGroupsUserIsEligibleFor =
              await this.userGroupsService.getGroupsUserIsEligibleForByIds(
                authenticatedProfileId,
                waveGroupIds(waveEntity)
              );
            return await this.waveMappers.waveEntityToApiWave(
              {
                waveEntity,
                groupIdsUserIsEligibleFor: responseGroupsUserIsEligibleFor,
                noRightToVote,
                noRightToParticipate
              },
              ctxWithConnection
            );
          }
        ),
      ctx
    );
  }

  async setPinnedDrop(
    waveId: string,
    request: ApiSetPinnedDropRequest,
    ctx: RequestContext
  ): Promise<ApiWave> {
    const authenticationContext = ctx.authenticationContext;
    if (!authenticationContext?.isUserFullyAuthenticated()) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    if (authenticationContext.isAuthenticatedAsProxy()) {
      throw new ForbiddenException(`Proxies can't change pinned drops`);
    }
    const authenticatedProfileId = authenticationContext.getActingAsId();
    if (!authenticatedProfileId) {
      throw new ForbiddenException(`Please create a profile first`);
    }
    const groupsUserIsEligibleFor =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        authenticatedProfileId,
        ctx.timer
      );
    const noRightToVote =
      authenticationContext.isAuthenticatedAsProxy() &&
      !authenticationContext.activeProxyActions[
        ProfileProxyActionType.RATE_WAVE_DROP
      ];
    const noRightToParticipate =
      authenticationContext.isAuthenticatedAsProxy() &&
      !authenticationContext.activeProxyActions[
        ProfileProxyActionType.CREATE_DROP_TO_WAVE
      ];
    return await this.wavesApiDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const ctxWithConnection = { ...ctx, connection };
        const wave = await this.wavesApiDb.findWaveById(waveId, connection);
        if (!wave) {
          throw new NotFoundException(`Wave ${waveId} not found`);
        }
        const isCreator = wave.created_by === authenticatedProfileId;
        const isAdmin =
          wave.admin_group_id !== null &&
          groupsUserIsEligibleFor.includes(wave.admin_group_id);
        if (!isCreator && !isAdmin) {
          throw new ForbiddenException(
            `Only wave creators or admins can change pinned drop`
          );
        }
        const drop = await this.dropsDb.findDropById(
          request.drop_id,
          connection
        );
        if (drop?.wave_id !== waveId) {
          throw new NotFoundException(
            `Drop ${request.drop_id} not found in wave ${waveId}`
          );
        }
        // The pinned drop is the wave's description drop, which the export
        // reads with the wave: frozen with a moving wave, right before the
        // write. Direct messages and staying waves stay open.
        if (!wave.is_direct_message)
          await assertWaveWritable(waveId, ctxWithConnection);
        await this.wavesApiDb.updateDescriptionDropId(
          {
            waveId,
            newDescriptionDropId: request.drop_id
          },
          connection
        );
        await this.metricsRecorder.recordActiveIdentity(
          { identityId: authenticatedProfileId },
          ctxWithConnection
        );
        const updatedWave = await this.wavesApiDb.findWaveById(
          waveId,
          connection
        );
        if (!updatedWave) {
          throw new NotFoundException(`Wave ${waveId} not found`);
        }
        return await this.waveMappers.waveEntityToApiWave(
          {
            waveEntity: updatedWave,
            groupIdsUserIsEligibleFor: groupsUserIsEligibleFor,
            noRightToVote,
            noRightToParticipate
          },
          ctxWithConnection
        );
      }
    );
  }

  private calculateNextDecisionTimeRelativeToNow(
    currentMillis: number,
    decisionStrategy: ApiWaveDecisionsStrategy | null
  ): number | null {
    if (!decisionStrategy) {
      return null;
    }
    let decisionTime: number | null = decisionStrategy.first_decision_time;
    const subsequentDecisions = decisionStrategy.subsequent_decisions;
    const isRolling = decisionStrategy.is_rolling;
    let subsequentDecisionPointer = 0;
    while (decisionTime !== null && decisionTime < currentMillis) {
      subsequentDecisionPointer = this.getNextDecisionPointer(
        subsequentDecisions,
        subsequentDecisionPointer,
        isRolling
      );
      if (subsequentDecisionPointer === -1) {
        decisionTime = null;
      } else {
        decisionTime += subsequentDecisions[subsequentDecisionPointer];
      }
    }
    return decisionTime;
  }

  private getNextDecisionPointer(
    subsequentDecisions: number[],
    subsequentDecisionPointer: number,
    isRolling: boolean
  ): number {
    if (!subsequentDecisions.length) {
      return -1;
    }
    if (isRolling) {
      if (subsequentDecisionPointer === subsequentDecisions.length - 1) {
        return 0;
      }
      return subsequentDecisionPointer + 1;
    }
    if (subsequentDecisionPointer === subsequentDecisions.length - 1) {
      return -1;
    }
    return subsequentDecisionPointer + 1;
  }

  async pinWave({ waveId }: { waveId: string }, ctx: RequestContext) {
    const profileId = ctx.authenticationContext?.getActingAsId();
    if (!profileId) {
      throw new ForbiddenException('User must be authenticated');
    }
    const eligibleGroups =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        profileId,
        ctx.timer
      );
    await this.wavesApiDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const ctxWithConnection = { ...ctx, connection };
        await this.assertWaveExistsForAuthenticatedUser(
          waveId,
          ctxWithConnection,
          eligibleGroups
        );
        await this.wavesApiDb.insertPin(
          { waveId, profileId, eligibleGroups },
          ctxWithConnection
        );
        await this.metricsRecorder.recordActiveIdentity(
          { identityId: profileId },
          ctxWithConnection
        );
      },
      { isolationLevel: 'READ COMMITTED' }
    );
  }

  async unPinWave({ waveId }: { waveId: string }, ctx: RequestContext) {
    await this.wavesApiDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const ctxWithConnection = {
          ...ctx,
          connection
        };
        await this.assertWaveExistsForAuthenticatedUser(
          waveId,
          ctxWithConnection
        );
        const actingAsId = ctx.authenticationContext?.getActingAsId();
        await this.wavesApiDb.deletePin(
          { waveId, profileId: actingAsId! },
          ctxWithConnection
        );
        if (actingAsId) {
          await this.metricsRecorder.recordActiveIdentity(
            { identityId: actingAsId },
            ctxWithConnection
          );
        }
      }
    );
  }

  async muteWave({ waveId }: { waveId: string }, ctx: RequestContext) {
    let readerId: string | null = null;
    let isDirectMessage = false;
    await this.wavesApiDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const ctxWithConnection = { ...ctx, connection };
        const wave = await this.assertWaveExistsForAuthenticatedUser(
          waveId,
          ctxWithConnection
        );
        isDirectMessage = wave.is_direct_message === true;
        const actingAsId = ctx.authenticationContext?.getActingAsId();
        if (!actingAsId) {
          throw new ForbiddenException(`Please create a profile first`);
        }
        readerId = actingAsId;
        await this.wavesApiDb.setWaveMuted(
          {
            waveId,
            readerId: actingAsId,
            muted: true
          },
          ctxWithConnection
        );
        if (actingAsId) {
          await this.metricsRecorder.recordActiveIdentity(
            { identityId: actingAsId },
            ctxWithConnection
          );
        }
      }
    );
    if (readerId) {
      await invalidateWaveUnreadCacheForReaderWave({
        identityId: readerId,
        waveId
      });
      if (isDirectMessage) {
        await this.broadcastDmUnreadState(readerId, waveId, ctx);
      }
    }
  }

  async unmuteWave({ waveId }: { waveId: string }, ctx: RequestContext) {
    let readerId: string | null = null;
    let isDirectMessage = false;
    await this.wavesApiDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const ctxWithConnection = { ...ctx, connection };
        const wave = await this.assertWaveExistsForAuthenticatedUser(
          waveId,
          ctxWithConnection
        );
        isDirectMessage = wave.is_direct_message === true;
        const actingAsId = ctx.authenticationContext?.getActingAsId();
        if (!actingAsId) {
          throw new ForbiddenException(`Please create a profile first`);
        }
        readerId = actingAsId;
        await this.wavesApiDb.setWaveMuted(
          {
            waveId,
            readerId: actingAsId,
            muted: false
          },
          ctxWithConnection
        );
        if (actingAsId) {
          await this.metricsRecorder.recordActiveIdentity(
            { identityId: actingAsId },
            ctxWithConnection
          );
        }
      }
    );
    if (readerId) {
      await invalidateWaveUnreadCacheForReaderWave({
        identityId: readerId,
        waveId
      });
      if (isDirectMessage) {
        await this.broadcastDmUnreadState(readerId, waveId, ctx);
      }
    }
  }

  private async broadcastDmUnreadState(
    identityId: string,
    waveId: string,
    ctx: RequestContext
  ): Promise<void> {
    await this.broadcastDmUnreadStates([identityId], waveId, ctx);
  }

  private async broadcastDmUnreadStates(
    identityIds: string[],
    waveId: string,
    ctx: RequestContext
  ): Promise<void> {
    if (!identityIds.length) {
      return;
    }
    try {
      const recipients =
        await this.wsListenersNotifier.findConnectedNotificationRecipients(
          identityIds
        );
      const connectedIdentityIds = Array.from(
        new Set(recipients.map((recipient) => recipient.identityId))
      );
      if (!connectedIdentityIds.length) {
        return;
      }
      const states =
        await this.wavesApiDb.findDmUnreadConversationStatesForIdentities(
          { identityIds: connectedIdentityIds, waveIds: [waveId] },
          ctx,
          DbPoolName.WRITE
        );
      await this.wsListenersNotifier.notifyAboutDmUnreadStateChanged(
        states,
        recipients
      );
    } catch (error) {
      this.logger.error(
        `Failed to broadcast DM unread state for wave ${waveId}`,
        error
      );
    }
  }

  private async assertWaveExistsForAuthenticatedUser(
    waveId: string,
    ctx: RequestContext,
    eligibleGroups?: string[]
  ): Promise<WaveEntity> {
    const waveEntity = await this.wavesApiDb.findWaveById(
      waveId,
      ctx.connection
    );
    if (!waveEntity) {
      throw new NotFoundException(`Wave ${waveId} not found.`);
    }
    const actingAsId = ctx.authenticationContext?.getActingAsId();
    if (!actingAsId) {
      throw new ForbiddenException(`User must be authenticated`);
    }
    const groupsUserIsEligibleFor =
      eligibleGroups ??
      (await this.userGroupsService.getGroupsUserIsEligibleFor(
        actingAsId,
        ctx.timer
      ));
    await assertWaveAndParentVisibleOrThrow({
      wave: waveEntity,
      groupsUserIsEligibleFor,
      message: `Wave ${waveId} not found.`,
      wavesApiDb: this.wavesApiDb,
      ctx
    });
    return waveEntity;
  }
}

export interface WavesOverviewParams {
  limit: number;
  offset: number;
  type: ApiWavesOverviewType;
  only_waves_followed_by_authenticated_user: boolean;
  direct_message?: boolean;
  pinned: ApiWavesPinFilter | null;
}

export interface RankedWavesOverviewParams {
  exclude_followed: boolean;
}

export interface FavouriteWavesOfIdentityParams {
  identityKey: string;
  limit: number;
  offset: number;
}

export const waveApiService = new WaveApiService(
  wavesApiDb,
  userGroupsService,
  wavesMappers,
  activityRecorder,
  identitySubscriptionsDb,
  createOrUpdateDrop,
  dropsMappers,
  dropVotingService,
  reactionsService,
  userNotifier,
  identityFetcher,
  metricsRecorder,
  curationsDb,
  dropsDb,
  waveGroupNotificationSubscriptionsDb
);
