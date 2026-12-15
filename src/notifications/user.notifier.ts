import { inSequence } from '@/db/in-sequence';
import { IdentityNotificationCause } from '../entities/IIdentityNotification';
import { Logger } from '../logging';
import { RequestContext } from '../request.context';
import { ConnectionWrapper } from '../sql-executor';
import { Timer } from '../time';
import {
  identityNotificationsDb,
  IdentityNotificationsDb,
  notificationDropIdsFit,
  notificationLeftOutMessage
} from './identity-notifications.db';
import type { NewIdentityNotification } from './identity-notifications.db';
import {
  ArtistArtworkNotificationData,
  DropBoostNotificationData,
  DropPollVoteNotificationData,
  DropQuoteNotificationData,
  DropReactionNotificationData,
  DropReplyNotificationData,
  DropVoteNotificationData,
  IdentityMentionNotificationData,
  IdentityNicNotificationData,
  IdentityRepNotificationData,
  IdentitySubscriptionNotificationData,
  SubscriptionCoverageNotificationData,
  MemeCollaborationNotificationData,
  CompetitionLifecycleNotificationData,
  VotingCreditsReturnedNotificationData
} from './user-notification.types';

export class UserNotifier {
  private readonly logger = Logger.get(UserNotifier.name);

  constructor(
    private readonly identityNotificationsDb: IdentityNotificationsDb
  ) {}

  public async notifyOfArtistArtwork(
    recipientId: string,
    data: ArtistArtworkNotificationData,
    visibilityGroupId: string | null,
    ctx: RequestContext
  ): Promise<number[]> {
    if (!ctx.connection)
      throw new Error('Artwork alerts require an event effect transaction');
    return this.identityNotificationsDb.insertManyNotifications(
      [
        {
          identity_id: recipientId,
          additional_identity_id: data.artist_id,
          related_drop_id: data.drop_id,
          related_drop_part_no: 1,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          cause: IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED,
          additional_data: { ...data },
          wave_id: data.wave_id,
          visibility_group_id: visibilityGroupId
        }
      ],
      ctx.connection
    );
  }

  public async notifyOfMemeCollaboration(
    recipientId: string,
    data: MemeCollaborationNotificationData,
    visibilityGroupId: string | null,
    ctx: RequestContext
  ): Promise<number[]> {
    return this.notifyOfMemeCollaborations(
      [{ recipientId, data }],
      visibilityGroupId,
      ctx
    );
  }

  public async notifyOfMemeCollaborations(
    notifications: readonly {
      recipientId: string;
      data: MemeCollaborationNotificationData;
    }[],
    visibilityGroupId: string | null,
    ctx: RequestContext
  ): Promise<number[]> {
    return this.identityNotificationsDb.insertManyNotifications(
      notifications.map(({ recipientId, data }) => ({
        identity_id: recipientId,
        additional_identity_id: data.actor_id,
        related_drop_id: data.drop_id,
        related_drop_part_no: 1,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        cause: IdentityNotificationCause.MEME_COLLABORATION,
        additional_data: { ...data },
        wave_id: data.wave_id,
        visibility_group_id: visibilityGroupId
      })),
      ctx.connection
    );
  }

  public async notifyOfVotingCreditReturns(
    notifications: readonly {
      recipientId: string;
      data: VotingCreditsReturnedNotificationData;
    }[],
    visibilityGroupId: string | null,
    ctx: RequestContext
  ): Promise<number[]> {
    if (!ctx.connection)
      throw new Error('Credit return notifications require a transaction');
    return this.identityNotificationsDb.insertManyNotifications(
      notifications.map(({ recipientId, data }) => ({
        identity_id: recipientId,
        additional_identity_id: null,
        related_drop_id: null,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        cause: IdentityNotificationCause.VOTING_CREDITS_RETURNED,
        additional_data: { ...data },
        wave_id: data.wave_id,
        visibility_group_id: visibilityGroupId
      })),
      ctx.connection
    );
  }

