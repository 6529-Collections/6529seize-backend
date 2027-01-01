import { Time } from '@/time';

/**
 * The longest the last delivery of a message waits for a recent claim to
 * pass the abandoned threshold. An earlier delivery of the same message
 * claimed at least the queue's visibility timeout ago, less the time it took
 * to write the claim, so a short wait covers that delay; a claim younger than
 * this belongs to another message whose worker may still be running.
 */
export const LAST_DELIVERY_CLAIM_WAIT_MS = Time.seconds(120).toMillis();

/**
 * Whether a claim written at `claimedAt` is abandoned: older than
 * `abandonAfterMs`, the claimant's function timeout plus a margin. SQS does
 * not retry the last delivery, so when the claim is nearly abandoned that
 * delivery waits for it rather than leaving the claim behind; any other
 * delivery reports a recent claim as held and is retried later. `now` is the
 * time after any wait, for the caller's conditional update.
 */
export async function awaitAbandonedClaim({
  claimedAt,
  abandonAfterMs,
  lastDelivery
}: {
  claimedAt: number;
  abandonAfterMs: number;
  lastDelivery: boolean;
}): Promise<{ abandoned: boolean; now: number }> {
  const now = Time.currentMillis();
  const abandonedAt = claimedAt + abandonAfterMs;
  if (now > abandonedAt) return { abandoned: true, now };
  if (!lastDelivery || abandonedAt - now > LAST_DELIVERY_CLAIM_WAIT_MS)
    return { abandoned: false, now };
  // A second past the threshold, so timer rounding cannot wake it early.
  await Time.millis(abandonedAt - now + 1000).sleep();
  const after = Time.currentMillis();
  return { abandoned: after > abandonedAt, now: after };
}
