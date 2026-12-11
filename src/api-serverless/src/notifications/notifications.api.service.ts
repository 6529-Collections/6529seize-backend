import { Logger } from '@/logging';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { anonymousNotificationProfiles } from '@/api/notifications/notifications-competition-anonymity';
import { ratingProxyVisibility } from '@/api/notifications/rating-proxy-visibility';
import { ApiVotingCreditReleaseReason } from '@/api/generated/models/ApiVotingCreditReleaseReason';
import { requestDeviceBadgeRefresh } from '@/api/push-notifications/push-notifications.service';
import { assertUnreachable } from '../../../assertions';
import { AuthenticationContext } from '../../../auth-context';
import { collections } from '../../../collections';
import { IdentityNotificationCause } from '../../../entities/IIdentityNotification';
import { enums } from '../../../enums';
import {
  identityNotificationsDb,
  IdentityNotificationsDb
} from '../../../notifications/identity-notifications.db';
import {
  VotingCreditsReturnedNotificationData,
  UserNotification
} from '../../../notifications/user-notification.types';
import {
  userNotificationReader,
  UserNotificationsReader
} from '../../../notifications/user-notifications.reader';
import { RequestContext } from '../../../request.context';
import { Time } from '../../../time';
import { ApiDropV2 } from '@/api/generated/models/ApiDropV2';
import { ApiIdentityOverview } from '@/api/generated/models/ApiIdentityOverview';
import { ApiNotificationAdditionalContextV2 } from '@/api/generated/models/ApiNotificationAdditionalContextV2';
import { ApiNotificationV2 } from '@/api/generated/models/ApiNotificationV2';
import { ApiNotificationsResponseV2 } from '@/api/generated/models/ApiNotificationsResponseV2';
import { ApiNotificationsUnreadCountV2 } from '@/api/generated/models/ApiNotificationsUnreadCountV2';
import { ApiSubscriptionCoverageStatus } from '@/api/generated/models/ApiSubscriptionCoverageStatus';
import { ApiWaveOverview } from '@/api/generated/models/ApiWaveOverview';
import {
  DropReactionProfileRow,
  reactionsDb as defaultReactionsDb,
  ReactionsDb
} from '@/api/drops/reactions.db';
import {
  apiWaveOverviewMapper as defaultApiWaveOverviewMapper,
  ApiWaveOverviewMapper
} from '@/api/waves/api-wave-overview.mapper';
import { invalidateWaveUnreadCacheForReaderWave } from '@/api/waves/wave-unread-cache';
import {
  userGroupsService,
  UserGroupsService
} from '../community-members/user-groups.service';
import { DropsApiService, dropsService } from '../drops/drops.api.service';
import { ApiDrop } from '../generated/models/ApiDrop';
import { ApiDmUnreadConversationState } from '../generated/models/ApiDmUnreadConversationState';
import { ApiDropGroupMention } from '../generated/models/ApiDropGroupMention';
import { ApiNotification } from '../generated/models/ApiNotification';
import { ApiNotificationCause } from '../generated/models/ApiNotificationCause';
import { ApiNotificationsResponse } from '../generated/models/ApiNotificationsResponse';
import { ApiProfileMin } from '../generated/models/ApiProfileMin';
import { ApiUpdateWaveNotificationPreferencesRequest } from '../generated/models/ApiUpdateWaveNotificationPreferencesRequest';
import { ApiWaveNotificationPreferences } from '../generated/models/ApiWaveNotificationPreferences';
import {
  identityFetcher,
  IdentityFetcher,
  NOT_FOUND_PRIMARY_ADDRESS
} from '../identities/identity.fetcher';
import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '../identity-subscriptions/identity-subscriptions.db';
import { wavesApiDb, WavesApiDb } from '../waves/waves.api.db';
import { DropGroupMention } from '@/entities/IWaveGroupNotificationSubscription';
import {
  waveGroupNotificationSubscriptionsDb,
  WaveGroupNotificationSubscriptionsDb
} from '@/notifications/wave-group-notification-subscriptions.db';
import {
  wsListenersNotifier as defaultWsListenersNotifier,
  WsListenersNotifier
} from '@/api/ws/ws-listeners-notifier';
import { DbPoolName } from '@/db-query.options';
import { assertWaveAndParentVisibleToProfileOrThrow } from '@/api/waves/wave-access.helpers';
import {
  isReadStateSyncEnabled,
  readStateNotifier as defaultReadStateNotifier,
  ReadStateNotifier
} from '@/api/notifications/read-state-sync';

interface DropReactedNotificationAdditionalContextV2 {
  reaction: string;
  reactors: Array<{
    handle?: string;
    pfp?: string;
    subscribed: boolean;
  }>;
}

type IdentityRepNotification = Extract<
  UserNotification,
  { cause: IdentityNotificationCause.IDENTITY_REP }
>;
type IdentityNicNotification = Extract<
  UserNotification,
  { cause: IdentityNotificationCause.IDENTITY_NIC }
>;
type DropVotedNotification = Extract<
  UserNotification,
  { cause: IdentityNotificationCause.DROP_VOTED }
>;
type DropPollVotedNotification = Extract<
  UserNotification,
  { cause: IdentityNotificationCause.DROP_POLL_VOTED }
>;

export class NotificationsApiService {
  private readonly logger = Logger.get(this.constructor.name);
  constructor(
    private readonly notificationsReader: UserNotificationsReader,
    private readonly userGroupsService: UserGroupsService,
    private readonly identityFetcher: IdentityFetcher,
    private readonly dropsService: DropsApiService,
    private readonly identityNotificationsDb: IdentityNotificationsDb,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly wavesApiDb: WavesApiDb,
    private readonly waveGroupNotificationSubscriptionsDb: WaveGroupNotificationSubscriptionsDb,
    private readonly reactionsDb: ReactionsDb = defaultReactionsDb,
    private readonly apiWaveOverviewMapper: ApiWaveOverviewMapper = defaultApiWaveOverviewMapper,
    private readonly wsListenersNotifier: WsListenersNotifier = defaultWsListenersNotifier,
    private readonly readStateNotifier: Pick<
      ReadStateNotifier,
      'notify'
    > = defaultReadStateNotifier
  ) {}