  public async notifyOfCompetitionLifecycle(
    recipientId: string,
    data: CompetitionLifecycleNotificationData,
    visibilityGroupId: string | null,
    ctx: RequestContext
  ): Promise<number[]> {
    if (!ctx.connection)
      throw new Error(
        'Competition notifications require their event effect transaction'
      );
    return this.identityNotificationsDb.insertManyNotifications(
      [
        {
          identity_id: recipientId,
          additional_identity_id: null,
          related_drop_id: null,
          related_drop_part_no: null,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          cause: IdentityNotificationCause.COMPETITION_LIFECYCLE,
          additional_data: { ...data },
          wave_id: data.wave_id,
          visibility_group_id: visibilityGroupId
        }
      ],
      ctx.connection
    );
  }

  public async notifyOfIdentitySubscription(
    { subscriber_id, subscribed_to }: IdentitySubscriptionNotificationData,
    connection?: ConnectionWrapper<any>
  ) {
    await this.identityNotificationsDb.insertNotification(
      {
        identity_id: subscribed_to,
        additional_identity_id: subscriber_id,
        related_drop_id: null,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        wave_id: null,
        cause: IdentityNotificationCause.IDENTITY_SUBSCRIBED,
        additional_data: {},
        visibility_group_id: null
      },
      connection
    );
  }

  public async notifyOfIdentityRep(
    {
      rater_id,
      rated_id,
      amount,
      rater_rating,
      total,
      category,
      proxy_id
    }: IdentityRepNotificationData,
    connection?: ConnectionWrapper<any>
  ) {
    if (rater_id !== rated_id) {
      await this.identityNotificationsDb.insertNotification(
        {
          identity_id: rated_id,
          additional_identity_id: rater_id,
          related_drop_id: null,
          related_drop_part_no: null,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          wave_id: null,
          cause: IdentityNotificationCause.IDENTITY_REP,
          additional_data: {
            amount,
            rater_rating,
            total,
            category,
            ...(proxy_id ? { proxy_id } : {})
          },
          visibility_group_id: null
        },
        connection
      );
    }
  }

  public async notifyOfIdentityNic(
    {
      rater_id,
      rated_id,
      amount,
      rater_rating,
      total,
      proxy_id
    }: IdentityNicNotificationData,
    connection?: ConnectionWrapper<any>
  ) {
    if (rater_id !== rated_id) {
      await this.identityNotificationsDb.insertNotification(
        {
          identity_id: rated_id,
          additional_identity_id: rater_id,
          related_drop_id: null,
          related_drop_part_no: null,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          wave_id: null,
          cause: IdentityNotificationCause.IDENTITY_NIC,
          additional_data: {
            amount,
            rater_rating,
            total,
            ...(proxy_id ? { proxy_id } : {})
          },
          visibility_group_id: null
        },
        connection
      );
    }
  }

  public async notifyOfIdentityMention(
    {
      mentioned_identity_id,
      drop_id,
      mentioner_identity_id,
      wave_id
    }: IdentityMentionNotificationData,
    visibility_group_id: string | null,
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start('userNotifier->notifyOfIdentityMention');
    if (mentioned_identity_id !== mentioner_identity_id) {
      await this.identityNotificationsDb.insertNotification(
        {
          identity_id: mentioned_identity_id,
          additional_identity_id: mentioner_identity_id,
          related_drop_id: drop_id,
          related_drop_part_no: null,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          cause: IdentityNotificationCause.IDENTITY_MENTIONED,
          additional_data: {},
          wave_id,
          visibility_group_id
        },
        connection
      );
    }
    timer?.stop('userNotifier->notifyOfIdentityMention');
  }

  public async notifyOfSubscriptionCoverage(
    recipientProfileId: string,
    data: SubscriptionCoverageNotificationData,
    connection: ConnectionWrapper<any>
  ): Promise<number[]> {
    return this.identityNotificationsDb.insertManyNotifications(
      [
        {
          identity_id: recipientProfileId,
          additional_identity_id: null,
          related_drop_id: null,
          related_drop_part_no: null,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE,
          additional_data: {
            ...data,
            recipient_profile_id: recipientProfileId
          },
          wave_id: null,
          visibility_group_id: null
        }
      ],
      connection
    );
  }

  public async notifyOfDropVote(
    {
      voter_id,
      drop_id,
      drop_author_id,
      vote,
      vote_change,
      total_vote,
      wave_id
    }: DropVoteNotificationData,
    visibility_group_id: string | null,
    connection?: ConnectionWrapper<any>
  ) {
    if (voter_id === drop_author_id) {
      return;
    }
    await this.identityNotificationsDb.insertNotification(
      {
        identity_id: drop_author_id,
        additional_identity_id: voter_id,
        related_drop_id: drop_id,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        cause: IdentityNotificationCause.DROP_VOTED,
        additional_data: { vote, vote_change, total_vote },
        wave_id,
        visibility_group_id
      },
      connection
    );
  }

