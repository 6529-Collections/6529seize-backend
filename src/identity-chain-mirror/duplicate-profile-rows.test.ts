import fc from 'fast-check';
import { PROFILES_TABLE } from '@/constants';
import { ConnectionWrapper, SqlExecutor } from '@/sql-executor';
import {
  DuplicateProfileRowsError,
  duplicateRowsAsValue,
  PARKED_RETRY_MS,
  ParkedIdentity,
  parkAgain,
  parkedIsDue,
  parkedListOf,
  ProfileRowKey,
  profileRowsFingerprint
} from './duplicate-profile-rows';
import {
  IdentityChainMirrorDb,
  MirrorRetry,
  retryJson,
  retryOf
} from './identity-chain-mirror.db';
import { CurrentIdentityState, planIdentity } from './identity-plan';

const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const PROFILE = '00000000-0000-4000-8000-000000000001';
const OTHER_PROFILE = '00000000-0000-4000-8000-000000000002';
const PRINCIPAL = '0x' + '11'.repeat(32);
const STRAY = `id-${W(0x1111)}`;

function profileRow(handle: string, wallet = W(1)) {
  return {
    external_id: PROFILE,
    handle,
    normalised_handle: handle.toLowerCase(),
    primary_wallet: wallet,
    pfp_url: null,
    banner_1: null,
    banner_2: null,
    website: null,
    classification: null,
    sub_classification: null,
    updated_at: null as string | null
  };
}

/** Records every statement; answers from `answer` (default: no rows). */
class RecordingExecutor extends SqlExecutor {
  readonly statements: { sql: string; params: Record<string, any> }[] = [];

  constructor(
    private readonly answer: (
      sql: string,
      params: Record<string, any>
    ) => unknown[] = () => []
  ) {
    super();
  }

  async execute<T>(sql: string, params: Record<string, any> = {}) {
    this.statements.push({ sql, params });
    return this.answer(sql, params) as T[];
  }

  async executeNativeQueriesInTransaction<T>(
    executable: (connection: ConnectionWrapper<any>) => Promise<T>
  ): Promise<T> {
    return executable({ connection: {} } as ConnectionWrapper<any>);
  }

  writes() {
    return this.statements.filter((it) =>
      /^\s*(insert|update|delete|replace)\b/i.test(it.sql)
    );
  }
}

const rowKey = fc.record({
  normalised_handle: fc.string({ maxLength: 8 }),
  handle: fc.string({ maxLength: 8 }),
  primary_wallet: fc.string({ maxLength: 8 }),
  updated_at: fc.option(fc.string({ maxLength: 8 }))
});

describe('profileRowsFingerprint', () => {
  it('does not depend on the order the rows were read in', () => {
    fc.assert(
      fc.property(
        fc.array(rowKey, { maxLength: 5 }).chain((rows) =>
          fc.tuple(
            fc.constant(rows),
            fc.shuffledSubarray(rows, {
              minLength: rows.length,
              maxLength: rows.length
            })
          )
        ),
        ([rows, shuffled]) =>
          profileRowsFingerprint(rows) === profileRowsFingerprint(shuffled)
      )
    );
  });

  it('changes when a row is added, or a field of one is edited', () => {
    const fields = [
      'normalised_handle',
      'handle',
      'primary_wallet',
      'updated_at'
    ] as const;
    fc.assert(
      fc.property(
        fc.array(rowKey, { minLength: 1, maxLength: 4 }),
        rowKey,
        fc.nat(),
        fc.constantFrom(...fields),
        fc.string({ minLength: 1, maxLength: 8 }),
        (rows, extra, at, field, suffix) => {
          const before = profileRowsFingerprint(rows);
          expect(profileRowsFingerprint([...rows, extra])).not.toBe(before);
          const i = at % rows.length;
          const edited: ProfileRowKey = {
            ...rows[i],
            [field]: `${rows[i][field] ?? ''}${suffix}`
          };
          const changed = rows.map((it, j) => (j === i ? edited : it));
          expect(profileRowsFingerprint(changed)).not.toBe(before);
        }
      )
    );
  });

  it('tells a never-updated row from one updated with an empty value', () => {
    const row = { normalised_handle: 'a', handle: 'a', primary_wallet: 'w' };
    expect(profileRowsFingerprint([{ ...row, updated_at: null }])).toBe(
      profileRowsFingerprint([row])
    );
    expect(profileRowsFingerprint([{ ...row, updated_at: '' }])).not.toBe(
      profileRowsFingerprint([row])
    );
  });
});

