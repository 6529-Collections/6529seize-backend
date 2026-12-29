import {
  displayedSeasonNumberFromIndex,
  getSeasonIndexForDate,
  getSeasonStartDate,
  isMintEligibleUtcDay,
  startOfUtcDay
} from '@/memes-calendar';
import { BadRequestException } from '@/exceptions';

const DAY = 86_400_000;
const LAUNCH_DAY = Date.UTC(2027, 0, 1);
const MINT_TIME = (15 * 60 + 40) * 60_000;
const MAX_SEASONS = 16;

export interface RangeSelection {
  cards?: number;
  seasons?: number;
  season_number?: number;
}

// Count the original covered dates for each copy, never the quantity or unexpired tail.
export function hasPriority(cardCount: number) {
  return cardCount >= 39;
}

function rollingEnd(first: Date, seasons: number) {
  const month = first.getUTCMonth() + seasons * 3;
  const year = first.getUTCFullYear();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(first.getUTCDate(), lastDay));
}

function firstOpenDay(now: number) {
  if (!Number.isFinite(new Date(now).getTime())) {
    throw new BadRequestException('Invalid trial time.');
  }
  const candidate = Math.max(
    LAUNCH_DAY,
    startOfUtcDay(new Date(now)).getTime() + 2 * DAY
  );
  for (let day = candidate; day <= candidate + 31 * DAY; day += DAY) {
    if (isMintEligibleUtcDay(new Date(day))) return day;
  }
  throw new Error('No upcoming Meme release');
}

function validateSelection({ cards, seasons, season_number }: RangeSelection) {
  const selectors = [cards, seasons, season_number].filter(
    (n) => n !== undefined
  );
  if (
    selectors.length !== 1 ||
    !Number.isSafeInteger(selectors[0]) ||
    (selectors[0] ?? 0) < 1
  ) {
    throw new BadRequestException(
      'Choose one positive card count, season number or rolling term.'
    );
  }
  if (seasons !== undefined && seasons > MAX_SEASONS) {
    throw new BadRequestException('Choose 1 to 16 rolling seasons.');
  }
}

// The trial projects protocol times. Legacy calendar hours and flex cutoffs stay unchanged.
export function committedRange(now: number, selection: RangeSelection) {
  validateSelection(selection);
  const { cards, seasons, season_number } = selection;
  const first = firstOpenDay(now);
  const start = new Date(first);
  const index = getSeasonIndexForDate(new Date(Math.max(now, LAUNCH_DAY)));
  const current_season = displayedSeasonNumberFromIndex(index);
  const end = getSeasonStartDate(index + 1).getTime();
  const firstIndex = getSeasonIndexForDate(start);
  // Once the last cutoff passes, only an explicit selection of the next named
  // season can book that season. An old request never rolls forward.
  if (
    season_number !== undefined &&
    season_number !== displayedSeasonNumberFromIndex(firstIndex)
  ) {
    throw new BadRequestException(
      'This named season is unavailable. Refresh the preview.'
    );
  }
  const horizon = rollingEnd(start, MAX_SEASONS);
  const until =
    season_number !== undefined
      ? getSeasonStartDate(firstIndex + 1).getTime()
      : rollingEnd(start, seasons ?? MAX_SEASONS);
  const mint_dates: string[] = [];
  let max_cards = 0;
  let remaining_cards = 0;
  for (let day = first; day < horizon; day += DAY) {
    if (!isMintEligibleUtcDay(new Date(day))) continue;
    max_cards++;
    if (day < end) remaining_cards++;
    if (day < until && (cards === undefined || max_cards <= cards)) {
      mint_dates.push(new Date(day + MINT_TIME).toISOString());
    }
  }
  if (cards !== undefined && cards > max_cards) {
    throw new BadRequestException(`Choose 1 to ${max_cards} cards.`);
  }
  return { mint_dates, max_cards, current_season, remaining_cards };
}

export function committedSchedule(now: number, seasons: number): string[] {
  return committedRange(now, { seasons }).mint_dates;
}

export function commitmentCutoff(mint: string): number {
  return startOfUtcDay(new Date(mint)).getTime() - DAY;
}
