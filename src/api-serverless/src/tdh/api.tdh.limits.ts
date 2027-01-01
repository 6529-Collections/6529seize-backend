import { DEFAULT_MAX_SIZE } from '@/api/page-request';
import { BadRequestException } from '@/exceptions';

/** Largest page served as JSON; larger requests are clamped. */
export const MAX_TDH_JSON_PAGE_SIZE = DEFAULT_MAX_SIZE;
/**
 * Row limit for the `download_all` CSV export of the whole leaderboard. It
 * is far above the number of consolidations and only bounds the query.
 */
export const MAX_TDH_CSV_ROWS = 100_000;
/** Most comma-separated terms accepted in `search`. */
export const MAX_TDH_SEARCH_TERMS = 50;

export function assertSearchTermLimit(search: unknown) {
  if (typeof search !== 'string') {
    return;
  }
  if (search.split(',').length > MAX_TDH_SEARCH_TERMS) {
    throw new BadRequestException(
      `search accepts at most ${MAX_TDH_SEARCH_TERMS} comma-separated terms`
    );
  }
}
