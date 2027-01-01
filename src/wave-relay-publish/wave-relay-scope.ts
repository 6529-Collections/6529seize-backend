import { WAVES_TABLE } from '@/constants';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import { Logger } from '@/logging';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';
import {
  ChainIndexProgress,
  chainIndexProgress,
  expectedChainNetwork,
  waveOnChainSql
} from '@/waves-chain-index/waves-chain-mapping';
import {
  NO_RECORDS_WAVE,
  readRecordsWaveSetting,
  RecordsWaveSetting,
  SCOPE_SQL_PARAMS,
  wavesScopeSql
} from '@/waves-scope/waves-scope';
import {
  heldBeforeReadySql,
  ScopeChainTables,
  scopeChainTables
} from '@/waves-scope/waves-scope-held';

/**
 * Which waves' drops go to the 6529 relays: only waves that move to the
 * 6529 chain. A wave that stays on 6529.io keeps its drops on 6529.io,
 * served from MySQL, and they are never published.
 *
 * - Before the switch-on (WAVES_SWITCH_ON_AT, FEATURE_WAVES_ON_CHAIN) the
 *   rule decides (src/waves-scope): a direct message, the records wave, a
 *   members-only wave, a wave that uses a hidden or private group, one made
 *   after the freeze, and a subwave of any of these stay. Mode `rule`.
 *   Publishing (wave-relay-publish.ts) and the device signature requirement
 *   don't start before the switch-on, so neither acts on this mode.
 * - After the switch-on, once the chain index has finished a full read (on
 *   the chain's network, WAVES_SETTLEMENT_NETWORK_ID, when set), the chain
 *   decides: a wave stays unless the chain holds it, and a direct message
 *   and the records wave stay always. Mode `chain`.
 * - After the switch-on and before that full read: mode `hold`. The
 *   publisher reads nothing (its cursor waits, so no event is passed over)
 *   and warns each run with the reason. The API reads the rule, with a wave
 *   made on the chain counted as moved, and a wave the chain already holds
 *   as 6529.io's own tables show it (src/waves-scope/waves-scope-held.ts)
 *   keeping only direct_message and records_wave, so a moving or held wave
 *   still needs signatures.
 */
export type RelayScopeMode = 'rule' | 'hold' | 'chain';

const logger = Logger.get('WAVE_RELAY_SCOPE');

export const WAVES_SWITCH_ON_AT_ENV = 'WAVES_SWITCH_ON_AT';
export const WAVES_ON_CHAIN_FLAG_ENV = 'FEATURE_WAVES_ON_CHAIN';
export const WAVES_FREEZE_AT_ENV = 'WAVES_FREEZE_AT';
export const RECORDS_WAVE_ENV = 'SIGNED_RECORDS_WAVE_ID';
export { NO_RECORDS_WAVE };
export type { RecordsWaveSetting };

const ISO_UTC =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]00:00)$/;
const END_OF_DAY = /T24:00(?::00(?:\.0{1,3})?)?(?:Z|[+-]00:00)$/;
const EARLIEST_MS = Date.UTC(2020, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);
const isTime = (millis: number) =>
  Number.isFinite(millis) && millis >= EARLIEST_MS && millis < LATEST_MS;

/**
 * A time as the waves freeze reads WAVES_FREEZE_AT (ISO 8601 UTC, or Unix
 * milliseconds, from 2020 to 2099; 24:00 is the next day's 00:00; a day
 * that doesn't exist is no time): `undefined` when unset, `null` when it is
 * not such a time.
 */
export function parseSwitchOnAt(
  raw: string | undefined
): number | null | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (/^\d{1,16}$/.test(value)) {
    const millis = Number(value);
    return isTime(millis) ? millis : null;
  }
  if (!ISO_UTC.test(value)) return null;
  const millis = Date.parse(value);
  const day = value.slice(0, 10);
  const [year, month, date] = day.split('-').map(Number);
  if (
    !isTime(millis) ||
    new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10) !== day
  ) {
    return null;
  }
  if (END_OF_DAY.test(value)) return millis;
  return new Date(millis).toISOString().slice(0, 10) === day ? millis : null;
}

let warnedAboutSwitchOnAt = false;

/**
 * Whether waves have switched on on the 6529 chain: FEATURE_WAVES_ON_CHAIN
 * is `true`, or the time in WAVES_SWITCH_ON_AT has come. A
 * WAVES_SWITCH_ON_AT that is not a time does not switch on, and is logged
 * once. The waves freeze reads the same settings the same way.
 */
export function wavesSwitchedOn(
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowMillis: number = Date.now()
): boolean {
  if (env[WAVES_ON_CHAIN_FLAG_ENV] === 'true') return true;
  const raw = env[WAVES_SWITCH_ON_AT_ENV];
  const at = parseSwitchOnAt(raw);
  if (at === undefined) return false;
  if (at === null) {
    if (!warnedAboutSwitchOnAt) {
      warnedAboutSwitchOnAt = true;
      logger.error(
        `[${WAVES_SWITCH_ON_AT_ENV} IS NOT A UTC TIME] [VALUE ${raw}] [NOT SWITCHED ON]`
      );
    }
    return false;
  }
  return nowMillis >= at;
}

