import fc from 'fast-check';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import {
  assertCompetitionEntryEditable,
  COMPETITION_ENTRY_EDIT_ERROR_CODES,
  COMPETITION_ENTRY_EDIT_WINDOW_MS,
  competitionEntryEditDeadline
} from './competition-entry-edit-window';

const submittedAt = 1_800_000_000_000;
const entry = {
  submitter_id: 'author',
  status: CompetitionEntryStatus.ACTIVE,
  submitted_at: submittedAt
};

// Only a refusal with a code is an expected outcome: any other exception
// fails the test instead of reading as an accepted edit.
function codeOf(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code !== 'string') throw error;
    return code;
  }
}

describe('competition entry edit window', () => {
  it('is 15 minutes from submitted_at', () => {
    expect(COMPETITION_ENTRY_EDIT_WINDOW_MS).toBe(900_000);
    expect(competitionEntryEditDeadline(entry)).toBe(submittedAt + 900_000);
  });

  it('accepts an edit up to 14:59.999 and refuses it at 15:00 and after', () => {
    expect(
      codeOf(() => assertCompetitionEntryEditable(entry, 'author', submittedAt))
    ).toBeUndefined();
    expect(
      codeOf(() =>
        assertCompetitionEntryEditable(entry, 'author', submittedAt + 899_999)
      )
    ).toBeUndefined();
    for (const elapsed of [900_000, 900_001, 3_600_000]) {
      expect(
        codeOf(() =>
          assertCompetitionEntryEditable(entry, 'author', submittedAt + elapsed)
        )
      ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.WINDOW_CLOSED);
    }
  });

  it('decides by elapsed time alone for any submission time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4_000_000_000_000 }),
        fc.integer({ min: 0, max: 2 * COMPETITION_ENTRY_EDIT_WINDOW_MS }),
        (submitted, elapsed) => {
          const code = codeOf(() =>
            assertCompetitionEntryEditable(
              { ...entry, submitted_at: submitted },
              'author',
              submitted + elapsed
            )
          );
          return elapsed < COMPETITION_ENTRY_EDIT_WINDOW_MS
            ? code === undefined
            : code === COMPETITION_ENTRY_EDIT_ERROR_CODES.WINDOW_CLOSED;
        }
      )
    );
  });

  it('reads a submission time stored as a string and fails closed without one', () => {
    const stored = { ...entry, submitted_at: String(submittedAt) as never };
    expect(
      codeOf(() =>
        assertCompetitionEntryEditable(stored, 'author', submittedAt + 899_999)
      )
    ).toBeUndefined();
    expect(
      codeOf(() =>
        assertCompetitionEntryEditable(stored, 'author', submittedAt + 900_000)
      )
    ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.WINDOW_CLOSED);
    for (const missing of [undefined, null, 'not-a-time']) {
      expect(
        codeOf(() =>
          assertCompetitionEntryEditable(
            { ...entry, submitted_at: missing as never },
            'author',
            submittedAt
          )
        )
      ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.WINDOW_CLOSED);
    }
  });

  it("refuses someone else's entry, even inside the window", () => {
    expect(
      codeOf(() =>
        assertCompetitionEntryEditable(entry, 'someone-else', submittedAt)
      )
    ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_AUTHOR);
  });

  it.each([
    CompetitionEntryStatus.WINNER,
    CompetitionEntryStatus.WITHDRAWN,
    CompetitionEntryStatus.DISQUALIFIED
  ])('refuses a %s entry', (status) => {
    expect(
      codeOf(() =>
        assertCompetitionEntryEditable(
          { ...entry, status },
          'author',
          submittedAt
        )
      )
    ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_ACTIVE);
  });
});
