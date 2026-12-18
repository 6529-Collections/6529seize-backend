import { CustomApiCompliantException } from '@/exceptions';

/**
 * Only a committed create can return this receipt. The signed event still
 * needs finalizing when the response could not be hydrated. Keep the lookup
 * private to the invocation and expose IDs only after a fresh access check.
 */
export class DropSavedRefreshException extends CustomApiCompliantException {
  readonly matchesCommittedDrop: (candidate: string) => boolean;

  constructor(dropId: string, visibleWaveId?: string) {
    super(
      409,
      'Your drop was posted. Refresh to see it.',
      'DROP_SAVED_REFRESH',
      visibleWaveId ? { drop_id: dropId, wave_id: visibleWaveId } : undefined
    );
    this.matchesCommittedDrop = (candidate) => candidate === dropId;
  }
}
