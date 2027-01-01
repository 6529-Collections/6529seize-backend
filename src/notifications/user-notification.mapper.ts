import { assertUnreachable } from '../assertions';
import { IdentityNotificationCause } from '../entities/IIdentityNotification';
import { numbers } from '../numbers';
import { IdentityNotificationDeserialized } from './identity-notifications.db';
import {
  AllDropsNotification,
  DropBoostNotification,
  DropPollVoteNotification,
  DropPollVoteNotificationOption,
  DropQuoteNotification,
  DropReactionNotification,
  DropReplyNotification,
  DropVoteNotification,
  IdentityMentionNotification,
  IdentityNicNotification,
  IdentityRepNotification,
  IdentitySubscriptionNotification,
  PriorityAlertNotification,
  SubscriptionCoverageNotification,
  UserNotification,
  WaveCreatedNotification
} from './user-notification.types';

/**
 * The proxy TDH grantee a rating notification names, when it names one:
 * older notifications, and ratings no proxy set, have none.
 */
function proxyOf(additionalData: { proxy_id?: unknown } | null | undefined): {
  proxy_id?: string;
} {
  const proxyId = additionalData?.proxy_id;
  return typeof proxyId === 'string' && proxyId ? { proxy_id: proxyId } : {};
}

export class UserNotificationMapper {
  public mapNotifications(
    entities: IdentityNotificationDeserialized[]
  ): UserNotification[] {
    return entities.map((it) => this.entityToNotification(it));
  }

  private entityToNotification(
    entity: IdentityNotificationDeserialized
  ): UserNotification {
    const cause = entity.cause;
    switch (cause) {
      case IdentityNotificationCause.E2EE_MESSAGE:
        return {
          id: entity.id,
          created_at: entity.created_at,
          read_at: entity.read_at,
          cause,
          data: {
            encrypted_group: entity.additional_data.encrypted_group,
            ...(typeof entity.additional_data.encrypted_message_seq === 'number'
              ? {
                  encrypted_message_seq:
                    entity.additional_data.encrypted_message_seq
                }
              : {}),
            ...(entity.additional_identity_id
              ? { sender_id: entity.additional_identity_id }
              : {})
          }
        };
      case IdentityNotificationCause.IDENTITY_SUBSCRIBED:
        return this.mapIdentitySubscriptionNotification(entity);
      case IdentityNotificationCause.IDENTITY_MENTIONED:
        return this.mapIdentityMentionNotification(entity);
      case IdentityNotificationCause.IDENTITY_REP:
        return this.mapIdentityRepNotification(entity);
      case IdentityNotificationCause.IDENTITY_NIC:
        return this.mapIdentityNicNotification(entity);
      case IdentityNotificationCause.DROP_VOTED:
        return this.mapDropVoteNotification(entity);
      case IdentityNotificationCause.DROP_POLL_VOTED:
        return this.mapDropPollVoteNotification(entity);
      case IdentityNotificationCause.DROP_REACTED:
        return this.mapDropReactionNotification(entity);
      case IdentityNotificationCause.DROP_BOOSTED:
        return this.mapDropBoostNotification(entity);
      case IdentityNotificationCause.DROP_REPLIED:
        return this.mapDropReplyNotification(entity);
      case IdentityNotificationCause.DROP_QUOTED:
        return this.mapDropQuoteNotification(entity);
      case IdentityNotificationCause.WAVE_CREATED:
        return this.mapWaveCreatedNotification(entity);
      case IdentityNotificationCause.MEME_COLLABORATION:
        return {
          id: entity.id,
          created_at: entity.created_at,
          read_at: entity.read_at,
          cause: IdentityNotificationCause.MEME_COLLABORATION,
          data: {
            event_type: entity.additional_data.event_type,
            drop_id: entity.related_drop_id!,
            wave_id: entity.wave_id!,
            actor_id: entity.additional_identity_id!,
            invitation_id: String(entity.additional_data.invitation_id),
            ...(typeof entity.additional_data.artwork_name === 'string'
              ? { artwork_name: entity.additional_data.artwork_name }
              : {})
          }
        };
      case IdentityNotificationCause.VOTING_CREDITS_RETURNED:
        return {
          id: entity.id,
          created_at: entity.created_at,
          read_at: entity.read_at,
          cause: IdentityNotificationCause.VOTING_CREDITS_RETURNED,
          data: { ...entity.additional_data, wave_id: entity.wave_id! }
        };
      case IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED:
        return {
          id: entity.id,
          created_at: entity.created_at,
          read_at: entity.read_at,
          cause: IdentityNotificationCause.ARTIST_ARTWORK_SUBMITTED,
          data: {
            ...entity.additional_data,
            artist_id: entity.additional_identity_id!,
            drop_id: entity.related_drop_id!,
            wave_id: entity.wave_id!
          }
        };
      case IdentityNotificationCause.COMPETITION_LIFECYCLE:
        return {
          id: entity.id,
          created_at: entity.created_at,
          read_at: entity.read_at,
          cause: IdentityNotificationCause.COMPETITION_LIFECYCLE,
          data: {
            event_id: String(entity.additional_data.event_id),
            event_type: String(entity.additional_data.event_type),
            competition_id: String(entity.additional_data.competition_id),
            competition_title: String(entity.additional_data.competition_title),
            wave_id: entity.wave_id!,
            entry_id: entity.additional_data.entry_id,
            drop_id: entity.additional_data.drop_id
          }
        };
      case IdentityNotificationCause.ALL_DROPS:
        return this.mapAllDropsNotification(entity);
      case IdentityNotificationCause.PRIORITY_ALERT:
        return this.mapPriorityAlertNotification(entity);
      case IdentityNotificationCause.SUBSCRIPTION_COVERAGE:
        return this.mapSubscriptionCoverageNotification(entity);
      default: {
        return assertUnreachable(cause);
      }
    }
  }