/**
 * SIGNED_RECORDS_WAVE_ID, read as the shared module reads it: the records
 * wave's id, `none` in any case (there is none, on purpose), or unset.
 */
export function recordsWaveSetting(
  env: Readonly<Record<string, string | undefined>> = process.env
): RecordsWaveSetting {
  return readRecordsWaveSetting(env);
}

let toldAboutRecordsWave = false;

/**
 * The records wave's id for the SQL form, or null for none and for unset
 * (each logged once a cold start: none as information, unset as an error).
 */
export function recordsWaveId(
  env: Readonly<Record<string, string | undefined>> = process.env
): string | null {
  const setting = recordsWaveSetting(env);
  if (setting.kind === 'id') return setting.id;
  if (!toldAboutRecordsWave) {
    toldAboutRecordsWave = true;
    if (setting.kind === 'none') {
      logger.info(`[${RECORDS_WAVE_ENV} IS none] [NO RECORDS WAVE]`);
    } else {
      logger.error(
        `[${RECORDS_WAVE_ENV} IS NOT SET] [NO WAVE STAYS AS THE RECORDS WAVE] [SET IT, OR TO none WHEN THERE IS NONE]`
      );
    }
  }
  return null;
}

/**
 * The SQL form's named parameters (SCOPE_SQL_PARAMS): the records wave, and
 * the freeze time from WAVES_FREEZE_AT as milliseconds and as a Date (null
 * when unset or not a time).
 */
export function scopeSqlParamValues(
  records: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env
): Record<string, unknown> {
  const freezeAtMs = parseSwitchOnAt(env[WAVES_FREEZE_AT_ENV]) ?? null;
  return {
    [SCOPE_SQL_PARAMS.records]: records,
    [SCOPE_SQL_PARAMS.freezeAtMs]: freezeAtMs,
    [SCOPE_SQL_PARAMS.freezeAt]:
      freezeAtMs === null ? null : new Date(freezeAtMs)
  };
}

/** Where the move stands for the relays (RelayScopeMode), and why. */
export async function relayScopeMode(
  db: Pick<SqlExecutor, 'execute'>,
  options: DbQueryOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowMillis: number = Date.now()
): Promise<{ mode: RelayScopeMode; progress: ChainIndexProgress | null }> {
  if (!wavesSwitchedOn(env, nowMillis)) return { mode: 'rule', progress: null };
  const progress = await chainIndexProgress(
    db,
    options,
    expectedChainNetwork(env)
  );
  return { mode: progress.ready ? 'chain' : 'hold', progress };
}

const NOT_READY_TEXT: Record<string, string> = {
  no_tables: "THE CHAIN INDEX'S TABLES ARE NOT THERE",
  no_state: 'THE CHAIN INDEX HAS NOT RUN (IS FEATURE_WAVES_CHAIN_INDEX ON?)',
  no_full_read: 'THE CHAIN INDEX HAS NOT FINISHED A FULL READ',
  other_network:
    'THE CHAIN INDEX IS ON ANOTHER NETWORK THAN WAVES_SETTLEMENT_NETWORK_ID'
};

/** Whether a waves row has this id. */
async function waveExists(
  db: Pick<SqlExecutor, 'execute'>,
  options: DbQueryOptions,
  id: string
): Promise<boolean> {
  const rows = await db.execute<{ found: number }>(
    `select 1 as found from ${WAVES_TABLE} where id = :id limit 1`,
    { id },
    options
  );
  return rows.length > 0;
}

/** One publishing run's scope: publish in a mode, or don't, and why. */
export type RelayRunScope =
  | {
      readonly publish: true;
      readonly mode: Exclude<RelayScopeMode, 'hold'>;
      readonly recordsWaveId: string | null;
    }
  | {
      readonly publish: false;
      readonly level: 'warn' | 'error';
      readonly reason: string;
    };

/**
 * Whether this run publishes, and how. Before the switch-on the rule needs
 * the records wave named (its id, or `none`): unset, or an id that names no
 * wave, the records wave would read as a moving wave and its signed drops
 * would go to the relays, so nothing is published and that is an error
 * each run (one read of the waves table a run checks the id). After the
 * switch-on
 * the chain's mapping keeps the records wave off without the setting; until
 * the index's full read the run holds, with a warning each run.
 */
