import { LEGACY_NATIVE_PRIMARY_SQL } from '@/competitions/legacy-competition-get-facade';
import {
  isLegacyPrimaryRow,
  LEGACY_PRIMARY_SQL,
  NOT_LEGACY_PRIMARY_SQL
} from './waves-chain-mirror.legacy-primary';
import { mirrorPlannedRows } from './waves-chain-mirror.legacy-rows';

const WAVE = '00000000-0000-4000-8000-0000000000a0';
const OTHER_WAVE = '00000000-0000-4000-8000-0000000000a1';

describe("a wave's legacy primary: the mirror's one rule", () => {
  it('is a competition whose legacy wave is its own wave, not one naming another wave or none', () => {
    expect(isLegacyPrimaryRow({ wave_id: WAVE, legacy_wave_id: WAVE })).toBe(
      true
    );
    expect(
      isLegacyPrimaryRow({ wave_id: WAVE, legacy_wave_id: OTHER_WAVE })
    ).toBe(false);
    expect(isLegacyPrimaryRow({ wave_id: WAVE, legacy_wave_id: null })).toBe(
      false
    );
  });

  it("is 6529.io's own SQL comparison, with its complement over the same expression", () => {
    expect(LEGACY_PRIMARY_SQL).toBe(LEGACY_NATIVE_PRIMARY_SQL);
    expect(LEGACY_PRIMARY_SQL.replace(/\s/g, '')).toBe(
      'c.legacy_wave_id=c.wave_id'
    );
    expect(NOT_LEGACY_PRIMARY_SQL).toBe(
      `not coalesce(${LEGACY_PRIMARY_SQL}, false)`
    );
  });

  it("splits an imported decision's planned rows by it", () => {
    const planned = mirrorPlannedRows({ switchAt: 1 });
    const byRule = planned
      .filter((r) => r.where.includes(LEGACY_PRIMARY_SQL))
      .map((r) => ({
        table: r.table,
        rows: r.rows,
        primary: !r.where.includes(NOT_LEGACY_PRIMARY_SQL)
      }));
    expect(byRule).toEqual([
      {
        table: 'competition_outcomes',
        rows: "imported waves' primary decisions",
        primary: true
      },
      {
        table: 'competition_outcome_distribution_items',
        rows: "imported waves' primary decisions",
        primary: true
      },
      {
        table: 'competition_outcomes',
        rows: 'other imported decisions',
        primary: false
      },
      {
        table: 'competition_entries',
        rows: "entries of imported decisions that aren't a wave's primary",
        primary: false
      }
    ]);
    expect(planned.map((r) => r.where).join('\n')).not.toMatch(
      /legacy_wave_id is (not )?null/
    );
  });
});
