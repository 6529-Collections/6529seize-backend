import {
  COMPETITIONS_TABLE,
  WAVES_CHAIN_MIRROR_WAVES_TABLE
} from '@/constants';
import { DbQueryOptions } from '@/db-query.options';
import { SqlExecutor } from '@/sql-executor';
import {
  CHAIN_INDEX_STATE_TABLE_NAME,
  CHAIN_WAVES_TABLE_NAME,
  IMPORTED_ORIGIN
} from '@/waves-chain-index/waves-chain-mapping';
import { chainWaveIdSql, isChainWaveId } from '@/waves-scope/waves-scope';

/**
 * The tables the waves scope reads besides 6529.io's own: the chain index's
 * state and its chain_waves, and the chain mirror's record of the waves it
 * wrote. Each comes with its own deploy, so any may be missing.
 */
export const SCOPE_CHAIN_TABLE_NAMES: readonly string[] = [
  CHAIN_INDEX_STATE_TABLE_NAME,
  CHAIN_WAVES_TABLE_NAME,
  WAVES_CHAIN_MIRROR_WAVES_TABLE
];

/** Which of SCOPE_CHAIN_TABLE_NAMES exist. */
export interface ScopeChainTables {
  readonly indexState: boolean;
  readonly chainWaves: boolean;
  readonly mirrorWaves: boolean;
}

/**
 * Which of SCOPE_CHAIN_TABLE_NAMES exist, asked of the data dictionary in
 * one statement, so a missing table is no failed statement.
 */
export async function scopeChainTables(
  db: Pick<SqlExecutor, 'execute'>,
  options?: DbQueryOptions
): Promise<ScopeChainTables> {
  const rows = await db.execute<{ name: string }>(
    `select table_name as name from information_schema.tables where table_schema = database() and table_name in (:names)`,
    { names: SCOPE_CHAIN_TABLE_NAMES },
    options
  );
  const names = new Set(rows.map((row) => String(row.name).toLowerCase()));
  return {
    indexState: names.has(CHAIN_INDEX_STATE_TABLE_NAME),
    chainWaves: names.has(CHAIN_WAVES_TABLE_NAME),
    mirrorWaves: names.has(WAVES_CHAIN_MIRROR_WAVES_TABLE)
  };
}

/**
 * The SQL condition "the chain already holds the 6529.io wave whose id is
 * idSql", as 6529.io's own tables show it, for the waves scope while its
 * rule decides (ChainStateSql.heldBeforeReadySql): before the switch-on,
 * and after it until the chain index is ready. The id is a chain id (the
 * wave was made on the chain), or one of these holds:
 * 1. a chain_waves row names it as imported (origin legacy, legacy_id), on
 *    any network: the index's reading, whole or not yet;
 * 2. the chain mirror has a record of it (waves_chain_mirror_waves): it
 *    wrote, or holds back, the chain's policy for the wave;
 * 3. a decision made on the chain is in it (competitions.chain_id is set).
 *    Only the chain mirror sets that column, when it writes such a
 *    decision (nativeCompetitionRecord, src/waves-chain-mirror). Nothing
 *    sets it on an imported decision: the live mirror writes no imported
 *    decision's row, a rebuild writes one without it, 6529.io's own
 *    create leaves it null and its edits write back the value they read.
 *    The chain names an imported decision in chain_decisions.legacy_id
 *    instead, and the wave it is in by term 1.
 * Terms 1 and 2 only when their tables exist (`tables`). The chain id
 * needs no table: a wave the mirror made from the chain has its chain id
 * as its id, and its created_at is the chain's, after the freeze, so
 * without this it would read as staying and take 6529.io's own writes
 * before the switch-on. None of these needs the index to be ready: while
 * the rule decides, a held wave can only read as moving, never as open,
 * and a wave the import named, the mirror wrote or the chain made did
 * move. Each term has subquery aliases of its own (cwh_*), so the
 * condition nests in the rule's walk up the parents. In the TypeScript
 * form, chainHeld below gives ScopeWave.chain_held the same way: true for
 * a chain id, whatever the tables say.
 */
export function heldBeforeReadySql(
  tables: Pick<ScopeChainTables, 'chainWaves' | 'mirrorWaves'>
): (idSql: string) => string {
  return (idSql) => {
    const terms = [
      ...(tables.chainWaves
        ? [
            `exists (select 1 from ${CHAIN_WAVES_TABLE_NAME} cwh_l where cwh_l.legacy_id = ${idSql} and cwh_l.origin = '${IMPORTED_ORIGIN}')`
          ]
        : []),
      ...(tables.mirrorWaves
        ? [
            `exists (select 1 from ${WAVES_CHAIN_MIRROR_WAVES_TABLE} cwh_m where cwh_m.wave_id = ${idSql})`
          ]
        : []),
      `exists (select 1 from ${COMPETITIONS_TABLE} cwh_d where cwh_d.wave_id = ${idSql} and cwh_d.chain_id is not null)`
    ];
    return `(${chainWaveIdSql(idSql)} or (${terms.join(' or ')}))`;
  };
}

/**
 * ScopeWave.chain_held for the wave `waveId` in the TypeScript form, as
 * heldBeforeReadySql reads it: true for a chain id, whatever the tables
 * say; otherwise `heldByTables`, whether one of its table terms holds.
 * The one place the TypeScript form counts a wave made on the chain as
 * held, so a caller can't leave the chain id out.
 */
export function chainHeld(waveId: string, heldByTables: boolean): boolean {
  return isChainWaveId(waveId) || heldByTables;
}
