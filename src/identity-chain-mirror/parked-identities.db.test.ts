import 'reflect-metadata';
import { ChainIdentity } from '@/chain-gateway/chain-gateway.types';
import {
  ADDRESS_CONSOLIDATION_KEY,
  IDENTITIES_TABLE,
  IDENTITY_CHAIN_PARKED_TABLE,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  PROFILES_TABLE
} from '@/constants';
import { afterCommit } from '@/db/after-commit';
import { Logger } from '@/logging';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { aProfile, withProfiles } from '@/tests/fixtures/profile.fixture';
import {
  IdentityChainMirrorDb,
  ParkedIdentity
} from './identity-chain-mirror.db';
import {
  chainStateOf,
  IdentityChainMirror,
  MirrorAt,
  MirrorRunReport
} from './identity-chain-mirror.service';

const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const A = W(0xa1);
/** The wallet of the stray row's placeholder handle. */
const S = W(0xa2);
const PRINCIPAL = '0x' + '5e'.repeat(32);
const PROFILE = '00000000-0000-4000-8000-0000000005e1';
const ANOTHER = '00000000-0000-4000-8000-0000000005e2';
const HANDLE = 'parkedperson';
const STRAY = `id-${S}`;
const DUPLICATE = `Duplicate entry '${HANDLE}' for key '${PROFILES_TABLE}.PRIMARY'`;
const AT: MirrorAt = { height: 100, source: 'FEED' };
const DAY = 24 * 60 * 60 * 1000;

const db = new IdentityChainMirrorDb(() => sqlExecutor);
const logger = Logger.get('IDENTITY_CHAIN_MIRROR');

function chainIdentity(other: Partial<ChainIdentity> = {}): ChainIdentity {
  return {
    principalId: PRINCIPAL,
    kind: 'person',
    status: 'active',
    createdHeight: 3,
    handle: HANDLE,
    anchor: A,
    primary: A,
    primarySource: 'anchor',
    wallets: [A],
    profile: null,
    rep: { total: '0', raters: 0 },
    nic: { total: '0', raters: 0 },
    level: null,
    mergedInto: null,
    legacyId: PROFILE,
    ...other
  };
}

function aReport(): MirrorRunReport {
  return {
    mode: 'feed',
    identities: 0,
    ratingTargets: 0,
    delegationWallets: 0,
    feedBlocks: 0,
    skippedTooManyWallets: [],
    skippedInactive: [],
    failed: [],
    parked: [],
    parkedLeft: 0,
    retryLeft: 0,
    regroupedWallets: [],
    orphanedProfiles: [],
    handlelessNotAdopted: [],
    walletBindings: 0,
    bindingProblems: [],
    bindingsNextHeight: null,
    docProblems: [],
    biosTooLong: 0,
    nextHeight: null,
    levelsSwept: 0,
    levelSweepDay: null,
    deferred: 0,
    ratingEvents: 0,
    ratingEventProblems: [],
    ratingEventProblemsLeftOut: 0,
    ratingRecordsWithoutWriter: 0,
    eventsNextHeight: null,
    ratingEventsFilled: 0
  };
}

/** A new mirror over the database, as after a restart. */
const mirrorAt = (now: number) =>
  new IdentityChainMirror(
    {} as never,
    db,
    () => now,
    [],
    [],
    async () => undefined
  );

async function profileRows(): Promise<string[]> {
  const rows = await sqlExecutor.execute<{ normalised_handle: string }>(
    `select normalised_handle from ${PROFILES_TABLE}
     where external_id = :id order by normalised_handle`,
    { id: PROFILE }
  );
  return rows.map((it) => it.normalised_handle);
}

async function identityRep(): Promise<number> {
  const row = await sqlExecutor.oneOrNull<{ rep: number | string }>(
    `select rep from ${IDENTITIES_TABLE} where consolidation_key = :key`,
    { key: A }
  );
  return Number(row?.rep);
}

async function parkedRows(): Promise<ParkedIdentity[]> {
  return Array.from((await db.parkedIdentities()).values());
}

const alerts = (spy: jest.SpyInstance) =>
  spy.mock.calls.filter((it) => String(it[0]).includes('[IDENTITY PARKED]'))
    .length;

