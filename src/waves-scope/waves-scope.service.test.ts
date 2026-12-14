import { randomUUID } from 'node:crypto';
import { WAVES_CHAIN_MIRROR_WAVES_TABLE } from '@/constants';
import { PROXY_PIN_STATEMENT_BYTES } from '@/db/proxy-session-pinning';
import { formatNamedParameters } from '@/db/sql-named-parameters';
import { Logger } from '@/logging';
import {
  CHAIN_INDEX_STATE_TABLE_NAME,
  CHAIN_NETWORK_ID_ENV,
  CHAIN_WAVES_TABLE_NAME,
  waveOnChainSql
} from '@/waves-chain-index/waves-chain-mapping';
import {
  chainWaveIdSql,
  MOVED_ON_CHAIN_COLUMN,
  RECORDS_WAVE_ID_ENV,
  SCOPE_SQL_PARAMS,
  STAY_REASONS,
  StayReason
} from '@/waves-scope/waves-scope';
import { heldBeforeReadySql } from '@/waves-scope/waves-scope-held';
import {
  CHAIN_NOT_READY_CACHE_MS,
  CHAIN_READY_CACHE_MS,
  CHAIN_TABLES_MISSING_MESSAGE,
  NETWORK_UNSET_MESSAGE,
  RECORDS_NONE_MESSAGE,
  RECORDS_UNSET_MESSAGE,
  SCOPE_GROUP_IDS_PER_STATEMENT,
  SCOPE_WAVE_IDS_PER_STATEMENT,
  scopeSqlParamValues,
  WavesScopeService,
  wavesSettingsReporter
} from '@/waves-scope/waves-scope.service';

