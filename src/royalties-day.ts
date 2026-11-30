/**
 * The UTC calendar day before `now`, which royaltiesLoop reports: its first
 * and last millisecond, and its date as YYYY-MM-DD. Date.UTC carries a day
 * of 0 back into the previous month and year.
 */
export function previousUtcDay(now: Date): {
  start: Date;
  end: Date;
  date: string;
} {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const start = new Date(Date.UTC(year, month, day - 1));
  const end = new Date(Date.UTC(year, month, day) - 1);
  return { start, end, date: start.toISOString().slice(0, 10) };
}