describeWithSeed(
  'parked identities',
  [
    withIdentities([
      anIdentity(
        {},
        {
          consolidation_key: A,
          profile_id: PROFILE,
          primary_address: A,
          handle: HANDLE
        }
      )
    ]),
    // One profile id with two profiles rows: its own, and a stray
    // placeholder row made later.
    withProfiles([
      aProfile({ external_id: PROFILE, handle: HANDLE, primary_wallet: A }),
      aProfile({ external_id: PROFILE, handle: STRAY, primary_wallet: S })
    ]),
    {
      table: ADDRESS_CONSOLIDATION_KEY,
      rows: [{ address: A, consolidation_key: A }]
    },
    {
      table: IDENTITY_CHAIN_PRINCIPALS_TABLE,
      rows: [
        {
          principal_id: PRINCIPAL,
          profile_id: PROFILE,
          origin: 'LEGACY',
          created_at: 1
        }
      ]
    }
  ],
  () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("parks an identity whose profile id's stray row makes its write hit a duplicate key, with one alert", async () => {
      const errors = jest.spyOn(logger, 'error');
      const transactions = jest.spyOn(db, 'executeNativeQueriesInTransaction');
      const report = aReport();
      // Its REP on the chain differs: the plan writes its identities row
      // (before the profiles row that hits the key).
      const identity = chainIdentity({ rep: { total: '42', raters: 0 } });
      const touched = await mirrorAt(1_000).applyIdentity(identity, report, AT);
      expect(touched).toEqual([]);
      // The savepoint undid the writes before the duplicate key.
      expect(await identityRep()).toBe(0);
      // The write's transaction ended without failing (the loop's
      // transaction layer would log a failed one as an error too).
      expect(transactions).toHaveBeenCalledTimes(1);
      await expect(transactions.mock.results[0].value).resolves.toEqual({
        duplicate: expect.objectContaining({ code: 'ER_DUP_ENTRY' })
      });
      expect(report.parked).toEqual([`${PRINCIPAL}: ${DUPLICATE}`]);
      expect(report.identities).toBe(0);
      expect(await parkedRows()).toEqual([
        {
          principal_id: PRINCIPAL,
          profile_id: PROFILE,
          error_code: 'ER_DUP_ENTRY',
          error_message: DUPLICATE,
          chain_state: chainStateOf(identity),
          rows_state: await db.rowsStateOf(PROFILE, DUPLICATE),
          first_seen_at: 1_000,
          last_seen_at: 1_000,
          alerted_at: 1_000
        }
      ]);
      expect(alerts(errors)).toBe(1);
      // Nothing written: both rows stay as they were.
      expect(await profileRows()).toEqual([STRAY, HANDLE].sort());
    });

    it('runs no after-commit work the savepoint undid', async () => {
      const ran = jest.fn();
      const original = db.applyIdentityPlan.bind(db);
      jest
        .spyOn(db, 'applyIdentityPlan')
        .mockImplementation(async (plan, block, now, conn, eventTimeOf) => {
          await afterCommit(conn, ran);
          return original(plan, block, now, conn, eventTimeOf);
        });
      const report = aReport();
      await mirrorAt(1_000).applyIdentity(chainIdentity(), report, AT);
      expect(report.parked).toEqual([`${PRINCIPAL}: ${DUPLICATE}`]);
      expect(ran).not.toHaveBeenCalled();
    });

    it('tries it again a day after it last failed, and keeps it parked while the stray row stays', async () => {
      const errors = jest.spyOn(logger, 'error');
      await mirrorAt(1_000).applyIdentity(chainIdentity(), aReport(), AT);
      const write = jest.spyOn(db, 'applyIdentityPlan');
      await mirrorAt(1_000 + DAY - 1).applyIdentity(
        chainIdentity(),
        aReport(),
        AT
      );
      expect(write).not.toHaveBeenCalled();
      const report = aReport();
      await mirrorAt(1_000 + DAY).applyIdentity(chainIdentity(), report, AT);
      expect(write).toHaveBeenCalledTimes(1);
      expect(report.parked).toEqual([`${PRINCIPAL}: ${DUPLICATE}`]);
      expect(await parkedRows()).toEqual([
        expect.objectContaining({
          first_seen_at: 1_000,
          last_seen_at: 1_000 + DAY,
          alerted_at: 1_000
        })
      ]);
      expect(alerts(errors)).toBe(1);
    });

    it('sends a duplicate key the old way without the table, with one warning on the read', async () => {
      const hidden = `${IDENTITY_CHAIN_PARKED_TABLE}_hidden`;
      await sqlExecutor.execute(
        `rename table ${IDENTITY_CHAIN_PARKED_TABLE} to ${hidden}`
      );
      try {
        const warns = jest.spyOn(logger, 'warn');
        const errors = jest.spyOn(logger, 'error');
        expect(await db.parkedIdentities()).toEqual(new Map());
        expect(
          warns.mock.calls.filter((it) =>
            String(it[0]).includes(`[NO ${IDENTITY_CHAIN_PARKED_TABLE} TABLE]`)
          )
        ).toHaveLength(1);
        await expect(
          mirrorAt(1_000).applyIdentity(chainIdentity(), aReport(), AT)
        ).rejects.toMatchObject({
          code: 'ER_DUP_ENTRY',
          message: expect.stringContaining(DUPLICATE)
        });
        expect(alerts(errors)).toBe(0);
        expect(await profileRows()).toEqual([STRAY, HANDLE].sort());
        // A relaunch's clearing has nothing to take off.
        await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
          db.clearParked(conn)
        );
      } finally {
        await sqlExecutor.execute(
          `rename table ${hidden} to ${IDENTITY_CHAIN_PARKED_TABLE}`
        );
      }
    });

    it("looks up a key's column once a run", async () => {
      const lookup = jest.spyOn(
        db as unknown as {
          uniqueColumnOf: (table: string, index: string) => Promise<unknown>;
        },
        'uniqueColumnOf'
      );
      const columns = new Map<string, string | null>();
      const first = await db.rowsStateOf(PROFILE, DUPLICATE, columns);
      expect(await db.rowsStateOf(PROFILE, DUPLICATE, columns)).toBe(first);
      await db.rowsStateOf(ANOTHER, DUPLICATE, columns);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(columns.get(`${PROFILES_TABLE}.PRIMARY`)).toBe(
        'normalised_handle'
      );
    });

    it('skips it after a restart: no write, no second alert', async () => {
      await mirrorAt(1_000).applyIdentity(chainIdentity(), aReport(), AT);
      const parked = await parkedRows();
      const errors = jest.spyOn(logger, 'error');
      const write = jest.spyOn(db, 'applyIdentityPlan');
      const report = aReport();
      const touched = await mirrorAt(2_000).applyIdentity(
        chainIdentity(),
        report,
        AT
      );
      expect(touched).toEqual([]);
      expect(write).not.toHaveBeenCalled();
      expect(report.parked).toEqual([]);
      expect(alerts(errors)).toBe(0);
      expect(await parkedRows()).toEqual(parked);
    });

    it('tries it again once the stray row is gone, writes it and takes it off', async () => {
      const errors = jest.spyOn(logger, 'error');
      await mirrorAt(1_000).applyIdentity(chainIdentity(), aReport(), AT);
      await sqlExecutor.execute(
        `delete from ${PROFILES_TABLE} where normalised_handle = :stray`,
        { stray: STRAY }
      );
      const report = aReport();
      await mirrorAt(2_000).applyIdentity(chainIdentity(), report, AT);
      expect(report.identities).toBe(1);
      expect(report.parked).toEqual([]);
      expect(await parkedRows()).toEqual([]);
      expect(await profileRows()).toEqual([HANDLE]);
      expect(alerts(errors)).toBe(1);
    });

    it('tries it again on a new handle, and keeps it parked without a second alert while the stray row stays', async () => {
      const errors = jest.spyOn(logger, 'error');
      await mirrorAt(1_000).applyIdentity(chainIdentity(), aReport(), AT);
      const renamed = chainIdentity({ handle: 'newname' });
      const report = aReport();
      await mirrorAt(2_000).applyIdentity(renamed, report, AT);
      const again = `Duplicate entry 'newname' for key '${PROFILES_TABLE}.PRIMARY'`;
      expect(report.parked).toEqual([`${PRINCIPAL}: ${again}`]);
      expect(await parkedRows()).toEqual([
        expect.objectContaining({
          error_message: again,
          chain_state: chainStateOf(renamed),
          first_seen_at: 1_000,
          last_seen_at: 2_000
        })
      ]);
      expect(alerts(errors)).toBe(1);
      expect(await profileRows()).toEqual([STRAY, HANDLE].sort());
    });

    it('throws any other error and parks nothing', async () => {
      const errors = jest.spyOn(logger, 'error');
      jest.spyOn(db, 'levelHeightOf').mockRejectedValueOnce(
        Object.assign(new Error('Lock wait timeout exceeded'), {
          code: 'ER_LOCK_WAIT_TIMEOUT',
          errno: 1205
        })
      );
      await expect(
        mirrorAt(1_000).applyIdentity(chainIdentity(), aReport(), AT)
      ).rejects.toThrow('Lock wait timeout exceeded');
      expect(await parkedRows()).toEqual([]);
      expect(alerts(errors)).toBe(0);
    });

    it("changes the rows state when the profile id's rows or the value's holders change", async () => {
      const before = await db.rowsStateOf(PROFILE, DUPLICATE);
      // The same value held by another profile's row: counted.
      const byAnother = await db.rowsStateOf(ANOTHER, DUPLICATE);
      await sqlExecutor.execute(
        `delete from ${PROFILES_TABLE} where normalised_handle = :stray`,
        { stray: STRAY }
      );
      expect(await db.rowsStateOf(PROFILE, DUPLICATE)).not.toBe(before);
      expect(await db.rowsStateOf(ANOTHER, DUPLICATE)).toBe(byAnother);
      await sqlExecutor.execute(
        `delete from ${PROFILES_TABLE} where normalised_handle = :handle`,
        { handle: HANDLE }
      );
      expect(await db.rowsStateOf(ANOTHER, DUPLICATE)).not.toBe(byAnother);
    });

    it('counts no holders for a key it cannot resolve', async () => {
      const none = await db.rowsStateOf(null, 'no duplicate here');
      for (const message of [
        // Without the table (an older MySQL).
        `Duplicate entry '${HANDLE}' for key 'PRIMARY'`,
        // A table an identity's write doesn't touch.
        `Duplicate entry '${HANDLE}' for key 'ratings.PRIMARY'`,
        // An index that isn't one unique column.
        `Duplicate entry '${PROFILE}-${A}' for key 'identities.idx_identities_p_id_c_key'`
      ]) {
        expect(await db.rowsStateOf(null, message)).toBe(none);
      }
      expect(await db.rowsStateOf(null, DUPLICATE)).not.toBe(none);
    });

    it('keeps first_seen_at and alerted_at when an entry is parked again, and takes entries off', async () => {
      const entry: ParkedIdentity = {
        principal_id: PRINCIPAL.toUpperCase().replace('0X', '0x'),
        profile_id: PROFILE,
        error_code: 'ER_DUP_ENTRY',
        error_message: DUPLICATE,
        chain_state: 'c1',
        rows_state: 'r1',
        first_seen_at: 10,
        last_seen_at: 10,
        alerted_at: null
      };
      await db.parkIdentity(entry);
      await db.parkedAlerted([PRINCIPAL], 15);
      await db.parkIdentity({
        ...entry,
        error_message: 'again',
        chain_state: 'c2',
        rows_state: 'r2',
        first_seen_at: 20,
        last_seen_at: 20,
        alerted_at: null
      });
      expect(await parkedRows()).toEqual([
        {
          ...entry,
          principal_id: PRINCIPAL,
          error_message: 'again',
          chain_state: 'c2',
          rows_state: 'r2',
          first_seen_at: 10,
          last_seen_at: 20,
          alerted_at: 15
        }
      ]);
      await db.unparkIdentity(PRINCIPAL);
      expect(await parkedRows()).toEqual([]);
      await db.parkIdentity(entry);
      await sqlExecutor.executeNativeQueriesInTransaction((conn) =>
        db.clearParked(conn)
      );
      expect(
        await sqlExecutor.execute(
          `select * from ${IDENTITY_CHAIN_PARKED_TABLE}`
        )
      ).toEqual([]);
    });
  }
);
