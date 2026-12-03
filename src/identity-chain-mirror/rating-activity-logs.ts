import { createHash } from 'node:crypto';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import { isHelpBotCreditCategory } from './help-bot-credit-category';

/**
 * The 6529.io activity log rows (profile_activity_logs, RATING_EDIT) of the
 * chain's rating changes, from the rating events the follower writes
 * (identity_chain_rating_events). From switch-on ratings change on the
 * chain, so these rows take the place of the ones 6529.io's own rating
 * writes logged before it: the same row shape, read by the same activity
 * feeds.
 *
 * A row is logged once both its rater and its target have a 6529.io profile
 * id, as the profile fill gives them; the fill's walk logs them as it goes
 * (IdentityChainMirrorDb.fillRatingEventProfiles).
 */

/** The ids of the chain's rows; 6529.io's own logs never start so. */
export const CHAIN_RATING_LOG_ID_PREFIX = 'chain-rating:';

/** ratings.rating is a signed 32-bit int. */
export const MAX_RATING = 2_147_483_647;

/** The logged change reason of each origin that is logged. */
const CHANGE_REASONS: Readonly<Record<string, string>> = {
  // A rater's own rating set.
  OPERATION: 'USER_EDIT',
  // A rating cut to what the rater's TDH still allows, as 6529.io's over
  // rates loop logged it.
  CAP_CUT: 'LOST_TDH'
};

/** Origins the logs read: those logged, and UNKNOWN, to be counted. */
export const LOGGED_ORIGINS = ['OPERATION', 'CAP_CUT', 'UNKNOWN'] as const;

/** A rating event as the logs read it. */
export interface RatingEventForLog {
  readonly height: number | string;
  readonly block_time_ms: number | string;
  readonly rater_principal: string;
  readonly rater_profile_id: string | null;
  readonly target_principal: string;
  readonly target_profile_id: string | null;
  readonly matter: string;
  /** As stored: the REP category's name; '' for CIC. */
  readonly matter_category: string;
  readonly old_rating: number | string;
  readonly new_rating: number | string;
  readonly origin: string;
}

/** A RATING_EDIT row of profile_activity_logs. */
export interface ChainRatingLog {
  readonly id: string;
  readonly profile_id: string;
  readonly target_id: string;
  readonly contents: string;
  readonly type: ProfileActivityLogType.RATING_EDIT;
  readonly proxy_id: null;
  readonly additional_data_1: 'REP' | 'CIC';
  readonly additional_data_2: string;
  readonly created_at: Date;
}

/** Why an event isn't logged. */
export type RatingLogSkip =
  /** IMPORT: the import's own rows, 6529.io's ratings at the freeze. */
  | 'import'
  /** UNKNOWN, or an origin the log doesn't know: not attributable. */
  | 'unknown'
  /** The rater or the target has no 6529.io profile id (yet). */
  | 'unmapped'
  /** The help bot's credit category: it stays 6529.io's own. */
  | 'help_bot_credit'
  /** Not REP or CIC, or REP without a category. */
  | 'matter'
  /** A value ratings.rating can't hold. */
  | 'out_of_range';

/**
 * The log row's id: the event's height, then a hash of what makes the event
 * unique (its height, rater, target, matter and category as stored), so the
 * same event always gives the same id and a row written again is ignored.
 */
export function chainRatingLogId(
  event: Pick<
    RatingEventForLog,
    | 'height'
    | 'rater_principal'
    | 'target_principal'
    | 'matter'
    | 'matter_category'
  >
): string {
  const height = String(event.height);
  const hash = createHash('sha256')
    .update(
      [
        height,
        event.rater_principal,
        event.target_principal,
        event.matter,
        event.matter_category
      ].join('|')
    )
    .digest('hex')
    .slice(0, 40);
  return `${CHAIN_RATING_LOG_ID_PREFIX}${height}:${hash}`;
}

/**
 * The event's log row, as 6529.io's own rating writes logged it: the rater's
 * row about the target, its old and new value, the matter and category
 * (CIC's category is 'CIC', as 6529.io's), at the block's time. Or why it
 * isn't logged.
 */
export function ratingLogOf(
  event: RatingEventForLog
): { log: ChainRatingLog } | { skipped: RatingLogSkip } {
  if (event.origin === 'IMPORT') return { skipped: 'import' };
  const reason = CHANGE_REASONS[event.origin];
  if (!reason) return { skipped: 'unknown' };
  const given = event.matter.toUpperCase();
  let matter: 'REP' | 'CIC';
  let category: string;
  if (given === 'CIC') {
    matter = 'CIC';
    category = 'CIC';
  } else if (given === 'REP' && event.matter_category) {
    matter = 'REP';
    if (isHelpBotCreditCategory(event.matter_category)) {
      return { skipped: 'help_bot_credit' };
    }
    category = event.matter_category;
  } else {
    return { skipped: 'matter' };
  }
  const oldRating = Number(event.old_rating);
  const newRating = Number(event.new_rating);
  if (
    !Number.isSafeInteger(oldRating) ||
    !Number.isSafeInteger(newRating) ||
    Math.abs(oldRating) > MAX_RATING ||
    Math.abs(newRating) > MAX_RATING
  ) {
    return { skipped: 'out_of_range' };
  }
  if (!event.rater_profile_id || !event.target_profile_id) {
    return { skipped: 'unmapped' };
  }
  return {
    log: {
      id: chainRatingLogId(event),
      profile_id: event.rater_profile_id,
      target_id: event.target_profile_id,
      contents: JSON.stringify({
        old_rating: oldRating,
        new_rating: newRating,
        rating_matter: matter,
        rating_category: category,
        change_reason: reason
      }),
      type: ProfileActivityLogType.RATING_EDIT,
      proxy_id: null,
      additional_data_1: matter,
      additional_data_2: category,
      created_at: new Date(Number(event.block_time_ms))
    }
  };
}
