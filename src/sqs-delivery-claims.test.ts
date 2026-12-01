import {
  awaitAbandonedClaim,
  LAST_DELIVERY_CLAIM_WAIT_MS
} from '@/sqs-delivery-claims';
import { Time } from '@/time';

describe('awaitAbandonedClaim', () => {
  const NOW = 1_800_000_000_000;
  const ABANDON_AFTER = Time.seconds(910).toMillis();
  let clock = NOW;
  let sleep: jest.SpyInstance;

  beforeEach(() => {
    clock = NOW;
    jest.spyOn(Time, 'currentMillis').mockImplementation(() => clock);
    sleep = jest
      .spyOn(Time.prototype, 'sleep')
      .mockImplementation(async function (this: Time) {
        clock += this.toMillis();
      });
  });
  afterEach(() => jest.restoreAllMocks());

  const claimAged = (ageMs: number, lastDelivery: boolean) =>
    awaitAbandonedClaim({
      claimedAt: NOW - ageMs,
      abandonAfterMs: ABANDON_AFTER,
      lastDelivery
    });

  it.each([true, false])(
    'reports a claim older than the threshold at once (last delivery %s)',
    async (lastDelivery) => {
      await expect(claimAged(ABANDON_AFTER + 1, lastDelivery)).resolves.toEqual(
        { abandoned: true, now: NOW }
      );
      expect(sleep).not.toHaveBeenCalled();
    }
  );

  it('reports a recent claim as held on a delivery SQS will retry', async () => {
    await expect(claimAged(ABANDON_AFTER - 1, false)).resolves.toEqual({
      abandoned: false,
      now: NOW
    });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('waits on the last delivery until a nearly abandoned claim qualifies', async () => {
    const remaining = LAST_DELIVERY_CLAIM_WAIT_MS;
    const claimedAt = NOW - (ABANDON_AFTER - remaining);
    const result = await claimAged(ABANDON_AFTER - remaining, true);
    expect(result).toEqual({ abandoned: true, now: clock });
    expect(clock - NOW).toBe(remaining + 1000);
    // The caller's `updated_at < now - threshold` update now matches it.
    expect(claimedAt).toBeLessThan(result.now - ABANDON_AFTER);
  });

  it('does not wait on the last delivery for a claim far from qualifying', async () => {
    await expect(
      claimAged(ABANDON_AFTER - LAST_DELIVERY_CLAIM_WAIT_MS - 1, true)
    ).resolves.toEqual({ abandoned: false, now: NOW });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not report a claim abandoned if the clock has not passed it', async () => {
    sleep.mockResolvedValue(undefined);
    await expect(claimAged(ABANDON_AFTER - 5_000, true)).resolves.toEqual({
      abandoned: false,
      now: NOW
    });
  });
});