  public async markNotificationAsRead(param: {
    id: number;
    identity_id: string;
  }) {
    await this.identityNotificationsDb.updateNotificationReadAt({
      ...param,
      readAt: Time.currentMillis()
    });
    await requestDeviceBadgeRefresh(param.identity_id);
    await this.wsListenersNotifier.notifyAboutIdentityNotificationsChanged([
      param.identity_id
    ]);
  }

  public async markAllNotificationsAsRead(
    identityId: string,
    ctx: RequestContext
  ): Promise<void> {
    ctx.timer?.start(`${this.constructor.name}->markAllNotificationsAsRead`);
    await this.identityNotificationsDb.markAllNotificationsAsRead(
      identityId,
      ctx
    );
    await requestDeviceBadgeRefresh(identityId);
    await this.wsListenersNotifier.notifyAboutIdentityNotificationsChanged([
      identityId
    ]);
    ctx.timer?.stop(`${this.constructor.name}->markAllNotificationsAsRead`);
  }

  public async markWaveNotificationsAsRead(
    waveId: string,
    identityId: string,
    ctx: RequestContext,
    readThroughSerialNo?: number,
    requestDmUnreadState = false
  ): Promise<ApiDmUnreadConversationState | null> {
    if (isReadStateSyncEnabled()) {
      return this.syncWaveReadState(
        waveId,
        identityId,
        ctx,
        readThroughSerialNo,
        requestDmUnreadState
      );
    }
    return this.markWaveNotificationsAsReadLegacy(
      waveId,
      identityId,
      ctx,
      readThroughSerialNo,
      requestDmUnreadState
    );
  }

  /**
   * Read-state sync (waves plan 1.7, behind WS_READ_STATE_SYNC). A read is
   * one idempotent watermark write, and every side effect happens only when
   * something changed:
   * - the badge refresh and IDENTITY_NOTIFICATIONS_CHANGED only when unread
   *   notifications were marked read (the badge counts only those);
   * - the unread cache, DM_UNREAD_STATE_CHANGED and READ_STATE only when the
   *   watermark moved. READ_STATE reaches the reader's other devices.
   */
  private async syncWaveReadState(
    waveId: string,
    identityId: string,
    ctx: RequestContext,
    readThroughSerialNo: number | undefined,
    requestDmUnreadState: boolean
  ): Promise<ApiDmUnreadConversationState | null> {
    const timerLabel = `${this.constructor.name}->syncWaveReadState`;
    ctx.timer?.start(timerLabel);
    try {
      const visible = await assertWaveAndParentVisibleToProfileOrThrow({
        wave: await this.wavesApiDb.findById(
          waveId,
          ctx.connection,
          DbPoolName.WRITE
        ),
        profileId: identityId,
        userGroupsService: this.userGroupsService,
        message: `Wave ${waveId} not found.`,
        wavesApiDb: this.wavesApiDb,
        ctx
      });
      const isDirectMessage = visible.wave.is_direct_message === true;
      const groupsUserIsEligibleFor = isDirectMessage
        ? (visible.groupsUserIsEligibleFor ??
          (await this.userGroupsService.getGroupsUserIsEligibleFor(
            identityId,
            ctx.timer
          )))
        : undefined;
      const notificationsMarked =
        await this.identityNotificationsDb.markUnreadWaveNotificationsAsRead(
          waveId,
          identityId,
          ctx
        );
      const readState = isDirectMessage
        ? await this.wavesApiDb.advanceDirectMessageReadWatermark(
            { waveId, readerId: identityId, readThroughSerialNo },
            ctx
          )
        : await this.wavesApiDb.advanceWaveReadWatermark(
            { waveId, readerId: identityId },
            ctx
          );
      if (notificationsMarked > 0) {
        await requestDeviceBadgeRefresh(identityId);
      }
      if (readState.changed) {
        await invalidateWaveUnreadCacheForReaderWave({ identityId, waveId });
      }
      const recipients =
        notificationsMarked > 0 || readState.changed
          ? await this.wsListenersNotifier.findConnectedNotificationRecipients([
              identityId
            ])
          : [];
      const dmUnreadState =
        isDirectMessage &&
        (requestDmUnreadState || (readState.changed && recipients.length > 0))
          ? ((
              await this.wavesApiDb.findDmUnreadConversationStates(
                {
                  identityId,
                  eligibleGroups: groupsUserIsEligibleFor,
                  waveIds: [waveId]
                },
                ctx,
                DbPoolName.WRITE
              )
            )[0] ?? null)
          : null;
      if (readState.changed && recipients.length) {
        if (dmUnreadState) {
          await this.wsListenersNotifier.notifyAboutDmUnreadStateChanged(
            [dmUnreadState],
            recipients
          );
        }
        if (readState.watermark) {
          await this.readStateNotifier.notify(
            {
              profile_id: identityId,
              wave_id: waveId,
              ...readState.watermark
            },
            recipients
          );
        }
      }
      if (notificationsMarked > 0) {
        await this.wsListenersNotifier.notifyAboutIdentityNotificationsChanged([
          identityId
        ]);
      }
      return requestDmUnreadState ? dmUnreadState : null;
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  private async markWaveNotificationsAsReadLegacy(
    waveId: string,
    identityId: string,
    ctx: RequestContext,
    readThroughSerialNo?: number,
    requestDmUnreadState = false
  ): Promise<ApiDmUnreadConversationState | null> {
    ctx.timer?.start(`${this.constructor.name}->markWaveNotificationsAsRead`);
    const { wave, groupsUserIsEligibleFor } =
      await assertWaveAndParentVisibleToProfileOrThrow({
        wave: await this.wavesApiDb.findById(
          waveId,
          ctx.connection,
          DbPoolName.WRITE
        ),
        profileId: identityId,
        userGroupsService: this.userGroupsService,
        message: `Wave ${waveId} not found.`,
        wavesApiDb: this.wavesApiDb,
        ctx
      });
    const markedNotifications =
      await this.identityNotificationsDb.markWaveNotificationsAsRead(
        waveId,
        identityId,
        ctx
      );
    if (wave?.is_direct_message) {
      await this.wavesApiDb.markDirectMessageReadThroughSerial(
        { waveId, readerId: identityId, readThroughSerialNo },
        ctx
      );
    } else {
      await this.wavesApiDb.updateWaveReaderMetricLatestReadTimestamp(
        waveId,
        identityId,
        ctx
      );
    }
    await requestDeviceBadgeRefresh(identityId);
    await invalidateWaveUnreadCacheForReaderWave({
      identityId,
      waveId
    });
    const dmRecipients = wave?.is_direct_message
      ? await this.wsListenersNotifier.findConnectedNotificationRecipients([
          identityId
        ])
      : [];
    const shouldLoadDmUnreadState =
      wave?.is_direct_message === true &&
      (requestDmUnreadState || dmRecipients.length > 0);
    const dmUnreadState = shouldLoadDmUnreadState
      ? ((
          await this.wavesApiDb.findDmUnreadConversationStates(
            {
              identityId,
              eligibleGroups: groupsUserIsEligibleFor,
              waveIds: [waveId]
            },
            ctx,
            DbPoolName.WRITE
          )
        )[0] ?? null)
      : null;
    if (dmUnreadState && dmRecipients.length) {
      await this.wsListenersNotifier.notifyAboutDmUnreadStateChanged(
        [dmUnreadState],
        dmRecipients
      );
    }
    // Every socket of the profile (and its connected-account subscribers)
    // refetches the notification count on this frame. Most open-wave reads
    // mark nothing, so only send it when a notification actually changed.
    if (markedNotifications > 0) {
      await this.wsListenersNotifier.notifyAboutIdentityNotificationsChanged([
        identityId
      ]);
    }
    ctx.timer?.stop(`${this.constructor.name}->markWaveNotificationsAsRead`);
    return requestDmUnreadState ? dmUnreadState : null;
  }

  public async getNotifications(
    param: {
      id_less_than: number | null;
      limit: number;
      cause: string | null;
      cause_exclude: string | null;
      unread_only: boolean;
    },
    authenticationContext: AuthenticationContext
  ): Promise<ApiNotificationsResponse> {
    const eligible_group_ids =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        authenticationContext.getActingAsId()
      );
    const notifications =
      await this.notificationsReader.getNotificationsForIdentity({
        ...param,
        include_competitions: false,
        identity_id: authenticationContext.getActingAsId()!,
        eligible_group_ids
      });
    const apiNotifications = await this.mapToApiNotifications(
      notifications.notifications,
      authenticationContext.getActingAsId()!,
      authenticationContext
    );
    return {
      notifications: apiNotifications,
      unread_count: notifications.total_unread
    };
  }

  public async getNotificationsV2(
    param: {
      id_less_than: number | null;
      limit: number;
      cause: string | null;
      cause_exclude: string | null;
      unread_only: boolean;
      include_competitions?: boolean;
    },
    authenticationContext: AuthenticationContext,
    ctx: RequestContext
  ): Promise<ApiNotificationsResponseV2> {
    const requestContext = { ...ctx, authenticationContext };
    const eligible_group_ids =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        authenticationContext.getActingAsId(),
        requestContext.timer
      );
    const notifications =
      await this.notificationsReader.getNotificationsForIdentity({
        ...param,
        identity_id: authenticationContext.getActingAsId()!,
        eligible_group_ids
      });
    const apiNotifications = await this.mapToApiNotificationsV2(
      notifications.notifications,
      authenticationContext.getActingAsId()!,
      eligible_group_ids,
      requestContext
    );
    return {
      notifications: apiNotifications,
      unread_count: notifications.total_unread
    };
  }

