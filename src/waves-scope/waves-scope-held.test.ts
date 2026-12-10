import {
  COMPETITIONS_TABLE,
  WAVES_CHAIN_MIRROR_WAVES_TABLE
} from '@/constants';
import {
  CHAIN_INDEX_STATE_TABLE_NAME,
  CHAIN_WAVES_TABLE_NAME,
  IMPORTED_ORIGIN
} from '@/waves-chain-index/waves-chain-mapping';
import {
  chainWaveIdSql,
  HELD_BEFORE_READY_COLUMN,
  wavesScopeSql
} from '@/waves-scope/waves-scope';
import {
  heldBeforeReadySql,
  SCOPE_CHAIN_TABLE_NAMES,
  scopeChainTables
} from '@/waves-scope/waves-scope-held';

describe('heldBeforeReadySql', () => {
  const all = heldBeforeReadySql({ chainWaves: true, mirrorWaves: true });

  it('reads a chain id, and an imported wave from the index, the mirror and decisions made on the chain', () => {
    expect(all('w.id')).toBe(
      `(${chainWaveIdSql('w.id')} or (` +
        `exists (select 1 from ${CHAIN_WAVES_TABLE_NAME} cwh_l where cwh_l.legacy_id = w.id and cwh_l.origin = '${IMPORTED_ORIGIN}') or ` +
        `exists (select 1 from ${WAVES_CHAIN_MIRROR_WAVES_TABLE} cwh_m where cwh_m.wave_id = w.id) or ` +
        `exists (select 1 from ${COMPETITIONS_TABLE} cwh_d where cwh_d.wave_id = w.id and cwh_d.chain_id is not null)))`
    );
  });

  it('counts chain_waves rows on any network', () => {
    expect(all('w.id')).not.toContain('network');
  });

  it('reads only the tables that exist', () => {
    const noIndex = heldBeforeReadySql({
      chainWaves: false,
      mirrorWaves: true
    })('x.id');
    expect(noIndex).not.toContain(CHAIN_WAVES_TABLE_NAME);
    expect(noIndex).toContain(`from ${WAVES_CHAIN_MIRROR_WAVES_TABLE} cwh_m`);
    const neither = heldBeforeReadySql({
      chainWaves: false,
      mirrorWaves: false
    })('x.id');
    expect(neither).toBe(
      `(${chainWaveIdSql('x.id')} or (exists (select 1 from ${COMPETITIONS_TABLE} cwh_d where cwh_d.wave_id = x.id and cwh_d.chain_id is not null)))`
    );
  });

  it('counts a chain id as held whichever tables exist, none included', () => {
    for (const chainWaves of [true, false]) {
      for (const mirrorWaves of [true, false]) {
        const held = heldBeforeReadySql({ chainWaves, mirrorWaves })('y.id');
        expect(held.startsWith(`(${chainWaveIdSql('y.id')} or (`)).toBe(true);
        expect(held).not.toContain(`not ${chainWaveIdSql('y.id')}`);
      }
    }
  });

  it.each([
    ['before the switch-on', { switchedOn: false as const }],
    [
      'after it, until the index is ready',
      { switchedOn: true as const, heldSql: null }
    ]
  ])(
    'reads a wave made on the chain as held, %s: on the wave and in the walk up',
    (_name, chain) => {
      const sql = wavesScopeSql('w', { ...chain, heldBeforeReadySql: all });
      expect(sql.select).toContain(
        `${all('w.id')} as ${HELD_BEFORE_READY_COLUMN}`
      );
      expect(sql.stays).toContain(all('w.id'));
      expect(sql.stays).toContain(all('w_aw.id'));
    }
  );
});

describe('scopeChainTables', () => {
  it('asks the data dictionary once for the three tables, and says which exist', async () => {
    const execute = jest.fn(async (..._args: unknown[]) => [
      { name: CHAIN_INDEX_STATE_TABLE_NAME },
      { name: WAVES_CHAIN_MIRROR_WAVES_TABLE.toUpperCase() }
    ]);
    const options = {};
    expect(await scopeChainTables({ execute } as any, options)).toEqual({
      indexState: true,
      chainWaves: false,
      mirrorWaves: true
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('from information_schema.tables'),
      { names: SCOPE_CHAIN_TABLE_NAMES },
      options
    );
    expect(SCOPE_CHAIN_TABLE_NAMES).toEqual([
      CHAIN_INDEX_STATE_TABLE_NAME,
      CHAIN_WAVES_TABLE_NAME,
      WAVES_CHAIN_MIRROR_WAVES_TABLE
    ]);
  });
});
