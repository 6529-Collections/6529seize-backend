import { createHash } from 'node:crypto';

/**
 * `profiles` is keyed by normalised_handle; external_id (the profile id) is
 * only indexed, so one profile id can have two rows, for example a real
 * handle and a stray `id-<wallet>` placeholder. The mirror can't write such
 * a profile, so it sets the identity aside ("parks" it) instead of failing
 * on it every run, and tries it again when the rows change or once a day.
 */

/** The columns of a profiles row that its fingerprint covers. */
export interface ProfileRowKey {
  readonly normalised_handle: string;
  readonly handle: string;
  readonly primary_wallet: string;
  /**
   * The row's updated_at as text (both reads cast it the same way, so the
   * fingerprints compare); null when it was never set.
   */
  readonly updated_at?: string | null;
}

/** A parked identity, saved with the mirror's retry list. */
export interface ParkedIdentity {
  /** The principal id (lowercase). */
  readonly key: string;
  /** The profile id whose rows are duplicated. */
  readonly profileId: string;
  /** profileRowsFingerprint of those rows when it last failed on them. */
  readonly fingerprint: string;
  /** When it was first parked (ms). */
  readonly parkedAt: number;
  /** When it was last alerted on, and tried again by time (ms). */
  readonly lastAlertAt: number;
}

/**
 * Without a change to its rows, a parked identity is tried again, and
 * alerted on, once in this long.
 */
export const PARKED_RETRY_MS = 24 * 60 * 60 * 1000;

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * A SHA-256 of each row's normalised handle, handle, primary wallet and
 * updated_at, the rows sorted: it changes when a row is added, removed or
 * edited, and not with the order the rows were read in.
 */
export function profileRowsFingerprint(rows: readonly ProfileRowKey[]): string {
  const parts = rows
    .map((row) =>
      JSON.stringify([
        row.normalised_handle,
        row.handle,
        row.primary_wallet,
        row.updated_at ?? null
      ])
    )
    .sort(compareCodeUnits);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * A profile id with more than one profiles row. Thrown before anything is
 * written for the identity: an update by profile id would give every row
 * the same handle and fail on the table's primary key.
 */
export class DuplicateProfileRowsError extends Error {
  readonly fingerprint: string;

  constructor(
    readonly profileId: string,
    rows: readonly ProfileRowKey[]
  ) {
    const handles = rows
      .map((it) => it.normalised_handle)
      .sort(compareCodeUnits)
      .join(', ');
    super(
      `profile ${profileId} has ${rows.length} rows in profiles (${handles}); it is mirrored once only one is left`
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'DuplicateProfileRowsError';
    this.fingerprint = profileRowsFingerprint(rows);
  }
}

/**
 * A DuplicateProfileRowsError as a value, any other error thrown: the
 * transaction that read the rows ends without the failure its layer logs.
 */
export function duplicateRowsAsValue(
  error: unknown
): DuplicateProfileRowsError {
  if (error instanceof DuplicateProfileRowsError) return error;
  throw error;
}

/**
 * Whether a day has passed since the identity was last alerted on. A last
 * alert after `now` (the clock went back, or a value written wrong) counts
 * as due too, so the identity can't wait for longer than a day.
 */
export function parkedDueByTime(entry: ParkedIdentity, now: number): boolean {
  return now - entry.lastAlertAt >= PARKED_RETRY_MS || now < entry.lastAlertAt;
}

/**
 * Whether a parked identity is tried again this run: its rows' fingerprint
 * now differs from the one it failed on, or a day has passed.
 */
export function parkedIsDue(
  entry: ParkedIdentity,
  fingerprintNow: string,
  now: number
): boolean {
  return fingerprintNow !== entry.fingerprint || parkedDueByTime(entry, now);
}

/**
 * The entry for an identity that failed on duplicate rows (again), and
 * whether to alert: on the first failure, then at most once a day. It
 * keeps the time it was first parked.
 */
export function parkAgain(
  before: ParkedIdentity | undefined,
  key: string,
  error: DuplicateProfileRowsError,
  now: number
): { entry: ParkedIdentity; alert: boolean } {
  const fields = {
    key,
    profileId: error.profileId,
    fingerprint: error.fingerprint
  };
  if (!before) {
    return {
      alert: true,
      entry: { ...fields, parkedAt: now, lastAlertAt: now }
    };
  }
  const alert = parkedDueByTime(before, now);
  return {
    alert,
    entry: {
      ...fields,
      parkedAt: before.parkedAt,
      lastAlertAt: alert ? now : before.lastAlertAt
    }
  };
}

function isParkedIdentity(value: unknown): value is ParkedIdentity {
  const it = value as Record<string, unknown> | null;
  return (
    typeof it === 'object' &&
    it !== null &&
    typeof it.key === 'string' &&
    typeof it.profileId === 'string' &&
    typeof it.fingerprint === 'string' &&
    Number.isFinite(it.parkedAt) &&
    Number.isFinite(it.lastAlertAt)
  );
}

/**
 * The parked list of a saved retry list (missing in one saved before it
 * existed). Entries that can't be read are dropped: such an identity is on
 * no list until a feed page or a full sync reaches it, which parks it
 * again if its rows are still duplicated.
 */
export function parkedListOf(value: unknown): ParkedIdentity[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isParkedIdentity).map((it) => ({
    key: it.key.toLowerCase(),
    profileId: it.profileId,
    fingerprint: it.fingerprint,
    parkedAt: it.parkedAt,
    lastAlertAt: it.lastAlertAt
  }));
}