export async function relayRunScope(
  db: Pick<SqlExecutor, 'execute'>,
  options: DbQueryOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowMillis: number = Date.now()
): Promise<RelayRunScope> {
  const { mode, progress } = await relayScopeMode(db, options, env, nowMillis);
  if (mode === 'hold') {
    const why =
      NOT_READY_TEXT[progress?.notReady ?? ''] ??
      'THE CHAIN INDEX IS NOT READY';
    const error = progress?.lastError
      ? ` [INDEX ERROR ${progress.lastError.slice(0, 300)}]`
      : '';
    return {
      publish: false,
      level: 'warn',
      reason: `[WAVE RELAY PUBLISHING HOLDS AFTER THE SWITCH-ON] [${why}]${error} [NOTHING IS PASSED OVER]`
    };
  }
  if (mode === 'rule') {
    const setting = recordsWaveSetting(env);
    if (setting.kind === 'unset') {
      return {
        publish: false,
        level: 'error',
        reason: `[WAVE RELAY PUBLISHING REFUSED] [${RECORDS_WAVE_ENV} IS NOT SET] [THE RECORDS WAVE WOULD GO TO THE RELAYS] [SET IT TO ITS ID, OR TO none WHEN THERE IS NONE]`
      };
    }
    // An id that names no wave (a typo) keeps nothing off the relays: the
    // records wave would read as a moving wave.
    if (setting.kind === 'id' && !(await waveExists(db, options, setting.id))) {
      return {
        publish: false,
        level: 'error',
        reason: `[WAVE RELAY PUBLISHING REFUSED] [${RECORDS_WAVE_ENV} NAMES NO WAVE] [VALUE ${setting.id.slice(0, 100)}] [THE RECORDS WAVE WOULD GO TO THE RELAYS] [SET IT TO ITS ID, OR TO none WHEN THERE IS NONE]`
      };
    }
  }
  return { publish: true, mode, recordsWaveId: recordsWaveId(env) };
}

/**
 * The SQL condition "the waves row `alias` stays on 6529.io": the rule
 * (`rule`), the rule with a chain-made wave moved (`not_ready`: after the
 * switch-on, before the index's full read), or the chain's mapping
 * (`chain`). In `not_ready` a wave the chain already holds
 * (`heldBeforeReady`: heldBeforeReadySql of the chain tables there, or
 * null for none) keeps only direct_message and records_wave, as in the
 * waves scope. Its parameters are scopeSqlParamValues'.
 */
export function stayingWaveSql(alias: string, state: 'rule' | 'chain'): string;
export function stayingWaveSql(
  alias: string,
  state: 'not_ready',
  heldBeforeReady: ((idSql: string) => string) | null
): string;
export function stayingWaveSql(
  alias: string,
  state: 'rule' | 'not_ready' | 'chain',
  heldBeforeReady: ((idSql: string) => string) | null = null
): string {
  if (state === 'rule') return wavesScopeSql(alias).stays;
  if (state === 'chain') {
    return wavesScopeSql(alias, { switchedOn: true, heldSql: waveOnChainSql })
      .stays;
  }
  return wavesScopeSql(alias, {
    switchedOn: true,
    heldSql: null,
    heldBeforeReadySql: heldBeforeReady
  }).stays;
}

/**
 * How long WaveRelayScope keeps a reading of the chain tables with one of
 * them missing; one with all of them is kept for the process. The waves
 * scope keeps its own the same way (CHAIN_NOT_READY_CACHE_MS).
 */
export const CHAIN_TABLES_RECHECK_MS = 30_000;

export class WaveRelayScope extends LazyDbAccessCompatibleService {
  private tablesReading: {
    readonly tables: ScopeChainTables;
    readonly until: number;
  } | null = null;

  /**
   * Whether the wave stays on 6529.io, so its drops never go to the relays
   * (stayingWaveSql). Read on the writer. False for a wave with no row.
   * Until the index's full read after the switch-on, it also reads which
   * chain tables exist (scopeChainTables), for what the chain holds.
   */
  async staysOnSite(waveId: string): Promise<boolean> {
    const options = { forcePool: DbPoolName.WRITE };
    const { mode } = await relayScopeMode(this.db, options);
    const staying =
      mode === 'hold'
        ? stayingWaveSql(
            'w',
            'not_ready',
            heldBeforeReadySql(await this.chainTables(options))
          )
        : stayingWaveSql('w', mode);
    const row = await this.db.oneOrNull<{ stays: number | string }>(
      `select ${staying} as stays
         from ${WAVES_TABLE} w where w.id = :waveId`,
      { waveId, ...scopeSqlParamValues(recordsWaveId()) },
      options
    );
    return row !== null && Number(row.stays) === 1;
  }

  /** scopeChainTables, kept as CHAIN_TABLES_RECHECK_MS says. */
  private async chainTables(
    options: DbQueryOptions
  ): Promise<ScopeChainTables> {
    const now = Date.now();
    const cached = this.tablesReading;
    if (cached && cached.until > now) return cached.tables;
    const tables = await scopeChainTables(this.db, options);
    const all = tables.indexState && tables.chainWaves && tables.mirrorWaves;
    this.tablesReading = {
      tables,
      until: all ? Number.POSITIVE_INFINITY : now + CHAIN_TABLES_RECHECK_MS
    };
    return tables;
  }
}

export const waveRelayScope = new WaveRelayScope(dbSupplier);
