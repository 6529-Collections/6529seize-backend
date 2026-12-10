import {
  COMPETITIONS_TABLE,
  WAVES_CHAIN_MIRROR_WAVES_TABLE
} from '@/constants';
import {
  CHAIN_INDEX_STATE_TABLE_NAME,
  CHAIN_WAVES_TABLE_NAME,
  IMPORTED_ORIGIN
} from '@/waves-chain-index/waves-chain-mapping';
import { chainWaveIdSql } from '@/waves-scope/waves-scope';
import {
  heldBeforeReadySql,
  SCOPE_CHAIN_TABLE_NAMES,
  scopeChainTables
} from '@/waves-scope/waves-scope-held';

describe('heldBeforeReadySql', () => {
  const all = heldBeforeReadySql({ chainWaves: true, mirrorWaves: true });

  it('reads an imported wave from the index, the mirror and decisions made on the chain', () => {
    expect(all('w.id')).toBe(
      `(not ${chainWaveIdSql('w.id')} and (` +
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
      `(not ${chainWaveIdSql('x.id')} and (exists (select 1 from ${COMPETITIONS_TABLE} cwh_d where cwh_d.wave_id = x.id and cwh_d.chain_id is not null)))`
    );
  });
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