  public async getUnreadNotificationsCountV2(
    param: { include_competitions?: boolean },
    authenticationContext: AuthenticationContext,
    ctx: RequestContext
  ): Promise<ApiNotificationsUnreadCountV2> {
    const identityId = authenticationContext.getActingAsId()!;
    const eligible_group_ids =
      await this.userGroupsService.getGroupsUserIsEligibleFor(
        identityId,
        ctx.timer
      );
    return {
      unread_count: await this.notificationsReader.countUnreadForIdentity({
        identity_id: identityId,
        eligible_group_ids,
        include_competitions: param.include_competitions
      })
    };
  }

  private async mapToApiNotificationsV2(
    notifications: UserNotification[],
    recipientId: string,
    eligibleGroupIds: string[],
    ctx: RequestContext
  ): Promise<ApiNotificationV2[]> {
    const { profileIds, dropIds } = this.getAllRelatedIds(notifications);
    const waveIds = this.getAllRelatedWaveIds(notifications);
    const reactionRowsByDropId = await this.getReactionRowsByDropId(
      notifications,
      ctx
    );
    const reactorProfileIds =
      this.getAllReactorProfileIds(reactionRowsByDropId);
    const [drops, profiles, waves, hiddenDropIds, hiddenProxyIds] =
      await Promise.all([
        this.dropsService.findDropsV2ByIds(dropIds, ctx),
        this.identityFetcher.getApiIdentityOverviewsByIds(
          collections.distinct([...profileIds, ...reactorProfileIds]),
          ctx
        ),
        this.findRelatedWaveOverviews(waveIds, eligibleGroupIds, ctx),
        competitionAnonymityService.hiddenDropIds(dropIds, ctx),
        this.findHiddenRatingProxyIds(recipientId, notifications)
      ]);
    return this.withoutHiddenProxies(notifications, hiddenProxyIds)
      .filter((notification) => this.hasAllRelatedDropsV2(notification, drops))
      .filter((notification) => this.hasKnownCreditReturnReason(notification))
      .map((notification) =>
        this.mapToApiNotificationV2({
          notification,
          drops,
          profiles: anonymousNotificationProfiles(
            notification,
            profiles,
            hiddenDropIds
          ),
          waves,
          reactionRowsByDropId
        })
      );
  }

