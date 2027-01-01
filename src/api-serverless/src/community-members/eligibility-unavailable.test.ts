import fc from 'fast-check';
import { captureMessageAtMostEvery } from '@/sentry.context';
import {
  ELIGIBILITY_RACE_REASONS,
  ELIGIBILITY_SENTRY_SAMPLE_INTERVAL_MS,
  MEMBERSHIP_ELIGIBILITY_UNAVAILABLE_LABEL,
  membershipEligibilityUnavailable
} from './eligibility-unavailable';

jest.mock('@/sentry.context', () => ({
  captureMessageAtMostEvery: jest.fn()
}));

const capture = captureMessageAtMostEvery as jest.Mock;

const DESIGNED_503 = {
  status: 503,
  message: 'Membership eligibility is temporarily unavailable',
  designedRetryLabel: MEMBERSHIP_ELIGIBILITY_UNAVAILABLE_LABEL
};

describe('membershipEligibilityUnavailable', () => {
  beforeEach(() => {
    capture.mockReset();
  });

  it('treats only the changed-input reasons as ordinary races', () => {
    expect(new Set(ELIGIBILITY_RACE_REASONS)).toEqual(
      new Set(['inputs_changed', 'inputs_changed_after_publish'])
    );
  });

  it.each(['inputs_changed', 'inputs_changed_after_publish'])(
    'answers the %s race with the designed 503 and no Sentry warning',
    (reason) => {
      expect(membershipEligibilityUnavailable(reason)).toMatchObject(
        DESIGNED_503
      );
      expect(capture).not.toHaveBeenCalled();
    }
  );

  it.each([
    'timeout',
    'lease_lost',
    'lease_lost_or_invalidated',
    'redis_error',
    'publish_redis_error'
  ])('samples the %s fault to Sentry', (reason) => {
    expect(membershipEligibilityUnavailable(reason)).toMatchObject(
      DESIGNED_503
    );
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(
      `membership-eligibility-unavailable:${reason}`,
      ELIGIBILITY_SENTRY_SAMPLE_INTERVAL_MS,
      `Membership eligibility unavailable: ${reason}`,
      { eligibility_reason: reason }
    );
  });

  it('samples every reason that is not a race under its own key', () => {
    fc.assert(
      fc.property(
        fc.string().filter((reason) => !ELIGIBILITY_RACE_REASONS.has(reason)),
        (reason) => {
          capture.mockReset();
          expect(membershipEligibilityUnavailable(reason)).toMatchObject(
            DESIGNED_503
          );
          expect(capture).toHaveBeenCalledTimes(1);
          expect(capture.mock.calls[0][0]).toBe(
            `membership-eligibility-unavailable:${reason}`
          );
          expect(capture.mock.calls[0][3]).toEqual({
            eligibility_reason: reason
          });
        }
      )
    );
  });
});