  public async notifyOfDropPollVote(
    {
      voter_id,
      drop_id,
      drop_author_id,
      poll_options,
      wave_id
    }: DropPollVoteNotificationData,
    visibility_group_id: string | null,
    connection?: ConnectionWrapper<any>
  ) {
    if (voter_id === drop_author_id) {
      return;
    }
    await this.identityNotificationsDb.insertNotification(
      {
        identity_id: drop_author_id,
        additional_identity_id: voter_id,
        related_drop_id: drop_id,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        cause: IdentityNotificationCause.DROP_POLL_VOTED,
        additional_data: { poll_options },
        wave_id,
        visibility_group_id
      },
      connection
    );
  }

  public async notifyOfDropReaction(
    {
      profile_id,
      drop_id,
      drop_author_id,
      reaction,
      wave_id
    }: DropReactionNotificationData,
    visibility_group_id: string | null,
    connection?: ConnectionWrapper<any>
  ) {
    await this.identityNotificationsDb.insertNotification(
      {
        identity_id: drop_author_id,
        additional_identity_id: profile_id,
        related_drop_id: drop_id,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        cause: IdentityNotificationCause.DROP_REACTED,
        additional_data: { reaction },
        wave_id,
        visibility_group_id
      },
      connection
    );
  }

  public async notifyOfDropBoost(
    { booster_id, drop_id, drop_author_id, wave_id }: DropBoostNotificationData,
    visibility_group_id: string | null,
    connection?: ConnectionWrapper<any>
  ) {
    if (booster_id !== drop_author_id) {
      await this.identityNotificationsDb.insertNotification(
        {
          identity_id: drop_author_id,
          additional_identity_id: booster_id,
          related_drop_id: drop_id,
          related_drop_part_no: null,
          related_drop_2_id: null,
          related_drop_2_part_no: null,
          cause: IdentityNotificationCause.DROP_BOOSTED,
          additional_data: {},
          wave_id,
          visibility_group_id
        },
        connection
      );
    }
  }

  public async notifyOfWaveCreated(
    waveId: string,
    createdBy: string,
    identityIds: string[],
    ctx: RequestContext
  ) {
    ctx.timer?.start('userNotifier->notifyOfWaveCreated');
    await inSequence(
      identityIds
        .filter((it) => it !== createdBy)
        .map(
          (identityId) => () =>
            this.identityNotificationsDb.insertNotification(
              {
                identity_id: identityId,
                additional_identity_id: createdBy,
                related_drop_id: null,
                related_drop_part_no: null,
                related_drop_2_id: null,
                related_drop_2_part_no: null,
                cause: IdentityNotificationCause.WAVE_CREATED,
                additional_data: {},
                wave_id: waveId,
                visibility_group_id: null
              },
              ctx.connection
            )
        )
    );
    ctx.timer?.stop('userNotifier->notifyOfWaveCreated');
  }

  public async countMentionRecipients(
    identityIds: string[],
    authorId: string,
    { connection }: RequestContext
  ): Promise<number> {
    return this.identityNotificationsDb.countMentionRecipients(
      identityIds,
      authorId,
      connection
    );
  }

  public async notifyWaveDropCreatedRecipients(
    {
      waveId,
      dropId,
      relatedIdentityId,
      replyNotification,
      quoteNotifications,
      mentionedIdentityIds,
      allDropsSubscriberIds
    }: {
      waveId: string;
      dropId: string;
      relatedIdentityId: string;
      replyNotification: DropReplyNotificationData | null;
      quoteNotifications: readonly DropQuoteNotificationData[];
      mentionedIdentityIds: string[];
      allDropsSubscriberIds: string[];
    },
    visibility_group_id: string | null,
    { timer, connection }: RequestContext
  ): Promise<number[]> {
    timer?.start('userNotifier->notifyWaveDropCreatedRecipients');
    const alreadyNotifiedIdentityIds = new Set(
      await this.identityNotificationsDb.findIdentitiesNotifiedForDropCreation(
        waveId,
        dropId,
        connection
      )
    );
    const notifications = this.buildDropCreationNotifications({
      waveId,
      dropId,
      relatedIdentityId,
      visibilityGroupId: visibility_group_id,
      replyNotification,
      quoteNotifications,
      mentionedIdentityIds,
      allDropsSubscriberIds,
      alreadyNotifiedIdentityIds
    });
    const pendingPushNotificationIds =
      await this.identityNotificationsDb.insertManyNotifications(
        notifications,
        connection
      );
    timer?.stop('userNotifier->notifyWaveDropCreatedRecipients');
    return pendingPushNotificationIds;
  }

