import fc from 'fast-check';
import { previousUtcDay } from './royalties-day';

const DAY_MS = 86_400_000;

describe('previousUtcDay', () => {
  it.each([
    ['2026-12-01T02:01:00.000Z', '2026-11-30'],
    ['2027-01-01T00:00:00.000Z', '2026-12-31'],
    ['2026-03-01T02:01:00.000Z', '2026-02-28'],
    ['2028-03-01T02:01:00.000Z', '2028-02-29'],
    ['2026-05-01T23:59:59.999Z', '2026-04-30'],
    ['2026-11-30T02:01:00.000Z', '2026-11-29']
  ])('reports the day before %s as %s', (now, expected) => {
    const { start, end, date } = previousUtcDay(new Date(now));
    expect(date).toBe(expected);
    expect(start.toISOString()).toBe(`${expected}T00:00:00.000Z`);
    expect(end.toISOString()).toBe(`${expected}T23:59:59.999Z`);
  });

  it('is the whole UTC day before any instant', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('1971-01-01T00:00:00.000Z'),
          max: new Date('2100-12-31T23:59:59.999Z'),
          noInvalidDate: true
        }),
        (now) => {
          const { start, end, date } = previousUtcDay(now);
          const todayStart = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
          expect(start.getTime()).toBe(todayStart - DAY_MS);
          expect(end.getTime()).toBe(todayStart - 1);
          expect(date).toBe(
            new Date(todayStart - DAY_MS).toISOString().slice(0, 10)
          );
          expect(start.getUTCHours()).toBe(0);
          expect(end.getTime() - start.getTime()).toBe(DAY_MS - 1);
        }
      )
    );
  });

  it('reports every day once across month and year ends', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50_000 }),
        fc.integer({ min: 2, max: 400 }),
        (firstDay, days) => {
          // One daily run at 02:01 UTC for `days` days in a row.
          const reported = Array.from({ length: days }, (_, i) =>
            previousUtcDay(
              new Date((firstDay + i) * DAY_MS + (2 * 60 + 1) * 60_000)
            )
          );
          for (let i = 1; i < reported.length; i++) {
            expect(reported[i].start.getTime()).toBe(
              reported[i - 1].start.getTime() + DAY_MS
            );
          }
          expect(new Set(reported.map((r) => r.date)).size).toBe(days);
        }
      )
    );
  });
});
