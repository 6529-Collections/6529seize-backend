import { UserNotifier } from '@/notifications/user.notifier';
import { ConnectionWrapper } from '@/sql-executor';
import { RatingEventRow } from './identity-chain-mirror.db';

/**
 * How old a rater's change may be (by its block's time, when the follower
 * writes its row) and still notify. The follower runs every minute, so a
 * fresh change is minutes old. Older ones notify no one: the follower
 * catching up after a long stop, or reading the feed again from the
 * import's start, doesn't send news of the past.
 */
export const RATING_NOTIFICATION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export type RatingEventNotifier = Pick<
  UserNotifier,
  'notifyOfIdentityRep' | 'notifyOfIdentityNic'
>;

/** A rating event row that notifies its target. */
export type NotifiableRatingEvent = RatingEventRow & {
  readonly rater_profile_id: string;
  readonly target_profile_id: string;
  /**
   * For a rating set as the rater's proxy (a PTDH_RATE), the profile id of
   * the identity that set it, when it is known; absent or null otherwise.
   */
  readonly proxy_profile_id?: string | null;
};

/**
 * The rows that notify, as 6529.io notified a rating given on the site: a
 * rater's own change (OPERATION, set by the rater or by its proxy) of
 * someone else's REP or NIC, with both mapped to a profile, written within
 * RATING_NOTIFICATION_MAX_AGE_MS of its block.
 */
export function notifiableRatingEvents<T extends RatingEventRow>(
  rows: readonly T[],
  now: number
): (T & NotifiableRatingEvent)[] {
  const since = now - RATING_NOTIFICATION_MAX_AGE_MS;
  return rows.filter(
    (it): it is T & NotifiableRatingEvent =>
      it.origin === 'OPERATION' &&
      it.rater_profile_id !== null &&
      it.target_profile_id !== null &&
      it.rater_profile_id !== it.target_profile_id &&
      it.new_rating !== it.old_rating &&
      it.block_time_ms >= since
  );
}

/**
 * Runs one notification on its own: null when it went through, its error
 * when it failed and was undone (the caller's transaction going on).
 */
export type NotificationStep = (
  step: () => Promise<void>
) => Promise<{ error: unknown } | null>;

/**
 * The REP and NIC notifications of the rows, in the caller's transaction,
 * each on its own: the target is told who changed their rating, by how
 * much, the rater's rating now and the target's total after, and the
 * proxy who set it, when one did and is known. Returns the rows whose
 * notification failed, with the error.
 */
export async function notifyOfRatingEvents(
  rows: readonly NotifiableRatingEvent[],
  notifier: RatingEventNotifier,
  connection: ConnectionWrapper<any>,
  onItsOwn: NotificationStep
): Promise<{ row: NotifiableRatingEvent; error: unknown }[]> {
  const failed: { row: NotifiableRatingEvent; error: unknown }[] = [];
  for (const row of rows) {
    const undone = await onItsOwn(() => notifyOf(row, notifier, connection));
    if (undone) failed.push({ row, error: undone.error });
  }
  return failed;
}

async function notifyOf(
  row: NotifiableRatingEvent,
  notifier: RatingEventNotifier,
  connection: ConnectionWrapper<any>
): Promise<void> {
  const change = {
    rater_id: row.rater_profile_id,
    rated_id: row.target_profile_id,
    amount: row.new_rating - row.old_rating,
    rater_rating: row.new_rating,
    total: row.total_after,
    ...(row.proxy_profile_id ? { proxy_id: row.proxy_profile_id } : {})
  };
  if (row.matter === 'REP') {
    await notifier.notifyOfIdentityRep(
      { ...change, category: row.matter_category },
      connection
    );
  } else {
    await notifier.notifyOfIdentityNic(change, connection);
  }
}
