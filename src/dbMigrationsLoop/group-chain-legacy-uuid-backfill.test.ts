import fc from 'fast-check';
import { backfillDeadlineMs } from './group-chain-legacy-uuid-backfill';

describe('backfillDeadlineMs', () => {
  it('runs at most the limit, leaving the reserve of the remaining time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 15 * 60_000 }),
        fc.integer({ min: 0, max: 5 * 60_000 }),
        fc.integer({ min: -60_000, max: 15 * 60_000 }),
        (limit, reserve, remaining) => {
          const deadline = backfillDeadlineMs(limit, reserve, remaining);
          expect(deadline).toBeGreaterThanOrEqual(0);
          expect(deadline).toBeLessThanOrEqual(limit);
          if (deadline > 0) {
            expect(deadline).toBeLessThanOrEqual(remaining - reserve);
          }
          if (remaining - reserve >= limit) expect(deadline).toBe(limit);
        }
      )
    );
  });

  it('runs the limit outside a Lambda', () => {
    expect(backfillDeadlineMs(300_000, 240_000, undefined)).toBe(300_000);
    expect(backfillDeadlineMs(300_000, 240_000, Number.NaN)).toBe(300_000);
  });

  it('runs not at all once the reserve is used up', () => {
    expect(backfillDeadlineMs(300_000, 240_000, 200_000)).toBe(0);
  });
});
