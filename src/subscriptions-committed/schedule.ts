import { isMintEligibleUtcDay, startOfUtcDay } from '@/memes-calendar';
import { BadRequestException } from '@/exceptions';

const DAY = 86_400_000;
const LAUNCH_DAY = Date.UTC(2027, 0, 1);
const MINT_TIME = (15 * 60 + 40) * 60_000;

// The trial projects protocol times. Legacy calendar hours and flex cutoffs stay unchanged.
export function committedSchedule(now: number, seasons: number): string[] {
  if (![1, 4, 16].includes(seasons)) {
    throw new BadRequestException('Choose one, four or sixteen seasons.');
  }
  const candidate = Math.max(
    LAUNCH_DAY,
    startOfUtcDay(new Date(now)).getTime() + 2 * DAY
  );
  // Bound the search if the calendar cannot supply an opening.
  let first = candidate;
  while (!isMintEligibleUtcDay(new Date(first))) {
    first += DAY;
    if (first - candidate > 31 * DAY) {
      throw new Error('No upcoming Meme release');
    }
  }
  const start = new Date(first);
  const month = start.getUTCMonth() + seasons * 3;
  const year = start.getUTCFullYear();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const until = Date.UTC(year, month, Math.min(start.getUTCDate(), lastDay));
  const dates: string[] = [];
  for (let day = first; day < until; day += DAY) {
    if (isMintEligibleUtcDay(new Date(day))) {
      dates.push(new Date(day + MINT_TIME).toISOString());
    }
  }
  return dates;
}

export function commitmentCutoff(mint: string): number {
  return startOfUtcDay(new Date(mint)).getTime() - DAY;
}
