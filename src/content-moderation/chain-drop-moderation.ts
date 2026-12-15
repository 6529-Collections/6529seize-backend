import { CONTENT_MODERATION_DROP_ID_MAX_LENGTH } from '@/entities/IContentModeration';
import { CustomApiCompliantException } from '@/exceptions';

/**
 * Refuses hiding or reporting a drop whose id the moderation tables can't
 * hold: a drop made on the 6529 Network, whose 6529.io id is its
 * 66-character chain id. It answers a plain 409 before anything is written,
 * instead of the 500 a refused insert would give. Call it after the drop is
 * found, so a missing or hidden drop still answers 404.
 */
export function assertDropModerationOpen(dropId: string): void {
  if (dropId.length > CONTENT_MODERATION_DROP_ID_MAX_LENGTH) {
    throw new CustomApiCompliantException(
      409,
      `Hiding or reporting posts made on the 6529 Network isn't open yet.`,
      'CHAIN_DROP_MODERATION_NOT_OPEN'
    );
  }
}