  private async findRelatedWaveOverviews(
    waveIds: string[],
    eligibleGroupIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, ApiWaveOverview>> {
    if (!waveIds.length) {
      return {};
    }
    const waveEntities = await this.wavesApiDb.findWavesByIds(
      waveIds,
      eligibleGroupIds,
      ctx.connection
    );
    return this.apiWaveOverviewMapper.mapWaves(waveEntities, ctx);
  }

  private async getReactionRowsByDropId(
    notifications: UserNotification[],
    ctx: RequestContext
  ): Promise<Map<string, DropReactionProfileRow[]>> {
    const dropIds = collections.distinct(
      notifications.flatMap((notification) =>
        notification.cause === IdentityNotificationCause.DROP_REACTED
          ? [notification.data.drop_id]
          : []
      )
    );
    if (!dropIds.length) {
      return new Map();
    }
    const viewerProfileId = ctx.authenticationContext?.getActingAsId() ?? null;
    const entries = await Promise.all(
      dropIds.map(async (dropId) => {
        const rows = await this.reactionsDb.getReactionProfilesByDropId(
          dropId,
          viewerProfileId,
          ctx
        );
        return [dropId, rows] as const;
      })
    );
    return new Map(entries);
  }

  private getAllReactorProfileIds(
    reactionRowsByDropId: Map<string, DropReactionProfileRow[]>
  ): string[] {
    return collections.distinct(
      Array.from(reactionRowsByDropId.values()).flatMap((rows) =>
        rows.map((row) => row.profile_id)
      )
    );
  }

  private async mapToApiNotifications(
    notifications: UserNotification[],
    recipientId: string,
    authenticationContext: AuthenticationContext
  ): Promise<ApiNotification[]> {
    const { profileIds, dropIds } = this.getAllRelatedIds(notifications);
    const [drops, profiles, hiddenDropIds, hiddenProxyIds] = await Promise.all([
      this.dropsService.findDropsByIds(dropIds, authenticationContext),
      this.identityFetcher.getOverviewsByIds(profileIds, {
        authenticationContext
      }),
      competitionAnonymityService.hiddenDropIds(dropIds, {
        authenticationContext
      }),
      this.findHiddenRatingProxyIds(recipientId, notifications)
    ]);
    return this.withoutHiddenProxies(notifications, hiddenProxyIds)
      .filter((notification) =>
        this.hasAllRelatedDropsV1({ notification, drops })
      )
      .filter((notification) => this.hasKnownCreditReturnReason(notification))
      .map((notification) =>
        this.mapToApiNotification({
          notification,
          drops,
          profiles: anonymousNotificationProfiles(
            notification,
            profiles,
            hiddenDropIds
          )
        })
      );
  }

  private hasAllRelatedDropsV1({
    notification,
    drops
  }: {
    notification: UserNotification;
    drops: Record<string, ApiDrop>;
  }): boolean {
    return this.getAllRelatedIds([notification]).dropIds.every(
      (dropId) => !!drops[dropId]
    );
  }

  /**
   * A returned-credit notice whose reason this build doesn't know (written by
   * a newer build, then rolled back) is left out instead of failing the whole
   * page, so a rollback never breaks a voter's notifications.
   */
  private hasKnownCreditReturnReason(notification: UserNotification): boolean {
    if (
      notification.cause !== IdentityNotificationCause.VOTING_CREDITS_RETURNED
    )
      return true;
    const known = (
      Object.values(ApiVotingCreditReleaseReason) as string[]
    ).includes(notification.data.reason);
    if (!known)
      this.logger.warn(
        'Skipping a returned-credit notice with an unknown reason',
        {
          notification_id: notification.id,
          reason: notification.data.reason
        }
      );
    return known;
  }

  private getVotingCreditsReturnedContext(
    data: VotingCreditsReturnedNotificationData
  ): ApiNotificationAdditionalContextV2 {
    return {
      ...data,
      reason: enums.resolveOrThrow(ApiVotingCreditReleaseReason, data.reason)
    };
  }

  private getAllRelatedIds(notifications: UserNotification[]): {
    profileIds: string[];
    dropIds: string[];
  } {
    const profileIds: string[] = [];
    const dropIds: string[] = [];
    for (const notification of notifications) {
      const notificationCause = notification.cause;
      switch (notificationCause) {
        case IdentityNotificationCause.IDENTITY_SUBSCRIBED: {
          const data = notification.data;
          profileIds.push(data.subscriber_id);
          break;
        }
        case IdentityNotificationCause.IDENTITY_MENTIONED: {
          const data = notification.data;
          profileIds.push(data.mentioner_identity_id);
          dropIds.push(data.drop_id);
          break;
        }
        case IdentityNotificationCause.IDENTITY_REP:
        case IdentityNotificationCause.IDENTITY_NIC: {
          const data = notification.data;
          profileIds.push(data.rater_id);
          if (data.proxy_id) profileIds.push(data.proxy_id);
          break;
        }
        case IdentityNotificationCause.DROP_VOTED: {
          const data = notification.data;
          profileIds.push(data.voter_id);
          dropIds.push(data.drop_id);
          break;
        }
        case IdentityNotificationCause.DROP_POLL_VOTED: {
          const data = notification.data;
          profileIds.push(data.voter_id);
          dropIds.push(data.drop_id);
          break;
        }
        case IdentityNotificationCause.DROP_REACTED: {
          const data = notification.data;
          profileIds.push(data.profile_id);
          dropIds.push(data.drop_id);
          break;
        }
        case IdentityNotificationCause.DROP_BOOSTED: {
          const data = notification.data;
          profileIds.push(data.booster_id);
          dropIds.push(data.drop_id);
          break;
        }
        case IdentityNotificationCause.DROP_QUOTED: {
          const data = notification.data;
          profileIds.push(data.quote_drop_author_id);
          dropIds.push(data.quoted_drop_id);
          dropIds.push(data.quote_drop_id);
          break;
        }
        case IdentityNotificationCause.DROP_REPLIED: {
          const data = notification.data;
          profileIds.push(data.reply_drop_author_id);
          dropIds.push(data.replied_drop_id);
          dropIds.push(data.reply_drop_id);
          break;
        }
        case IdentityNotificationCause.WAVE_CREATED: {
          const data = notification.data;
          profileIds.push(data.created_by);
          break;
        }
        case IdentityNotificationCause.ALL_DROPS:
        case IdentityNotificationCause.PRIORITY_ALERT: {
          const data = notification.data;
          profileIds.push(data.additional_identity_id);
          dropIds.push(data.drop_id);
          break;
        }
        case IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED: {
          profileIds.push(notification.data.artist_id);
          dropIds.push(notification.data.drop_id);
          break;
        }
        case IdentityNotificationCause.MEME_COLLABORATION: {
          if (notification.data.actor_id)
            profileIds.push(notification.data.actor_id);
          break;
        }
        case IdentityNotificationCause.E2EE_MESSAGE: {
          if (notification.data.sender_id)
            profileIds.push(notification.data.sender_id);
          break;
        }
        case IdentityNotificationCause.VOTING_CREDITS_RETURNED:
        case IdentityNotificationCause.COMPETITION_LIFECYCLE:
        case IdentityNotificationCause.SUBSCRIPTION_COVERAGE: {
          break;
        }
        default: {
          assertUnreachable(notificationCause);
        }
      }
    }
    return {
      profileIds: collections.distinct(profileIds),
      dropIds: collections.distinct(dropIds)
    };
  }

  private hasAllRelatedDropsV2(
    notification: UserNotification,
    drops: Record<string, ApiDropV2>
  ): boolean {
    return this.getRelatedDropIds(notification).every(
      (dropId) => drops[dropId]
    );
  }

  private getAllRelatedWaveIds(notifications: UserNotification[]): string[] {
    return collections.distinct(
      notifications.flatMap((notification) => {
        const waveId = this.getRelatedWaveId(notification);
        return waveId ? [waveId] : [];
      })
    );
  }

  private getRelatedWaveId(notification: UserNotification): string | null {
    const notificationCause = notification.cause;
    switch (notificationCause) {
      case IdentityNotificationCause.IDENTITY_SUBSCRIBED:
      case IdentityNotificationCause.IDENTITY_REP:
      case IdentityNotificationCause.IDENTITY_NIC:
      case IdentityNotificationCause.E2EE_MESSAGE:
      case IdentityNotificationCause.SUBSCRIPTION_COVERAGE: {
        return null;
      }
      case IdentityNotificationCause.IDENTITY_MENTIONED:
      case IdentityNotificationCause.DROP_VOTED:
      case IdentityNotificationCause.DROP_POLL_VOTED:
      case IdentityNotificationCause.DROP_REACTED:
      case IdentityNotificationCause.DROP_BOOSTED:
      case IdentityNotificationCause.DROP_QUOTED:
      case IdentityNotificationCause.DROP_REPLIED:
      case IdentityNotificationCause.MEME_COLLABORATION:
      case IdentityNotificationCause.VOTING_CREDITS_RETURNED:
      case IdentityNotificationCause.COMPETITION_LIFECYCLE:
      case IdentityNotificationCause.WAVE_CREATED:
      case IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED:
      case IdentityNotificationCause.ALL_DROPS:
      case IdentityNotificationCause.PRIORITY_ALERT: {
        return notification.data.wave_id;
      }
      default: {
        return assertUnreachable(notificationCause);
      }
    }
  }

  private getRelatedDropIds(notification: UserNotification): string[] {
    const notificationCause = notification.cause;
    switch (notificationCause) {
      case IdentityNotificationCause.IDENTITY_SUBSCRIBED:
      case IdentityNotificationCause.IDENTITY_REP:
      case IdentityNotificationCause.IDENTITY_NIC:
      case IdentityNotificationCause.MEME_COLLABORATION:
      case IdentityNotificationCause.VOTING_CREDITS_RETURNED:
      case IdentityNotificationCause.COMPETITION_LIFECYCLE:
      case IdentityNotificationCause.WAVE_CREATED:
      case IdentityNotificationCause.E2EE_MESSAGE:
      case IdentityNotificationCause.SUBSCRIPTION_COVERAGE: {
        return [];
      }
      case IdentityNotificationCause.IDENTITY_MENTIONED:
      case IdentityNotificationCause.DROP_VOTED:
      case IdentityNotificationCause.DROP_POLL_VOTED:
      case IdentityNotificationCause.DROP_REACTED:
      case IdentityNotificationCause.DROP_BOOSTED:
      case IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED:
      case IdentityNotificationCause.ALL_DROPS:
      case IdentityNotificationCause.PRIORITY_ALERT: {
        return [notification.data.drop_id];
      }
      case IdentityNotificationCause.DROP_QUOTED: {
        return [
          notification.data.quote_drop_id,
          notification.data.quoted_drop_id
        ];
      }
      case IdentityNotificationCause.DROP_REPLIED: {
        return [
          notification.data.replied_drop_id,
          notification.data.reply_drop_id
        ];
      }
      default: {
        return assertUnreachable(notificationCause);
      }
    }
  }

  private mapToApiNotificationV2({
    notification,
    drops,
    profiles,
    waves,
    reactionRowsByDropId
  }: {
    notification: UserNotification;
    drops: Record<string, ApiDropV2>;
    profiles: Record<string, ApiIdentityOverview>;
    waves: Record<string, ApiWaveOverview>;
    reactionRowsByDropId: Map<string, DropReactionProfileRow[]>;
  }): ApiNotificationV2 {
    const apiNotification = this.mapToApiNotificationV2WithoutRelatedWave({
      notification,
      drops,
      profiles,
      reactionRowsByDropId
    });
    return this.withRelatedWave({
      notification,
      apiNotification,
      waves
    });
  }

  private mapToApiNotificationV2WithoutRelatedWave({
    notification,
    drops,
    profiles,
    reactionRowsByDropId
  }: {
    notification: UserNotification;
    drops: Record<string, ApiDropV2>;
    profiles: Record<string, ApiIdentityOverview>;
    reactionRowsByDropId: Map<string, DropReactionProfileRow[]>;
  }): ApiNotificationV2 {
    const notificationCause = notification.cause;
    switch (notificationCause) {
      case IdentityNotificationCause.IDENTITY_SUBSCRIBED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.subscriber_id],
          related_drops: [],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.IDENTITY_MENTIONED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.mentioner_identity_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.IDENTITY_REP:
      case IdentityNotificationCause.IDENTITY_NIC:
        return this.mapIdentityRatingNotification(notification, profiles);
      case IdentityNotificationCause.DROP_VOTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.voter_id],
          related_drops: [drops[data.drop_id]],
          additional_context: this.getDropVotedAdditionalContext(data)
        };
      }
      case IdentityNotificationCause.DROP_POLL_VOTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.voter_id],
          related_drops: [drops[data.drop_id]],
          additional_context: this.getDropPollVotedAdditionalContext(data)
        };
      }
      case IdentityNotificationCause.DROP_REACTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.profile_id],
          related_drops: [drops[data.drop_id]],
          additional_context: this.getDropReactedAdditionalContextV2({
            dropId: data.drop_id,
            reaction: data.reaction,
            profiles,
            reactionRowsByDropId
          })
        };
      }
      case IdentityNotificationCause.DROP_BOOSTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.booster_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.DROP_QUOTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.quote_drop_author_id],
          related_drops: [
            drops[data.quote_drop_id],
            drops[data.quoted_drop_id]
          ],
          additional_context: {
            quote_drop_id: data.quote_drop_id,
            quote_drop_part: data.quote_drop_part,
            quoted_drop_id: data.quoted_drop_id,
            quoted_drop_part: data.quoted_drop_part
          }
        };
      }
      case IdentityNotificationCause.DROP_REPLIED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.reply_drop_author_id],
          related_drops: [
            drops[data.replied_drop_id],
            drops[data.reply_drop_id]
          ],
          additional_context: {
            reply_drop_id: data.reply_drop_id,
            replied_drop_id: data.replied_drop_id,
            replied_drop_part: data.replied_drop_part
          }
        };
      }
      case IdentityNotificationCause.WAVE_CREATED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.created_by],
          related_drops: [],
          additional_context: {
            wave_id: data.wave_id
          }
        };
      }
      case IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED:
        return this.mapArtistArtworkNotification(
          notification,
          profiles[notification.data.artist_id],
          drops[notification.data.drop_id]
        );
      case IdentityNotificationCause.ALL_DROPS: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.additional_identity_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {
            vote: data.vote
          }
        };
      }
      case IdentityNotificationCause.PRIORITY_ALERT: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.additional_identity_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.VOTING_CREDITS_RETURNED:
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: null,
          related_drops: [],
          additional_context: this.getVotingCreditsReturnedContext(
            notification.data
          )
        };
      case IdentityNotificationCause.MEME_COLLABORATION:
      case IdentityNotificationCause.COMPETITION_LIFECYCLE: {
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity:
            notification.cause === IdentityNotificationCause.MEME_COLLABORATION
              ? (profiles[notification.data.actor_id] ?? null)
              : null,
          related_drops: [],
          additional_context: { ...notification.data }
        };
      }
      case IdentityNotificationCause.E2EE_MESSAGE: {
        return this.mapEncryptedMessage(
          notification,
          profiles[notification.data.sender_id ?? ''] ?? null
        );
      }
      case IdentityNotificationCause.SUBSCRIPTION_COVERAGE: {
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: null,
          related_drops: [],
          additional_context: this.getSubscriptionCoverageAdditionalContext(
            notification.data
          )
        };
      }
      default: {
        return assertUnreachable(notificationCause);
      }
    }
  }

  private withRelatedWave({
    notification,
    apiNotification,
    waves
  }: {
    notification: UserNotification;
    apiNotification: ApiNotificationV2;
    waves: Record<string, ApiWaveOverview>;
  }): ApiNotificationV2 {
    const waveId = this.getRelatedWaveId(notification);
    if (!waveId) {
      return apiNotification;
    }
    const wave = waves[waveId];
    return wave ? { ...apiNotification, related_wave: wave } : apiNotification;
  }

  /** A REP or NIC rating's notification, the same in V1 and V2. */
  private mapIdentityRatingNotification<
    Profile extends ApiProfileMin | ApiIdentityOverview
  >(
    notification: IdentityRepNotification | IdentityNicNotification,
    profiles: Record<string, Profile>
  ) {
    return {
      id: notification.id,
      created_at: notification.created_at,
      read_at: notification.read_at,
      cause: enums.resolveOrThrow(ApiNotificationCause, notification.cause),
      related_identity: profiles[notification.data.rater_id],
      related_drops: [],
      additional_context:
        notification.cause === IdentityNotificationCause.IDENTITY_REP
          ? this.getIdentityRepAdditionalContext(notification.data, profiles)
          : this.getIdentityNicAdditionalContext(notification.data, profiles)
    };
  }

  private getIdentityRepAdditionalContext<
    Profile extends ApiProfileMin | ApiIdentityOverview
  >(data: IdentityRepNotification['data'], profiles: Record<string, Profile>) {
    return {
      amount: data.amount,
      rater_rating: data.rater_rating ?? undefined,
      total: data.total,
      category: data.category,
      ...this.getRatingProxyContext(data, profiles)
    };
  }

  /**
   * The page's proxies the recipient muted or blocked. When that can't be
   * read, every proxy on the page: a proxy is named only when we know the
   * recipient hasn't muted or blocked it.
   */
  private async findHiddenRatingProxyIds(
    recipientId: string,
    notifications: UserNotification[]
  ): Promise<Set<string>> {
    const proxyIds = this.getRatingProxyIds(notifications);
    return ratingProxyVisibility
      .hiddenProxyIds(recipientId, proxyIds)
      .catch((error: unknown) => {
        this.logger.warn(
          `[PROXY MUTES NOT READ] [RECIPIENT ${recipientId}] Leaving out ${proxyIds.length} proxies: ${error}`
        );
        return new Set(proxyIds);
      });
  }

  /** The proxies the page's REP and NIC notifications name. */
  private getRatingProxyIds(notifications: UserNotification[]): string[] {
    return collections.distinct(
      notifications.flatMap((notification) =>
        this.isRatingNotification(notification) && notification.data.proxy_id
          ? [notification.data.proxy_id]
          : []
      )
    );
  }

  /**
   * The notifications, where a rating set by a proxy the recipient muted or
   * blocked names no proxy. The rating still shows, by its rater.
   */
  private withoutHiddenProxies(
    notifications: UserNotification[],
    hiddenProxyIds: Set<string>
  ): UserNotification[] {
    if (!hiddenProxyIds.size) return notifications;
    return notifications.map((notification) =>
      this.isRatingNotification(notification) &&
      notification.data.proxy_id &&
      hiddenProxyIds.has(notification.data.proxy_id)
        ? this.withoutProxy(notification)
        : notification
    );
  }

  private withoutProxy<
    T extends IdentityRepNotification | IdentityNicNotification
  >(notification: T): T {
    return { ...notification, data: { ...notification.data, proxy_id: null } };
  }

  private isRatingNotification(
    notification: UserNotification
  ): notification is IdentityRepNotification | IdentityNicNotification {
    return (
      notification.cause === IdentityNotificationCause.IDENTITY_REP ||
      notification.cause === IdentityNotificationCause.IDENTITY_NIC
    );
  }

  /**
   * The identity that set a rating with the rater's proxy TDH, when the
   * notification names one and its profile was found: never the overview
   * of an id with no identity found.
   */
  private getRatingProxyContext<
    Profile extends ApiProfileMin | ApiIdentityOverview
  >(
    data: { readonly proxy_id?: string | null },
    profiles: Record<string, Profile>
  ): { proxy?: Profile } {
    const proxy = data.proxy_id ? profiles[data.proxy_id] : undefined;
    return proxy && proxy.primary_address !== NOT_FOUND_PRIMARY_ADDRESS
      ? { proxy }
      : {};
  }

  private mapArtistArtworkNotification<
    Profile extends ApiProfileMin | ApiIdentityOverview,
    Drop extends ApiDrop | ApiDropV2
  >(
    notification: Extract<
      UserNotification,
      { cause: IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED }
    >,
    artist: Profile,
    drop: Drop
  ) {
    return {
      id: notification.id,
      created_at: notification.created_at,
      read_at: notification.read_at,
      cause: ApiNotificationCause.ArtistArtworkSubmitted,
      related_identity: artist,
      related_drops: [drop],
      additional_context: { ...notification.data }
    };
  }

  private getIdentityNicAdditionalContext<
    Profile extends ApiProfileMin | ApiIdentityOverview
  >(data: IdentityNicNotification['data'], profiles: Record<string, Profile>) {
    return {
      amount: data.amount,
      rater_rating: data.rater_rating ?? undefined,
      total: data.total,
      ...this.getRatingProxyContext(data, profiles)
    };
  }

  private getDropVotedAdditionalContext(data: DropVotedNotification['data']) {
    return {
      vote: data.vote,
      vote_change: data.vote_change ?? undefined,
      total_vote: data.total_vote ?? undefined
    };
  }

  private getDropPollVotedAdditionalContext(
    data: DropPollVotedNotification['data']
  ) {
    return {
      poll_options: data.poll_options
    };
  }

  private getDropReactedAdditionalContextV2({
    dropId,
    reaction,
    profiles,
    reactionRowsByDropId
  }: {
    dropId: string;
    reaction: string;
    profiles: Record<string, ApiIdentityOverview>;
    reactionRowsByDropId: Map<string, DropReactionProfileRow[]>;
  }): DropReactedNotificationAdditionalContextV2 {
    const rows = reactionRowsByDropId.get(dropId) ?? [];
    const reactors = rows
      .filter((row) => row.reaction === reaction)
      .map((row) => profiles[row.profile_id])
      .filter((profile): profile is ApiIdentityOverview => !!profile)
      .map((profile) => ({
        handle: profile.handle,
        pfp: profile.pfp,
        subscribed: profile.context_profile_context?.subscribed ?? false
      }));
    return {
      reaction,
      reactors
    };
  }

  private mapEncryptedMessage<T extends ApiProfileMin | ApiIdentityOverview>(
    notification: Extract<
      UserNotification,
      { cause: IdentityNotificationCause.E2EE_MESSAGE }
    >,
    sender: T | null
  ) {
    return {
      id: notification.id,
      created_at: notification.created_at,
      read_at: notification.read_at,
      cause: ApiNotificationCause.E2EeMessage,
      related_identity: sender,
      related_drops: [],
      additional_context: {
        encrypted_group: notification.data.encrypted_group,
        ...(notification.data.encrypted_message_seq === undefined
          ? {}
          : { encrypted_message_seq: notification.data.encrypted_message_seq })
      }
    };
  }

  private mapToApiNotification({
    notification,
    drops,
    profiles
  }: {
    notification: UserNotification;
    drops: Record<string, ApiDrop>;
    profiles: Record<string, ApiProfileMin>;
  }): ApiNotification {
    const notificationCause = notification.cause;
    switch (notificationCause) {
      case IdentityNotificationCause.IDENTITY_SUBSCRIBED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.subscriber_id],
          related_drops: [],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.IDENTITY_MENTIONED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.mentioner_identity_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.IDENTITY_REP:
      case IdentityNotificationCause.IDENTITY_NIC:
        return this.mapIdentityRatingNotification(notification, profiles);
      case IdentityNotificationCause.DROP_VOTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.voter_id],
          related_drops: [drops[data.drop_id]],
          additional_context: this.getDropVotedAdditionalContext(data)
        };
      }
      case IdentityNotificationCause.DROP_POLL_VOTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.voter_id],
          related_drops: [drops[data.drop_id]],
          additional_context: this.getDropPollVotedAdditionalContext(data)
        };
      }
      case IdentityNotificationCause.DROP_REACTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.profile_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {
            reaction: data.reaction
          }
        };
      }
      case IdentityNotificationCause.DROP_BOOSTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.booster_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.DROP_QUOTED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.quote_drop_author_id],
          related_drops: [
            drops[data.quote_drop_id],
            drops[data.quoted_drop_id]
          ],
          additional_context: {
            quote_drop_id: data.quote_drop_id,
            quote_drop_part: data.quote_drop_part,
            quoted_drop_id: data.quoted_drop_id,
            quoted_drop_part: data.quoted_drop_part
          }
        };
      }
      case IdentityNotificationCause.DROP_REPLIED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.reply_drop_author_id],
          related_drops: [
            drops[data.replied_drop_id],
            drops[data.reply_drop_id]
          ],
          additional_context: {
            reply_drop_id: data.reply_drop_id,
            replied_drop_id: data.replied_drop_id,
            replied_drop_part: data.replied_drop_part
          }
        };
      }
      case IdentityNotificationCause.WAVE_CREATED: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.created_by],
          related_drops: [],
          additional_context: {
            wave_id: data.wave_id
          }
        };
      }
      case IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED:
        return this.mapArtistArtworkNotification(
          notification,
          profiles[notification.data.artist_id],
          drops[notification.data.drop_id]
        );
      case IdentityNotificationCause.ALL_DROPS: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.additional_identity_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {
            vote: data.vote
          }
        };
      }
      case IdentityNotificationCause.PRIORITY_ALERT: {
        const data = notification.data;
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: profiles[data.additional_identity_id],
          related_drops: [drops[data.drop_id]],
          additional_context: {}
        };
      }
      case IdentityNotificationCause.VOTING_CREDITS_RETURNED:
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: null,
          related_drops: [],
          additional_context: this.getVotingCreditsReturnedContext(
            notification.data
          )
        };
      case IdentityNotificationCause.MEME_COLLABORATION:
      case IdentityNotificationCause.COMPETITION_LIFECYCLE: {
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity:
            notification.cause === IdentityNotificationCause.MEME_COLLABORATION
              ? (profiles[notification.data.actor_id] ?? null)
              : null,
          related_drops: [],
          additional_context: { ...notification.data }
        };
      }
      case IdentityNotificationCause.E2EE_MESSAGE: {
        return this.mapEncryptedMessage(
          notification,
          profiles[notification.data.sender_id ?? ''] ?? null
        );
      }
      case IdentityNotificationCause.SUBSCRIPTION_COVERAGE: {
        return {
          id: notification.id,
          created_at: notification.created_at,
          read_at: notification.read_at,
          cause: enums.resolveOrThrow(ApiNotificationCause, notificationCause),
          related_identity: null,
          related_drops: [],
          additional_context: this.getSubscriptionCoverageAdditionalContext(
            notification.data
          )
        };
      }
      default: {
        return assertUnreachable(notificationCause);
      }
    }
  }

  private getSubscriptionCoverageAdditionalContext(
    data: Extract<
      UserNotification,
      { cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE }
    >['data']
  ): ApiNotificationAdditionalContextV2 {
    return {
      ...data,
      status: enums.resolveOrThrow(ApiSubscriptionCoverageStatus, data.status),
      funded_through: data.funded_through
        ? {
            ...data.funded_through,
            mint_at: new Date(data.funded_through.mint_at)
          }
        : null,
      next_unfunded: data.next_unfunded
        ? {
            ...data.next_unfunded,
            mint_at: new Date(data.next_unfunded.mint_at)
          }
        : null,
      top_up_deadline: data.top_up_deadline
        ? new Date(data.top_up_deadline)
        : null
    };
  }

  public async getWaveSubscription(
    identityId: string,
    waveId: string
  ): Promise<ApiWaveNotificationPreferences> {
    const [subscriptionState, enabledGroups] = await Promise.all([
      this.identitySubscriptionsDb.getWaveSubscriptionState(identityId, waveId),
      this.waveGroupNotificationSubscriptionsDb.getEnabledGroups(
        identityId,
        waveId
      )
    ]);
    return {
      subscribed: subscriptionState.subscribed_to_all_drops,
      enabled_group_notifications: enabledGroups.map((group) =>
        enums.resolveOrThrow(ApiDropGroupMention, group)
      )
    };
  }

  public async updateWaveSubscription(
    identityId: string,
    waveId: string,
    request: ApiUpdateWaveNotificationPreferencesRequest
  ): Promise<ApiWaveNotificationPreferences> {
    const normalizedRequest =
      request.subscribed === undefined &&
      request.enabled_group_notifications === undefined
        ? { ...request, subscribed: true }
        : request;
    const mentionedGroups = (
      normalizedRequest.enabled_group_notifications ?? []
    ).map((group) => enums.resolveOrThrow(DropGroupMention, group));
    return this.identitySubscriptionsDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const [subscriptionState, existingEnabledGroups] = await Promise.all([
          this.identitySubscriptionsDb.getWaveSubscriptionState(
            identityId,
            waveId,
            connection
          ),
          this.waveGroupNotificationSubscriptionsDb.getEnabledGroups(
            identityId,
            waveId,
            connection
          )
        ]);

        if (
          normalizedRequest.subscribed === true &&
          subscriptionState.is_following &&
          !subscriptionState.subscribed_to_all_drops
        ) {
          await this.identitySubscriptionsDb.subscribeToAllDrops(
            identityId,
            waveId,
            connection
          );
        }

        if (normalizedRequest.subscribed === false) {
          await this.identitySubscriptionsDb.unsubscribeFromAllDrops(
            identityId,
            waveId,
            connection
          );
        }

        if (
          normalizedRequest.enabled_group_notifications !== undefined &&
          subscriptionState.is_following
        ) {
          await this.waveGroupNotificationSubscriptionsDb.replaceEnabledGroups(
            {
              identityId,
              waveId,
              mentionedGroups
            },
            connection
          );
        }

        const nextSubscribed =
          normalizedRequest.subscribed === true
            ? subscriptionState.is_following
              ? true
              : subscriptionState.subscribed_to_all_drops
            : normalizedRequest.subscribed === false
              ? false
              : subscriptionState.subscribed_to_all_drops;

        return {
          subscribed: nextSubscribed,
          enabled_group_notifications:
            (normalizedRequest.enabled_group_notifications !== undefined &&
            subscriptionState.is_following
              ? mentionedGroups
              : existingEnabledGroups
            ).map((group) => enums.resolveOrThrow(ApiDropGroupMention, group))
        };
      }
    );
  }

  public async clearWaveSubscription(
    identityId: string,
    waveId: string
  ): Promise<ApiWaveNotificationPreferences> {
    return this.updateWaveSubscription(identityId, waveId, {
      subscribed: false,
      enabled_group_notifications: []
    });
  }
}

export const notificationsApiService = new NotificationsApiService(
  userNotificationReader,
  userGroupsService,
  identityFetcher,
  dropsService,
  identityNotificationsDb,
  identitySubscriptionsDb,
  wavesApiDb,
  waveGroupNotificationSubscriptionsDb
);
