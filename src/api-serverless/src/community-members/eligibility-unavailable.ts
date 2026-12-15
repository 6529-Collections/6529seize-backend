import { TemporarilyUnavailableException } from '@/exceptions';
import { captureMessageAtMostEvery } from '@/sentry.context';
import { Time } from '@/time';

/** The designed retry label of the membership eligibility 503. */
export const MEMBERSHIP_ELIGIBILITY_UNAVAILABLE_LABEL =
  'MEMBERSHIP_ELIGIBILITY_UNAVAILABLE';

/** At most one Sentry warning per reason per container in this interval. */
export const ELIGIBILITY_SENTRY_SAMPLE_INTERVAL_MS = Time.hours(1).toMillis();

/**
 * The 503 answered when eligible groups cannot be read or computed now. The
 * response body is unchanged and Sentry no longer captures it as an error;
 * the caller's `[ELIGIBILITY_COORDINATION]` warning counts every one by
 * reason. Because some reasons point at Redis faults whose cause is not
 * known yet, Sentry still gets a warning for each reason, at most once per
 * container an hour.
 */
export function membershipEligibilityUnavailable(
  reason: string
): TemporarilyUnavailableException {
  captureMessageAtMostEvery(
    `membership-eligibility-unavailable:${reason}`,
    ELIGIBILITY_SENTRY_SAMPLE_INTERVAL_MS,
    `Membership eligibility unavailable: ${reason}`,
    { eligibility_reason: reason }
  );
  return new TemporarilyUnavailableException(
    'Membership eligibility is temporarily unavailable',
    { label: MEMBERSHIP_ELIGIBILITY_UNAVAILABLE_LABEL }
  );
}
