import {
  identityMutesDb,
  IdentityMutesDb
} from '@/api/identity-mutes/identity-mutes.db';
import {
  contentModerationDb,
  ContentModerationDb
} from '@/content-moderation/content-moderation.db';

/**
 * Which proxies a REP or NIC notification must not name to its recipient:
 * those the recipient muted or blocked, as the rater's own notifications
 * are filtered. Only the recipient's mutes and blocks count.
 */
export class RatingProxyVisibility {
  constructor(
    private readonly mutes: Pick<IdentityMutesDb, 'findMutedIdentityIds'>,
    private readonly moderation: Pick<
      ContentModerationDb,
      'findBlockedProfilePairs'
    >
  ) {}

  /** The given proxies the recipient muted or blocked; no read without any. */
  async hiddenProxyIds(
    recipientId: string,
    proxyIds: readonly string[]
  ): Promise<Set<string>> {
    const ids = Array.from(new Set(proxyIds));
    if (!ids.length) return new Set();
    const [muted, blocked] = await Promise.all([
      this.mutes.findMutedIdentityIds({
        muterId: recipientId,
        mutedIdentityIds: ids
      }),
      this.moderation.findBlockedProfilePairs([recipientId], ids)
    ]);
    return new Set([
      ...muted,
      ...blocked.map((pair) => pair.blocked_profile_id)
    ]);
  }
}

export const ratingProxyVisibility = new RatingProxyVisibility(
  identityMutesDb,
  contentModerationDb
);