const NETWORK = '0x' + 'ee'.repeat(32);
const WAVES_SETTINGS = [
  'WAVES_FREEZE_AT',
  'FEATURE_WAVES_FROZEN',
  'WAVES_SWITCH_ON_AT',
  'FEATURE_WAVES_ON_CHAIN'
];
const SETTINGS = [...WAVES_SETTINGS, RECORDS_WAVE_ID_ENV, CHAIN_NETWORK_ID_ENV];

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const name of SETTINGS) saved[name] = process.env[name];
});
beforeEach(() => {
  for (const name of SETTINGS) delete process.env[name];
});
afterEach(() => {
  jest.restoreAllMocks();
});
afterAll(() => {
  for (const name of SETTINGS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function fakeLog() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

describe('wavesSettingsReporter', () => {
  it('only warns about unset settings while no waves setting is configured', () => {
    const log = fakeLog();
    const report = wavesSettingsReporter(log);
    report({});
    report({});
    expect(log.warn.mock.calls).toEqual([
      [RECORDS_UNSET_MESSAGE],
      [NETWORK_UNSET_MESSAGE]
    ]);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it.each([
    ['WAVES_FREEZE_AT', '2026-11-27T00:00:00Z'],
    ['FEATURE_WAVES_FROZEN', 'true'],
    ['WAVES_SWITCH_ON_AT', '2026-11-28T00:00:00Z'],
    ['FEATURE_WAVES_ON_CHAIN', 'true']
  ])(
    'logs them as errors, once per cold start, once %s is set',
    (name, value) => {
      const log = fakeLog();
      const report = wavesSettingsReporter(log);
      report({ [name]: value });
      report({ [name]: value });
      expect(log.error.mock.calls).toEqual([
        [RECORDS_UNSET_MESSAGE],
        [NETWORK_UNSET_MESSAGE]
      ]);
      expect(log.warn).not.toHaveBeenCalled();
    }
  );

  it('counts a flag that is not on as no setting', () => {
    const log = fakeLog();
    wavesSettingsReporter(log)({ FEATURE_WAVES_FROZEN: 'false' });
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('logs none as information, and nothing for an id and a network', () => {
    const none = fakeLog();
    wavesSettingsReporter(none)({
      FEATURE_WAVES_FROZEN: 'true',
      [RECORDS_WAVE_ID_ENV]: 'None',
      [CHAIN_NETWORK_ID_ENV]: NETWORK
    });
    expect(none.info.mock.calls).toEqual([[RECORDS_NONE_MESSAGE]]);
    expect(none.error).not.toHaveBeenCalled();
    const set = fakeLog();
    wavesSettingsReporter(set)({
      FEATURE_WAVES_FROZEN: 'true',
      [RECORDS_WAVE_ID_ENV]: 'records',
      [CHAIN_NETWORK_ID_ENV]: NETWORK
    });
    expect([set.info, set.warn, set.error].map((it) => it.mock.calls)).toEqual([
      [],
      [],
      []
    ]);
  });

  it('names each setting in its line', () => {
    expect(RECORDS_UNSET_MESSAGE).toContain(
      '[SIGNED_RECORDS_WAVE_ID IS NOT SET]'
    );
    expect(NETWORK_UNSET_MESSAGE).toContain(
      '[WAVES_SETTLEMENT_NETWORK_ID IS NOT SET]'
    );
  });
});

describe('scopeSqlParamValues', () => {
  it('passes the records wave id in lower case, and null for none or unset', () => {
    process.env[RECORDS_WAVE_ID_ENV] = 'Records';
    expect(scopeSqlParamValues()[SCOPE_SQL_PARAMS.records]).toBe('records');
    process.env[RECORDS_WAVE_ID_ENV] = 'none';
    expect(scopeSqlParamValues()[SCOPE_SQL_PARAMS.records]).toBeNull();
    delete process.env[RECORDS_WAVE_ID_ENV];
    expect(scopeSqlParamValues()[SCOPE_SQL_PARAMS.records]).toBeNull();
  });
});

/**
 * A database that answers the scope's statements, and records them.
 * `tables`: all of the scope's chain tables exist (true), none (false), or
 * these. `rows`: the columns a wave's scope row has set, by wave id.
 */
function fakeDb({
  tables = true as boolean | readonly string[],
  state = { last_full_at: 1, network: NETWORK } as Record<
    string,
    unknown
  > | null,
  usedIn = [] as string[],
  rows = {} as Record<string, Record<string, number>>
} = {}) {
  const statements: { sql: string; params: Record<string, any> }[] = [];
  let current = state;
  const scopeRow = (id: string) => ({
    id,
    [MOVED_ON_CHAIN_COLUMN]: 0,
    ...Object.fromEntries(STAY_REASONS.map((reason) => [reason, 0])),
    stays: 0,
    ...rows[id]
  });
  const present = (names: readonly string[]) =>
    names.filter((name) =>
      typeof tables === 'boolean' ? tables : tables.includes(name)
    );
  const db = {
    execute: jest.fn(async (sql: string, params: Record<string, any>) => {
      statements.push({ sql, params });
      if (sql.includes('information_schema.tables'))
        return present(params.names).map((name) => ({ name }));
      if (sql.includes(`from ${CHAIN_INDEX_STATE_TABLE_NAME}`))
        return current ? [current] : [];
      return (params.waveIds ?? []).map(scopeRow);
    }),
    oneOrNull: jest.fn(async (sql: string, params: Record<string, any>) => {
      statements.push({ sql, params });
      return {
        used: (params.groupIds as string[]).some((id) => usedIn.includes(id))
          ? 1
          : 0
      };
    })
  };
  const of = (needle: string) =>
    statements.filter((it) => it.sql.includes(needle));
  const setState = (next: Record<string, unknown> | null) => {
    current = next;
  };
  return { db, statements, of, setState };
}

function service(
  db: ReturnType<typeof fakeDb>['db'],
  switchedOn: boolean,
  cacheMs: { readyCacheMs?: number; notReadyCacheMs?: number } = {
    readyCacheMs: 0,
    notReadyCacheMs: 0
  }
) {
  const log = fakeLog();
  return {
    log,
    scope: new WavesScopeService(
      () => db as any,
      () => switchedOn,
      {
        ...cacheMs,
        log
      }
    )
  };
}

/** The index's mapping, read once it is ready. */
const READS_THE_CHAIN = waveOnChainSql('w.id');
/** What the chain holds while the rule decides, with every table there. */
const HELD_ANY = heldBeforeReadySql({ chainWaves: true, mirrorWaves: true })(
  'w.id'
);
/** The same with chain_waves and the mirror's table missing. */
const HELD_BY_DECISION = heldBeforeReadySql({
  chainWaves: false,
  mirrorWaves: false
})('w.id');

describe('the chain index, after the switch-on', () => {
  beforeEach(() => {
    process.env.WAVES_SWITCH_ON_AT = '2026-11-28T00:00:00Z';
    process.env[RECORDS_WAVE_ID_ENV] = 'none';
  });

  it('reads which waves the chain holds once the index is ready on the expected network', async () => {
    process.env[CHAIN_NETWORK_ID_ENV] = NETWORK;
    const fake = fakeDb();
    const { scope, log } = service(fake.db, true);
    await scope.waveScopes(['a'], {});
    expect(fake.of(`where w.id in`)[0].sql).toContain(READS_THE_CHAIN);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('counts no read as ready while WAVES_SETTLEMENT_NETWORK_ID is unset, and says so once', async () => {
    const fake = fakeDb();
    const { scope, log } = service(fake.db, true);
    await scope.waveScopes(['a'], {});
    await scope.usedByMovingWave(['g'], {});
    await scope.waveScopes(['b'], {});
    // The rule decides: nothing reads the index or its mapping. What the
    // chain already holds is read, with the tables there read once.
    expect(fake.of(CHAIN_INDEX_STATE_TABLE_NAME)).toEqual([]);
    expect(fake.of('information_schema')).toHaveLength(1);
    for (const statement of fake.statements)
      expect(statement.sql).not.toContain(READS_THE_CHAIN);
    expect(fake.of('where w.id in')[1].sql).toContain(HELD_ANY);
    expect(fake.of('as used')[0].sql).toContain(HELD_ANY);
    expect(log.error.mock.calls).toEqual([[NETWORK_UNSET_MESSAGE]]);
  });

  it('reads missing index tables as not ready, without a failed statement, and says so once', async () => {
    process.env[CHAIN_NETWORK_ID_ENV] = NETWORK;
    const fake = fakeDb({ tables: false });
    const { scope, log } = service(fake.db, true);
    for (let i = 0; i < 3; i++) await scope.waveScopes(['a'], {});
    expect(fake.of(`from ${CHAIN_INDEX_STATE_TABLE_NAME}`)).toEqual([]);
    expect(fake.of(`where w.id in`)[0].sql).not.toContain(READS_THE_CHAIN);
    // Of what the chain holds, only a decision made on it can be read.
    expect(fake.of(`where w.id in`)[0].sql).toContain(HELD_BY_DECISION);
    expect(log.error.mock.calls).toEqual([[CHAIN_TABLES_MISSING_MESSAGE]]);
  });

  it('reuses its reading of readiness for the cache time, per network', async () => {
    process.env[CHAIN_NETWORK_ID_ENV] = NETWORK;
    const fake = fakeDb();
    const { scope } = service(fake.db, true, {});
    await scope.waveScopes(['a'], {});
    await scope.usedByMovingWave(['g'], {});
    expect(fake.of('information_schema')).toHaveLength(1);
    expect(fake.of(`from ${CHAIN_INDEX_STATE_TABLE_NAME}`)).toHaveLength(1);
    // Another expected network is read again, and isn't ready.
    process.env[CHAIN_NETWORK_ID_ENV] = '0x' + 'ff'.repeat(32);
    await scope.waveScopes(['a'], {});
    expect(fake.of(`from ${CHAIN_INDEX_STATE_TABLE_NAME}`)).toHaveLength(2);
    expect(fake.of(`where w.id in`)[1].sql).not.toContain(READS_THE_CHAIN);
  });
});

describe('stays_on_site (staysForDisplay)', () => {
  beforeEach(() => {
    process.env.WAVES_SWITCH_ON_AT = '2026-11-28T00:00:00Z';
    process.env[RECORDS_WAVE_ID_ENV] = 'none';
    process.env[CHAIN_NETWORK_ID_ENV] = NETWORK;
  });

  it('once the index is ready, reads only whether the chain holds each wave, timed', async () => {
    const fake = fakeDb({ rows: { a: { stays: 1 } } });
    const { scope } = service(fake.db, true);
    const timer = { start: jest.fn(), stop: jest.fn() };
    const stays = await scope.staysForDisplay(['a', 'b', 'a', ''], {
      timer: timer as any
    });
    expect(Array.from(stays.entries())).toEqual([
      ['a', true],
      ['b', false]
    ]);
    const [read] = fake.of('where w.id in');
    expect(read.params.waveIds).toEqual(['a', 'b']);
    expect(read.sql).toContain(READS_THE_CHAIN);
    expect(read.sql).toContain(' as stays from waves w ');
    // No reason's column, so no group, curation or decision lookups.
    for (const reason of STAY_REASONS)
      expect(read.sql).not.toContain(` as ${reason}`);
    expect(read.sql).not.toContain('community_groups');
    expect(timer.start).toHaveBeenCalledWith(
      'WavesScopeService->staysForDisplay'
    );
    expect(timer.stop).toHaveBeenCalledWith(
      'WavesScopeService->staysForDisplay'
    );
  });

  it('while the rule decides, reads the rule in its stays condition', async () => {
    const fake = fakeDb({ state: null, rows: { a: { stays: 1 } } });
    const { scope } = service(fake.db, true);
    expect((await scope.staysForDisplay(['a'], {})).get('a')).toBe(true);
    const [read] = fake.of('where w.id in');
    expect(read.sql).not.toContain(READS_THE_CHAIN);
    expect(read.sql).toContain(HELD_ANY);
    expect(read.sql).toContain('community_groups');
  });

  it('keeps an answer for a minute, outside transactions, and none for a missing wave', async () => {
    const fake = fakeDb({ rows: { a: { stays: 1 } } });
    const { scope } = service(fake.db, true);
    const missingRow = fake.db.execute.getMockImplementation()!;
    fake.db.execute.mockImplementation(async (sql, params) =>
      (await missingRow(sql, params)).filter(
        (row: { id?: string }) => row.id !== 'gone'
      )
    );
    await scope.staysForDisplay(['a', 'gone'], {});
    expect((await scope.staysForDisplay(['a', 'gone'], {})).get('gone')).toBe(
      false
    );
    const reads = fake.of('where w.id in');
    expect(reads.map((it) => it.params.waveIds)).toEqual([
      ['a', 'gone'],
      ['gone']
    ]);
    // Inside a transaction: read on its connection, every time.
    const connection = { connection: {} } as any;
    await scope.staysForDisplay(['b'], { connection });
    await scope.staysForDisplay(['b'], { connection });
    expect(
      fake.of('where w.id in').filter((it) => it.params.waveIds[0] === 'b')
    ).toHaveLength(2);
  });
});

describe('the readiness cache', () => {
  beforeEach(() => {
    process.env.WAVES_SWITCH_ON_AT = '2026-11-28T00:00:00Z';
    process.env[RECORDS_WAVE_ID_ENV] = 'none';
    process.env[CHAIN_NETWORK_ID_ENV] = NETWORK;
  });

  async function readsTheChain(
    scope: WavesScopeService,
    fake: ReturnType<typeof fakeDb>
  ) {
    await scope.waveScopes(['a'], {});
    const reads = fake.of('where w.id in');
    return reads[reads.length - 1].sql.includes(READS_THE_CHAIN);
  }

  it('sees an index reset after it read ready within CHAIN_READY_CACHE_MS', async () => {
    expect(CHAIN_READY_CACHE_MS).toBe(5_000);
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fake = fakeDb();
    const { scope } = service(fake.db, true, {});
    expect(await readsTheChain(scope, fake)).toBe(true);
    // A chain relaunch resets the index: its state no longer counts.
    fake.setState({ last_full_at: null, network: NETWORK });
    now += CHAIN_READY_CACHE_MS - 1;
    expect(await readsTheChain(scope, fake)).toBe(true);
    now += 2;
    expect(await readsTheChain(scope, fake)).toBe(false);
    // Read again at once: not ready is now the reading.
    expect(await readsTheChain(scope, fake)).toBe(false);
  });

  it('reuses not ready for CHAIN_NOT_READY_CACHE_MS, then reads ready', async () => {
    expect(CHAIN_NOT_READY_CACHE_MS).toBe(30_000);
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fake = fakeDb({ state: null });
    const { scope } = service(fake.db, true, {});
    expect(await readsTheChain(scope, fake)).toBe(false);
    fake.setState({ last_full_at: 1, network: NETWORK });
    now += CHAIN_NOT_READY_CACHE_MS - 1;
    expect(await readsTheChain(scope, fake)).toBe(false);
    expect(fake.of(`from ${CHAIN_INDEX_STATE_TABLE_NAME}`)).toHaveLength(1);
    now += 2;
    expect(await readsTheChain(scope, fake)).toBe(true);
  });
});

describe('what the chain already holds, while the rule decides', () => {
  beforeEach(() => {
    process.env[RECORDS_WAVE_ID_ENV] = 'none';
  });

  const lastRead = (fake: ReturnType<typeof fakeDb>) => {
    const reads = fake.of('where w.id in');
    return reads[reads.length - 1].sql;
  };

  it('before the switch-on, reads it from every chain table there', async () => {
    const fake = fakeDb();
    const { scope } = service(fake.db, false);
    await scope.waveScopes(['a'], {});
    expect(lastRead(fake)).toContain(`${HELD_ANY} as held_before_ready`);
    expect(lastRead(fake)).not.toContain(READS_THE_CHAIN);
    await scope.usedByMovingWave(['g'], {});
    expect(fake.of('as used')[0].sql).toContain(HELD_ANY);
    // The index's state is not asked for before the switch-on.
    expect(fake.of(`from ${CHAIN_INDEX_STATE_TABLE_NAME}`)).toEqual([]);
  });

  it('with chain_waves and the mirror table missing, reads only decisions made on the chain', async () => {
    const fake = fakeDb({ tables: [CHAIN_INDEX_STATE_TABLE_NAME] });
    const { scope, log } = service(fake.db, false);
    await scope.waveScopes(['a'], {});
    expect(lastRead(fake)).toContain(HELD_BY_DECISION);
    expect(lastRead(fake)).not.toContain(`from ${CHAIN_WAVES_TABLE_NAME}`);
    expect(lastRead(fake)).not.toContain(WAVES_CHAIN_MIRROR_WAVES_TABLE);
    // Before the switch-on a missing table is no error.
    expect(log.error).not.toHaveBeenCalled();
  });

  it('keeps the table reading for the process once all are there, and a missing one for CHAIN_NOT_READY_CACHE_MS', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const all = fakeDb();
    const { scope } = service(all.db, false, {});
    await scope.waveScopes(['a'], {});
    now += 24 * 60 * 60_000;
    await scope.waveStays('a', {});
    await scope.usedByMovingWave(['g'], {});
    expect(all.of('information_schema')).toHaveLength(1);
    const missing = fakeDb({ tables: false });
    const { scope: again } = service(missing.db, false, {});
    await again.waveScopes(['a'], {});
    now += CHAIN_NOT_READY_CACHE_MS - 1;
    await again.waveScopes(['a'], {});
    expect(missing.of('information_schema')).toHaveLength(1);
    now += 2;
    await again.waveScopes(['a'], {});
    expect(missing.of('information_schema')).toHaveLength(2);
  });

  it('after the switch-on, reads it until the index is ready, and not once it is', async () => {
    process.env.WAVES_SWITCH_ON_AT = '2026-11-28T00:00:00Z';
    process.env[CHAIN_NETWORK_ID_ENV] = NETWORK;
    const fake = fakeDb({ state: null });
    const { scope } = service(fake.db, true);
    await scope.waveScopes(['a'], {});
    // Not ready: the rule decides, a chain-made wave has moved, and what
    // the chain already holds reads as moving.
    expect(lastRead(fake)).toContain(`${HELD_ANY} as held_before_ready`);
    expect(lastRead(fake)).toContain(chainWaveIdSql('w.id'));
    fake.setState({ last_full_at: 1, network: NETWORK });
    await scope.waveScopes(['a'], {});
    expect(lastRead(fake)).toContain(READS_THE_CHAIN);
    expect(lastRead(fake)).not.toContain('held_before_ready');
    expect(lastRead(fake)).not.toContain('cwh_');
    // With no expected network the index never counts, so it is read.
    delete process.env[CHAIN_NETWORK_ID_ENV];
    await scope.waveScopes(['a'], {});
    expect(lastRead(fake)).toContain(HELD_ANY);
  });

  it('keeps of a held wave only direct_message and records_wave', async () => {
    const fake = fakeDb({
      rows: {
        held: { members_only: 1, held_before_ready: 1 },
        kept: { members_only: 1 },
        'held-dm': { direct_message: 1, members_only: 1, held_before_ready: 1 }
      }
    });
    const { scope } = service(fake.db, false);
    const scopes = await scope.waveScopes(['held', 'kept', 'held-dm'], {});
    expect(scopes.get('held')).toEqual({
      stays: false,
      reasons: [],
      recordsWaveConfigured: true,
      movedOnChain: false
    });
    expect(scopes.get('kept')?.reasons).toEqual([StayReason.MEMBERS_ONLY]);
    expect(scopes.get('held-dm')?.reasons).toEqual([StayReason.DIRECT_MESSAGE]);
    expect(await scope.waveStays('held', {})).toBe(false);
  });
});

describe('statement sizes', () => {
  // The longest ids a statement can carry: a wave or group made on the
  // chain keeps its 66-character chain id.
  const ids = (n: number) =>
    Array.from(
      { length: n },
      () => '0x' + randomUUID().replace(/-/g, '').repeat(2)
    );
  const formattedBytes = (statement: {
    sql: string;
    params: Record<string, unknown>;
  }) =>
    Buffer.byteLength(formatNamedParameters(statement.sql, statement.params));

  beforeEach(() => {
    process.env.WAVES_FREEZE_AT = '2026-11-27T00:00:00Z';
    process.env[RECORDS_WAVE_ID_ENV] = ids(1)[0];
    process.env[CHAIN_NETWORK_ID_ENV] = NETWORK;
  });

  // Before the switch-on and while the index isn't ready, the statements
  // carry what the chain already holds, from every chain table; once it is
  // ready, the index's mapping in its place. Each state by its name, then
  // whether it is switched on and the index's readiness.
  const STATES = [
    ['before the switch-on', false, 'ready'],
    ['switched on, index not ready', true, 'not ready'],
    ['switched on, index ready', true, 'ready']
  ] as const;
  const fakeIn = (
    readiness: (typeof STATES)[number][2],
    options: Parameters<typeof fakeDb>[0] = {}
  ) => fakeDb(readiness === 'ready' ? options : { ...options, state: null });
  // How close a full statement comes to the pin size, in the test output:
  // one line for each statement in each state.
  const writeSize = (
    statement: string,
    ids: number,
    state: string,
    bytes: number
  ) =>
    process.stdout.write(
      `[SCOPE STATEMENT BYTES] ${statement}, ${ids} chain ids, ${state}: ${bytes} of ${PROXY_PIN_STATEMENT_BYTES}\n`
    );

  it.each(STATES)(
    'reads wave scopes in statements of at most 80 chain ids, each under the pin size (%s)',
    async (state, switchedOn, readiness) => {
      const fake = fakeIn(readiness);
      const { scope } = service(fake.db, switchedOn);
      const waveIds = ids(200);
      expect(waveIds[0]).toHaveLength(66);
      const scopes = await scope.waveScopes(waveIds, {});
      expect(scopes.size).toBe(200);
      const reads = fake.of('where w.id in');
      expect(reads.map((it) => it.params.waveIds.length)).toEqual([
        SCOPE_WAVE_IDS_PER_STATEMENT,
        SCOPE_WAVE_IDS_PER_STATEMENT,
        40
      ]);
      for (const read of reads)
        expect(formattedBytes(read)).toBeLessThan(PROXY_PIN_STATEMENT_BYTES);
      writeSize(
        'wave statement',
        SCOPE_WAVE_IDS_PER_STATEMENT,
        state,
        formattedBytes(reads[0])
      );
    }
  );

  it.each(STATES)(
    'reads stays_on_site in statements of at most 80 chain ids, each under the pin size (%s)',
    async (state, switchedOn, readiness) => {
      const fake = fakeIn(readiness);
      const { scope } = service(fake.db, switchedOn);
      const waveIds = ids(200);
      expect((await scope.staysForDisplay(waveIds, {})).size).toBe(200);
      const reads = fake.of('where w.id in');
      expect(reads.map((it) => it.params.waveIds.length)).toEqual([
        SCOPE_WAVE_IDS_PER_STATEMENT,
        SCOPE_WAVE_IDS_PER_STATEMENT,
        40
      ]);
      for (const read of reads)
        expect(formattedBytes(read)).toBeLessThan(PROXY_PIN_STATEMENT_BYTES);
      writeSize(
        'stays statement',
        SCOPE_WAVE_IDS_PER_STATEMENT,
        state,
        formattedBytes(reads[0])
      );
    }
  );

  it.each(STATES)(
    'asks about groups in statements of at most 10 chain ids, each under the pin size (%s)',
    async (state, switchedOn, readiness) => {
      const groupIds = ids(25);
      const fake = fakeIn(readiness, { usedIn: [groupIds[24]] });
      const { scope } = service(fake.db, switchedOn);
      expect(await scope.usedByMovingWave(groupIds, {})).toBe(true);
      const asks = fake.of('as used');
      expect(asks.map((it) => it.params.groupIds.length)).toEqual([
        SCOPE_GROUP_IDS_PER_STATEMENT,
        SCOPE_GROUP_IDS_PER_STATEMENT,
        5
      ]);
      for (const ask of asks)
        expect(formattedBytes(ask)).toBeLessThan(PROXY_PIN_STATEMENT_BYTES);
      writeSize(
        'group statement',
        SCOPE_GROUP_IDS_PER_STATEMENT,
        state,
        formattedBytes(asks[0])
      );
    }
  );
});

describe('with every waves setting unset', () => {
  it('logs no error on a cold start and a few scope reads', async () => {
    const logger = Logger.get('WAVES_SCOPE');
    const error = jest.spyOn(logger, 'error');
    const warn = jest.spyOn(logger, 'warn');
    const fake = fakeDb();
    const scope = new WavesScopeService(() => fake.db as any);
    await scope.waveScopes(['a', 'b'], {});
    await scope.waveStays('a', {});
    await scope.usedByMovingWave(['g'], {});
    await scope.movingWaveIds(['a'], {});
    expect(error).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      [RECORDS_UNSET_MESSAGE],
      [NETWORK_UNSET_MESSAGE]
    ]);
  });
});
