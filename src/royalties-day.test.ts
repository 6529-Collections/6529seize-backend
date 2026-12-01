import { royaltiesDay } from '@/royalties-day';

const at = (iso: string) => royaltiesDay(new Date(iso));

describe('royaltiesDay', () => {
  it('reports on the previous UTC day, from its first to its last millisecond', () => {
    const day = at('2026-11-24T02:01:00Z');
    expect(day.formatted).toBe('2026-11-23');
    expect(day.start.toISOString()).toBe('2026-11-23T00:00:00.000Z');
    expect(day.end.toISOString()).toBe('2026-11-23T23:59:59.999Z');
  });

  it("reports on the previous month's last day on the 1st", () => {
    // The old code turned 1 December's "yesterday" into 30 December, so the
    // last day of every month was never reported.
    expect(at('2026-12-01T02:01:00Z').formatted).toBe('2026-11-30');
    expect(at('2026-11-01T02:01:00Z').formatted).toBe('2026-10-31');
    expect(at('2026-03-01T02:01:00Z').formatted).toBe('2026-02-28');
    expect(at('2028-03-01T02:01:00Z').formatted).toBe('2028-02-29');
  });

  it("reports on the previous year's last day on 1 January", () => {
    const day = at('2027-01-01T02:01:00Z');
    expect(day.formatted).toBe('2026-12-31');
    expect(day.end.toISOString()).toBe('2026-12-31T23:59:59.999Z');
  });

  it('uses the UTC day whatever the time of day', () => {
    expect(at('2026-12-01T00:00:00Z').formatted).toBe('2026-11-30');
    expect(at('2026-12-01T23:59:59Z').formatted).toBe('2026-11-30');
  });
});