describe('DuplicateProfileRowsError', () => {
  it('names the profile id and its handles, and carries the fingerprint', () => {
    const rows = [profileRow(STRAY), profileRow('handle-one')];
    const error = new DuplicateProfileRowsError(PROFILE, rows);
    expect(error).toBeInstanceOf(DuplicateProfileRowsError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('DuplicateProfileRowsError');
    expect(error.profileId).toBe(PROFILE);
    expect(error.fingerprint).toBe(profileRowsFingerprint(rows));
    expect(error.message).toBe(
      `profile ${PROFILE} has 2 rows in profiles (handle-one, ${STRAY}); it is mirrored once only one is left`
    );
  });
});

describe('parking', () => {
  const error = (strayWallet: string) =>
    new DuplicateProfileRowsError(PROFILE, [
      profileRow('handle-one'),
      profileRow(STRAY, strayWallet)
    ]);

  it('alerts on the first park, then only once a day, keeping the first park time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1e12 }),
        fc.array(fc.integer({ min: 0, max: 2 * PARKED_RETRY_MS }), {
          maxLength: 12
        }),
        (start, gaps) => {
          let { entry, alert } = parkAgain(
            undefined,
            PRINCIPAL,
            error(W(1)),
            start
          );
          expect(alert).toBe(true);
          expect(entry).toEqual({
            key: PRINCIPAL,
            profileId: PROFILE,
            fingerprint: error(W(1)).fingerprint,
            parkedAt: start,
            lastAlertAt: start
          });
          let now = start;
          for (const gap of gaps) {
            now += gap;
            const before = entry;
            ({ entry, alert } = parkAgain(before, PRINCIPAL, error(W(2)), now));
            expect(alert).toBe(now - before.lastAlertAt >= PARKED_RETRY_MS);
            expect(entry.lastAlertAt).toBe(alert ? now : before.lastAlertAt);
            expect(entry.parkedAt).toBe(start);
            expect(entry.fingerprint).toBe(error(W(2)).fingerprint);
          }
        }
      )
    );
  });

  it('is due a try when its rows changed or a day has passed, else not', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1e12 }),
        // Below 0: the clock went back since the last alert.
        fc.integer({ min: -PARKED_RETRY_MS, max: 2 * PARKED_RETRY_MS }),
        fc.boolean(),
        (lastAlertAt, since, changed) => {
          const entry: ParkedIdentity = {
            key: PRINCIPAL,
            profileId: PROFILE,
            fingerprint: 'f1',
            parkedAt: 0,
            lastAlertAt
          };
          expect(
            parkedIsDue(entry, changed ? 'f2' : 'f1', lastAlertAt + since)
          ).toBe(changed || since >= PARKED_RETRY_MS || since < 0);
        }
      )
    );
  });

  it('alerts again, from the new time, when the clock went back', () => {
    const entry: ParkedIdentity = {
      key: PRINCIPAL,
      profileId: PROFILE,
      fingerprint: error(W(1)).fingerprint,
      parkedAt: 5_000,
      lastAlertAt: 5_000
    };
    expect(parkAgain(entry, PRINCIPAL, error(W(1)), 4_999)).toEqual({
      alert: true,
      entry: { ...entry, lastAlertAt: 4_999 }
    });
  });

  it('hands a DuplicateProfileRowsError back as a value, and throws any other', () => {
    const duplicate = error(W(1));
    expect(duplicateRowsAsValue(duplicate)).toBe(duplicate);
    const other = new Error('deadlock');
    expect(() => duplicateRowsAsValue(other)).toThrow(other);
  });

  it('reads back the entries it can, with lowercase keys', () => {
    const entry = {
      key: PRINCIPAL.toUpperCase().replace('0X', '0x'),
      profileId: PROFILE,
      fingerprint: 'f',
      parkedAt: 1,
      lastAlertAt: 2
    };
    expect(
      parkedListOf([
        entry,
        { ...entry, parkedAt: 'soon' },
        { ...entry, fingerprint: undefined },
        null,
        'x'
      ])
    ).toEqual([{ ...entry, key: PRINCIPAL }]);
    expect(parkedListOf(undefined)).toEqual([]);
    expect(parkedListOf({ key: PRINCIPAL })).toEqual([]);
  });
});

