import { CompetitionEntry } from '@/competitions/competition.types';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import { CustomApiCompliantException } from '@/exceptions';

/**
 * How long after submitting an entry its author may replace the entry's
 * content: 15 minutes from the entry's submitted_at, by the server clock.
 */
export const COMPETITION_ENTRY_EDIT_WINDOW_MS = 15 * 60 * 1000;

export const COMPETITION_ENTRY_EDIT_ERROR_CODES = {
  WINDOW_CLOSED: 'COMPETITION_ENTRY_EDIT_WINDOW_CLOSED',
  NOT_AUTHOR: 'COMPETITION_ENTRY_EDIT_NOT_AUTHOR',
  NOT_ACTIVE: 'COMPETITION_ENTRY_EDIT_NOT_ACTIVE',
  WAVE_MOVED: 'COMPETITION_ENTRY_EDIT_WAVE_MOVED'
} as const;

/** The moment the entry's edit window closes (exclusive). */
export function competitionEntryEditDeadline(
  entry: Pick<CompetitionEntry, 'submitted_at'>
): number {
  return Number(entry.submitted_at) + COMPETITION_ENTRY_EDIT_WINDOW_MS;
}

/**
 * Only the entry's author may edit it, only while it is active, and only
 * before 15:00 has passed since it was submitted: at exactly 15:00 the
 * window is closed.
 */
export function assertCompetitionEntryEditable(
  entry: Pick<CompetitionEntry, 'submitter_id' | 'status' | 'submitted_at'>,
  actorId: string,
  now: number
): void {
  if (entry.submitter_id !== actorId)
    throw new CustomApiCompliantException(
      403,
      'Only the author can edit this submission',
      COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_AUTHOR
    );
  if (entry.status !== CompetitionEntryStatus.ACTIVE)
    throw new CustomApiCompliantException(
      409,
      'Only active submissions can be edited',
      COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_ACTIVE
    );
  const deadline = competitionEntryEditDeadline(entry);
  // Fails closed: an unreadable submission time never keeps the window open.
  if (!Number.isFinite(deadline) || now >= deadline)
    throw new CustomApiCompliantException(
      403,
      'Submissions can be edited only in the first 15 minutes after submitting',
      COMPETITION_ENTRY_EDIT_ERROR_CODES.WINDOW_CLOSED
    );
}

/** An edit resets votes, so a proxy never makes it for the artist. */
export function competitionEntryEditByProxy(): never {
  throw new CustomApiCompliantException(
    403,
    'Edit your submission from your own profile, not through a proxy',
    COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_AUTHOR
  );
}

/** Entries of a wave that moved to the 6529 Network keep their votes on chain. */
export function competitionEntryEditWaveMoved(): never {
  throw new CustomApiCompliantException(
    409,
    'This wave moved to the 6529 Network, so its submissions cannot be edited here',
    COMPETITION_ENTRY_EDIT_ERROR_CODES.WAVE_MOVED
  );
}
