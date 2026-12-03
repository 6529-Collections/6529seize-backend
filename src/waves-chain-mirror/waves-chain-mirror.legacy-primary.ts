import { LEGACY_NATIVE_PRIMARY_SQL } from '@/competitions/legacy-competition-get-facade';

/**
 * Whether a competition is its wave's legacy primary: its legacy_wave_id
 * is its own wave_id. This is 6529.io's rule (the legacy GET facade's
 * LEGACY_NATIVE_PRIMARY_SQL, the runtime's legacy_primary when it records
 * a vote, and the vote Activity writer's filter), and the mirror reads a
 * competitions row by it everywhere. A null legacy_wave_id, or one naming
 * another wave, is not one.
 *
 * Writing an imported decision's row, the mirror sets the column by its
 * id instead (isPrimaryOf in waves-chain-mirror.legacy-rows.ts: the id
 * 6529.io derives from the wave's), to the wave or to null, so the row it
 * writes is read back by this rule as that id says.
 *
 * Here: the rule in SQL, over a competitions row aliased `c`.
 */
export const LEGACY_PRIMARY_SQL = LEGACY_NATIVE_PRIMARY_SQL;

/** Its complement in SQL over `c`: a null legacy wave is not one either. */
export const NOT_LEGACY_PRIMARY_SQL = `not coalesce(${LEGACY_PRIMARY_SQL}, false)`;

/** The rule over a competitions row the mirror holds before writing it. */
export function isLegacyPrimaryRow(row: {
  readonly wave_id: string;
  readonly legacy_wave_id: string | null;
}): boolean {
  return row.legacy_wave_id !== null && row.legacy_wave_id === row.wave_id;
}
