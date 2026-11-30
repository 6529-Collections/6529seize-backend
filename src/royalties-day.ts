/** The UTC day a royalties run reports on, and its bounds. */
export interface RoyaltiesDay {
  /** The day's first millisecond (00:00:00.000 UTC). */
  readonly start: Date;
  /** The day's last millisecond (23:59:59.999 UTC). */
  readonly end: Date;
  /** YYYY-MM-DD, as the published report and its upload row are named. */
  readonly formatted: string;
}

/**
 * The day before `now` in UTC. Going back a day crosses month and year
 * boundaries on its own: on 1 December it is 30 November, and on 1 January
 * the last day of the previous year.
 */
export function royaltiesDay(now: Date): RoyaltiesDay {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1)
  );
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
  const year = start.getUTCFullYear();
  const month = String(start.getUTCMonth() + 1).padStart(2, '0');
  const day = String(start.getUTCDate()).padStart(2, '0');
  return { start, end, formatted: `${year}-${month}-${day}` };
}