describe('the retry column', () => {
  const parked: ParkedIdentity = {
    key: PRINCIPAL,
    profileId: PROFILE,
    fingerprint: 'f',
    parkedAt: 1,
    lastAlertAt: 2
  };

  it('reads a value saved before the parked list existed as it did', () => {
    expect(
      retryOf(
        JSON.stringify({ principals: ['0x01'], targets: [], wallets: ['0x02'] })
      )
    ).toEqual({ principals: ['0x01'], targets: [], wallets: ['0x02'] });
    expect(
      Object.keys(retryOf('{"principals":[],"targets":[],"wallets":[]}'))
    ).toEqual(['principals', 'targets', 'wallets']);
    expect(retryOf(null)).toEqual({ principals: [], targets: [], wallets: [] });
    expect(retryOf('not json')).toEqual({
      principals: [],
      targets: [],
      wallets: []
    });
  });

  it('keeps the parked list apart, and writes the old shape without one', () => {
    const lists = { principals: ['0x01'], targets: [], wallets: [] };
    expect(retryJson(lists)).toBe(JSON.stringify(lists));
    expect(retryJson({ ...lists, principals: [] })).toBeNull();
    expect(retryJson({ ...lists, parked: [] })).toBe(JSON.stringify(lists));
    const withParked: MirrorRetry = {
      ...lists,
      principals: [],
      parked: [parked]
    };
    expect(retryOf(retryJson(withParked))).toEqual(withParked);
    expect(retryOf(retryJson(withParked)).principals).toEqual([]);
  });
});