  private buildDropCreationNotifications({
    waveId,
    dropId,
    relatedIdentityId,
    visibilityGroupId,
    replyNotification,
    quoteNotifications,
    mentionedIdentityIds,
    allDropsSubscriberIds,
    alreadyNotifiedIdentityIds
  }: {
    waveId: string;
    dropId: string;
    relatedIdentityId: string;
    visibilityGroupId: string | null;
    replyNotification: DropReplyNotificationData | null;
    quoteNotifications: readonly DropQuoteNotificationData[];
    mentionedIdentityIds: readonly string[];
    allDropsSubscriberIds: readonly string[];
    alreadyNotifiedIdentityIds: ReadonlySet<string>;
  }): NewIdentityNotification[] {
    const notificationsByRecipient = new Map<string, NewIdentityNotification>();
    const addNotification = (
      recipientId: string,
      notification: NewIdentityNotification
    ) => {
      if (
        recipientId === relatedIdentityId ||
        alreadyNotifiedIdentityIds.has(recipientId) ||
        notificationsByRecipient.has(recipientId)
      ) {
        return;
      }
      // A notice naming a drop made on the 6529 Network can't be stored yet.
      // It leaves the recipient's slot free for the next notice down.
      if (!notificationDropIdsFit(notification)) {
        this.logger.warn(notificationLeftOutMessage(notification));
        return;
      }
      notificationsByRecipient.set(recipientId, notification);
    };

    // Insertion order defines the product precedence for a new drop:
    // reply > quote > mention > all-drops subscription.
    if (replyNotification) {
      addNotification(replyNotification.replied_drop_author_id, {
        identity_id: replyNotification.replied_drop_author_id,
        additional_identity_id: replyNotification.reply_drop_author_id,
        related_drop_id: replyNotification.reply_drop_id,
        related_drop_part_no: null,
        related_drop_2_id: replyNotification.replied_drop_id,
        related_drop_2_part_no: replyNotification.replied_drop_part,
        cause: IdentityNotificationCause.DROP_REPLIED,
        additional_data: {},
        wave_id: replyNotification.wave_id,
        visibility_group_id: visibilityGroupId
      });
    }
    for (const quoteNotification of quoteNotifications) {
      addNotification(quoteNotification.quoted_drop_author_id, {
        identity_id: quoteNotification.quoted_drop_author_id,
        additional_identity_id: quoteNotification.quote_drop_author_id,
        related_drop_id: quoteNotification.quote_drop_id,
        related_drop_part_no: quoteNotification.quote_drop_part,
        related_drop_2_id: quoteNotification.quoted_drop_id,
        related_drop_2_part_no: quoteNotification.quoted_drop_part,
        cause: IdentityNotificationCause.DROP_QUOTED,
        additional_data: {},
        wave_id: quoteNotification.wave_id,
        visibility_group_id: visibilityGroupId
      });
    }
    for (const mentionedIdentityId of mentionedIdentityIds) {
      addNotification(mentionedIdentityId, {
        identity_id: mentionedIdentityId,
        additional_identity_id: relatedIdentityId,
        related_drop_id: dropId,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        wave_id: waveId,
        cause: IdentityNotificationCause.IDENTITY_MENTIONED,
        additional_data: {},
        visibility_group_id: visibilityGroupId
      });
    }
    for (const subscriberId of allDropsSubscriberIds) {
      addNotification(subscriberId, {
        identity_id: subscriberId,
        additional_identity_id: relatedIdentityId,
        related_drop_id: dropId,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        wave_id: waveId,
        cause: IdentityNotificationCause.ALL_DROPS,
        additional_data: {},
        visibility_group_id: visibilityGroupId
      });
    }
    return Array.from(notificationsByRecipient.values());
  }
}

export const userNotifier = new UserNotifier(identityNotificationsDb);