  private mapIdentitySubscriptionNotification(
    entity: IdentityNotificationDeserialized
  ): IdentitySubscriptionNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.IDENTITY_SUBSCRIBED,
      data: {
        subscriber_id: entity.additional_identity_id!,
        subscribed_to: entity.identity_id
      }
    };
  }

  private mapIdentityMentionNotification(
    entity: IdentityNotificationDeserialized
  ): IdentityMentionNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.IDENTITY_MENTIONED,
      data: {
        mentioned_identity_id: entity.identity_id,
        drop_id: entity.related_drop_id!,
        mentioner_identity_id: entity.additional_identity_id!,
        wave_id: entity.wave_id!
      }
    };
  }

  private mapIdentityRepNotification(
    entity: IdentityNotificationDeserialized
  ): IdentityRepNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.IDENTITY_REP,
      data: {
        rater_id: entity.additional_identity_id!,
        rated_id: entity.identity_id,
        amount: numbers.parseIntOrNull(entity.additional_data.amount)!,
        rater_rating: numbers.parseIntOrNull(
          entity.additional_data.rater_rating
        ),
        total: numbers.parseIntOrNull(entity.additional_data.total)!,
        category: entity.additional_data.category ?? '',
        ...proxyOf(entity.additional_data)
      }
    };
  }

  private mapIdentityNicNotification(
    entity: IdentityNotificationDeserialized
  ): IdentityNicNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.IDENTITY_NIC,
      data: {
        rater_id: entity.additional_identity_id!,
        rated_id: entity.identity_id,
        amount: numbers.parseIntOrNull(entity.additional_data.amount)!,
        rater_rating: numbers.parseIntOrNull(
          entity.additional_data.rater_rating
        ),
        total: numbers.parseIntOrNull(entity.additional_data.total)!,
        ...proxyOf(entity.additional_data)
      }
    };
  }

  private mapDropVoteNotification(
    entity: IdentityNotificationDeserialized
  ): DropVoteNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.DROP_VOTED,
      data: {
        drop_author_id: entity.identity_id,
        drop_id: entity.related_drop_id!,
        voter_id: entity.additional_identity_id!,
        vote: numbers.parseIntOrNull(entity.additional_data.vote)!,
        vote_change: numbers.parseIntOrNull(entity.additional_data.vote_change),
        total_vote: numbers.parseIntOrNull(entity.additional_data.total_vote),
        wave_id: entity.wave_id!
      }
    };
  }

  private mapDropPollVoteNotification(
    entity: IdentityNotificationDeserialized
  ): DropPollVoteNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.DROP_POLL_VOTED,
      data: {
        drop_author_id: entity.identity_id,
        drop_id: entity.related_drop_id!,
        voter_id: entity.additional_identity_id!,
        poll_options: this.mapPollOptions(entity.additional_data.poll_options),
        wave_id: entity.wave_id!
      }
    };
  }

  private mapPollOptions(value: unknown): DropPollVoteNotificationOption[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value.map((option) => ({
      option_no: numbers.parseIntOrNull(option.option_no) ?? 0,
      option_string: String(option.option_string ?? '')
    }));
  }

  private mapDropReactionNotification(
    entity: IdentityNotificationDeserialized
  ): DropReactionNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.DROP_REACTED,
      data: {
        profile_id: entity.additional_identity_id!,
        drop_author_id: entity.identity_id,
        drop_id: entity.related_drop_id!,
        reaction: entity.additional_data.reaction,
        wave_id: entity.wave_id!
      }
    };
  }

  private mapDropBoostNotification(
    entity: IdentityNotificationDeserialized
  ): DropBoostNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.DROP_BOOSTED,
      data: {
        booster_id: entity.additional_identity_id!,
        drop_author_id: entity.identity_id,
        drop_id: entity.related_drop_id!,
        wave_id: entity.wave_id!
      }
    };
  }

  private mapDropReplyNotification(
    entity: IdentityNotificationDeserialized
  ): DropReplyNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.DROP_REPLIED,
      data: {
        replied_drop_author_id: entity.identity_id,
        reply_drop_author_id: entity.additional_identity_id!,
        reply_drop_id: entity.related_drop_id!,
        replied_drop_id: entity.related_drop_2_id!,
        replied_drop_part: entity.related_drop_2_part_no!,
        wave_id: entity.wave_id!
      }
    };
  }

  private mapDropQuoteNotification(
    entity: IdentityNotificationDeserialized
  ): DropQuoteNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.DROP_QUOTED,
      data: {
        quoted_drop_author_id: entity.identity_id,
        quote_drop_author_id: entity.additional_identity_id!,
        quote_drop_id: entity.related_drop_id!,
        quote_drop_part: entity.related_drop_part_no!,
        quoted_drop_id: entity.related_drop_2_id!,
        quoted_drop_part: entity.related_drop_2_part_no!,
        wave_id: entity.wave_id!
      }
    };
  }

  private mapWaveCreatedNotification(
    entity: IdentityNotificationDeserialized
  ): WaveCreatedNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.WAVE_CREATED,
      data: {
        wave_id: entity.wave_id!,
        created_by: entity.additional_identity_id!
      }
    };
  }

  private mapAllDropsNotification(
    entity: IdentityNotificationDeserialized
  ): AllDropsNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.ALL_DROPS,
      data: {
        additional_identity_id: entity.additional_identity_id!,
        drop_id: entity.related_drop_id!,
        vote: numbers.parseIntOrNull(entity.additional_data.vote)!,
        wave_id: entity.wave_id!
      }
    };
  }

  private mapPriorityAlertNotification(
    entity: IdentityNotificationDeserialized
  ): PriorityAlertNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.PRIORITY_ALERT,
      data: {
        additional_identity_id: entity.additional_identity_id!,
        drop_id: entity.related_drop_id!,
        wave_id: entity.wave_id!
      }
    };
  }

  private mapSubscriptionCoverageNotification(
    entity: IdentityNotificationDeserialized
  ): SubscriptionCoverageNotification {
    return {
      id: entity.id,
      created_at: entity.created_at,
      read_at: entity.read_at,
      cause: IdentityNotificationCause.SUBSCRIPTION_COVERAGE,
      data: {
        ...entity.additional_data,
        recipient_profile_id: entity.identity_id
      }
    };
  }
}

export const userNotificationsMapper: UserNotificationMapper =
  new UserNotificationMapper();