describe('IdentityChainMirrorDb with duplicate profile rows', () => {
  it('throws DuplicateProfileRowsError before any write, with the fingerprint the parked check reads', async () => {
    const rows = [profileRow('handle-one'), profileRow(STRAY)];
    const sql = new RecordingExecutor((statement) =>
      statement.includes(`from ${PROFILES_TABLE}`) ? rows : []
    );
    const db = new IdentityChainMirrorDb(() => sql);
    const read = db.readIdentityState(
      [W(1)],
      PROFILE,
      'handle-one',
      W(1),
      {} as ConnectionWrapper<any>
    );
    await expect(read).rejects.toBeInstanceOf(DuplicateProfileRowsError);
    await expect(read).rejects.toMatchObject({
      profileId: PROFILE,
      fingerprint: profileRowsFingerprint(rows)
    });
    expect(sql.writes()).toEqual([]);
    // The parked check gets the same fingerprint, in one read.
    sql.statements.length = 0;
    const fingerprints = await db.profileRowsFingerprints([PROFILE]);
    expect(fingerprints.get(PROFILE)).toBe(profileRowsFingerprint(rows));
    expect(sql.statements).toHaveLength(1);
    expect(sql.statements[0].params).toEqual({ ids: [PROFILE] });
  });

  it('reads the fingerprints of more than 500 profile ids in chunks of 500', async () => {
    const ids = Array.from(
      { length: 1001 },
      (_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`
    );
    const rowOf = (id: string) => profileRow(`handle-${id.slice(-4)}`);
    // The table answers in its own case: the rows still go to their ids.
    const sql = new RecordingExecutor((_statement, params) =>
      (params.ids as string[]).map((id) => ({
        ...rowOf(id),
        external_id: id.toUpperCase()
      }))
    );
    const fingerprints = await new IdentityChainMirrorDb(
      () => sql
    ).profileRowsFingerprints(ids);
    expect(sql.statements.map((it) => it.params.ids.length)).toEqual([
      500, 500, 1
    ]);
    expect(sql.statements.flatMap((it) => it.params.ids)).toEqual(ids);
    for (const id of ids) {
      expect(fingerprints.get(id)).toBe(profileRowsFingerprint([rowOf(id)]));
    }
  });

  it("moves a released handle past a placeholder the holder's own stray row holds", async () => {
    const handleRow = {
      external_id: OTHER_PROFILE,
      normalised_handle: 'handle-two',
      primary_wallet: W(2)
    };
    const strayRow = { ...handleRow, normalised_handle: `id-${W(2)}` };
    const releaseWith = async (holderRows: (typeof handleRow)[]) => {
      // Rows by normalised handle, but for the profile id excepted.
      const sql = new RecordingExecutor((statement, params) =>
        statement.includes('where normalised_handle = :normalised')
          ? holderRows.filter(
              (it) =>
                it.normalised_handle === params.normalised &&
                it.external_id !== params.exceptProfileId
            )
          : []
      );
      const state = await new IdentityChainMirrorDb(
        () => sql
      ).readIdentityState(
        [W(1)],
        PROFILE,
        'handle-two',
        W(1),
        {} as ConnectionWrapper<any>
      );
      return state.handleHolder?.releaseHandle;
    };
    expect(await releaseWith([handleRow])).toBe(`id-${W(2)}`);
    expect(await releaseWith([handleRow, strayRow])).toBe(
      `id-${OTHER_PROFILE}`
    );
  });

  it('gives a profile id with no row the fingerprint of none', async () => {
    const db = new IdentityChainMirrorDb(() => new RecordingExecutor());
    expect(await db.profileRowsFingerprints([OTHER_PROFILE])).toEqual(
      new Map([[OTHER_PROFILE, profileRowsFingerprint([])]])
    );
  });

  it('names the row it read in both profiles updates, so each touches one row', async () => {
    const state: CurrentIdentityState = {
      rows: [],
      walletsByKey: {},
      profile: profileRow('handle-one'),
      handleHolder: {
        external_id: OTHER_PROFILE,
        normalised_handle: 'handle-two',
        releaseHandle: `id-${W(2)}`
      },
      placeholderTaken: false
    };
    const plan = planIdentity(
      {
        principalId: PRINCIPAL,
        profileId: PROFILE,
        handle: 'Handle-Two',
        wallets: [W(1)],
        primary: W(1),
        doc: undefined,
        rep: 0,
        cic: 0,
        levelRaw: null
      },
      state
    );
    const sql = new RecordingExecutor();
    const db = new IdentityChainMirrorDb(() => sql);
    await db.applyIdentityPlan(
      plan,
      1,
      2,
      {} as ConnectionWrapper<any>,
      () => 0
    );
    const updates = sql
      .writes()
      .filter((it) => /^\s*update\s+profiles\b/i.test(it.sql));
    expect(updates).toHaveLength(2);
    for (const update of updates) {
      expect(update.sql).toMatch(
        /where external_id = :\w+\s+and normalised_handle = :current_normalised\b/
      );
    }
    // The other profile's row that held the handle, then this profile's
    // row by the handle it had.
    expect(updates.map((it) => it.params.current_normalised)).toEqual([
      'handle-two',
      'handle-one'
    ]);
    expect(updates[1].params).toEqual(
      expect.objectContaining({
        external_id: PROFILE,
        handle: 'Handle-Two',
        normalised_handle: 'handle-two'
      })
    );
  });

  it('inserts a profile without a row as before', async () => {
    const plan = planIdentity(
      {
        principalId: PRINCIPAL,
        profileId: PROFILE,
        handle: null,
        wallets: [W(1)],
        primary: W(1),
        doc: undefined,
        rep: 0,
        cic: 0,
        levelRaw: null
      },
      {
        rows: [],
        walletsByKey: {},
        profile: null,
        handleHolder: null,
        placeholderTaken: false
      }
    );
    const sql = new RecordingExecutor();
    await new IdentityChainMirrorDb(() => sql).applyIdentityPlan(
      plan,
      1,
      2,
      {} as ConnectionWrapper<any>,
      () => 0
    );
    const profileWrites = sql
      .writes()
      .filter((it) => it.sql.includes(` ${PROFILES_TABLE}`));
    expect(profileWrites).toHaveLength(1);
    expect(profileWrites[0].sql).toMatch(/^\s*insert into profiles\b/);
  });
});
