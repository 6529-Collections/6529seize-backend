import 'reflect-metadata';
import { formatTestQuery } from '@/tests/_setup/escape-test-scalar';
import {
  CONTENT_MODERATION_EVALUATIONS_TABLE,
  CONTENT_MODERATION_ITEMS_TABLE,
  DEVICE_SIGNED_EVENTS_TABLE,
  DROP_BOOKMARKS_TABLE,
  DROP_QUICKVOTE_SKIPS_TABLE,
  DROPS_TABLE,
  WAVE_RELAY_EVENTS_TABLE,
  WAVE_RELAY_REJECTS_TABLE,
  WAVE_RELAY_SUBSCRIPTIONS_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { relayWaveKey } from '@/wave-drop-index/relay-wave-key';
import { LEGACY_DM_DELETE_BY_KEY } from './legacy-dm-purge.inventory';
import {
  countOrphanedModerationEvaluations,
  executeLegacyDmPurge,
  planLegacyDmPurge,
  type LegacyDmDb,
  type LegacyDmSql
} from './legacy-dm-purge';

const CUTOFF = Date.parse('2026-12-01T00:00:00Z');
const hex = (n: number) => `0x${String(n).padStart(64, '0')}`;

/** The purge's `?` SQL on the test database's own connection. */
// The pool's connections format `:name` parameters; the purge's `?` ones are
// formatted here, as the CLI's driver does (arrays become lists).
type Connection = {
  query: (sql: string, callback: (error: unknown, result: any) => void) => void;
};
function sqlOn(connection: Connection): LegacyDmSql {
  const run = (sql: string, params: readonly unknown[] = []) =>
    new Promise<any>((resolve, reject) =>
      connection.query(formatTestQuery(sql, params), (error, result) =>
        error ? reject(error) : resolve(result)
      )
    );
  return {
    query: async (sql, params) => await run(sql, params),
    execute: async (sql, params) => (await run(sql, params)).affectedRows
  };
}
const inTransaction = <T>(work: (tx: LegacyDmSql) => Promise<T>) =>
  sqlExecutor.executeNativeQueriesInTransaction((tx) =>
    work(sqlOn(tx.connection as Connection))
  );
const db: LegacyDmDb = {
  query: (sql, params) => inTransaction((tx) => tx.query(sql, params)),
  execute: (sql, params) => inTransaction((tx) => tx.execute(sql, params)),
  inTransaction
};

const dmGroup = aUserGroup({ is_direct_message: true });
const dmWave = aWave({
  is_direct_message: true,
  chat_group_id: dmGroup.id,
  description_drop_id: 'dm-description'
});
const publicWave = aWave({ description_drop_id: 'public-description' });
// A wave the chain holds, as the chain mirror writes it: its chain id.
const chainWave = aWave(
  { description_drop_id: 'chain-description' },
  { id: hex(7), name: 'chain wave' }
);

const drop = (id: string, waveId: string) => ({
  id,
  wave_id: waveId,
  author_id: 'author-1',
  created_at: 1,
  title: null,
  parts_count: 1,
  drop_type: 'CHAT'
});

const relayEvent = (
  n: number,
  wave: string,
  dropId: string | null,
  kind = 1,
  waveKey: string | null = null
) => ({
  event_id: hex(100 + n),
  relay_id: 'relay-1',
  wave,
  wave_key: waveKey,
  drop_id: dropId,
  kind,
  author: `0x${'1'.repeat(40)}`,
  device_key: hex(200),
  auth_ref: hex(300),
  seq: n,
  claimed_time: 1,
  event: { id: hex(100 + n) },
  grant_proof: {},
  origin: 'relay',
  event_origin: 'OPERATION',
  status: 'logged',
  received_at: 1
});

const keyOf = (id: string) => relayWaveKey(id) as string;
const dashless = (id: string) => id.replace(/-/g, '');

/** A copy a relay sent that failed a check, under the wave it named. */
const reject = (n: number, wave: string) => ({
  event_id: hex(400 + n),
  relay_id: 'relay-1',
  wave,
  reason: 'bad signature',
  event: { id: hex(400 + n) },
  grant_proof: {},
  received_at: 1
});

describeWithSeed(
  "Legacy DM purge: the drop index's relay events",
  [
    withUserGroups([dmGroup]),
    withWaves([dmWave, publicWave, chainWave]),
    {
      table: DROPS_TABLE,
      rows: [
        drop('dm-description', dmWave.id),
        drop('dm-drop', dmWave.id),
        drop('public-drop', publicWave.id),
        drop('chain-drop', chainWave.id)
      ]
    },
    {
      table: WAVE_RELAY_EVENTS_TABLE,
      rows: [
        // A direct message's: by its wave, and by its drop.
        relayEvent(1, dmWave.id, 'dm-drop'),
        relayEvent(2, dmWave.id, null),
        relayEvent(3, dmWave.id, 'dm-description'),
        // A public wave's, and a wave the chain holds: never touched.
        relayEvent(4, publicWave.id, 'public-drop'),
        relayEvent(5, chainWave.id, 'chain-drop'),
        relayEvent(6, chainWave.id, null),
        // Reactions (kind 4) in a public wave and in a wave the chain holds
        // that name the DM's drop: they are those waves' events, and stay.
        relayEvent(7, publicWave.id, 'dm-drop', 4),
        relayEvent(8, chainWave.id, 'dm-drop', 4),
        // The DM wave named another way a relay may: its id without
        // dashes, and its derived key. Both carry its key.
        relayEvent(9, dashless(dmWave.id), null, 1, keyOf(dmWave.id)),
        relayEvent(10, keyOf(dmWave.id), null, 1, keyOf(dmWave.id)),
        // Another wave named by its key: stays.
        relayEvent(11, keyOf(publicWave.id), null, 1, keyOf(publicWave.id))
      ]
    },
    {
      table: WAVE_RELAY_REJECTS_TABLE,
      rows: [
        // The DM wave's, under each name: deleted.
        reject(1, keyOf(dmWave.id)),
        reject(2, dmWave.id),
        reject(3, dashless(dmWave.id)),
        // Other waves': stay.
        reject(4, keyOf(publicWave.id)),
        reject(5, chainWave.id)
      ]
    },
    {
      table: WAVE_RELAY_SUBSCRIPTIONS_TABLE,
      rows: [
        // Cursors only: kept.
        {
          relay_id: 'relay-1',
          wave: keyOf(dmWave.id),
          log_epoch: 1,
          rseq: 9,
          updated_at: 1
        },
        { relay_id: 'relay-1', wave: '*', log_epoch: 1, rseq: 9, updated_at: 1 }
      ]
    }
  ],
  () => {
    const left = async () =>
      (
        await db.query<{ event_id: string }>(
          `select event_id from ${WAVE_RELAY_EVENTS_TABLE} order by event_id`
        )
      ).map((row) => row.event_id);

    const rejectsLeft = async () =>
      (
        await db.query<{ event_id: string }>(
          `select event_id from ${WAVE_RELAY_REJECTS_TABLE} order by event_id`
        )
      ).map((row) => row.event_id);
    const subscriptionsLeft = async () =>
      (
        await db.query<{ c: number }>(
          `select count(*) as c from ${WAVE_RELAY_SUBSCRIPTIONS_TABLE}`
        )
      )[0].c;

    it("plans only a direct message's relay events, by its wave and its relay key", async () => {
      const plan = await planLegacyDmPurge(db);
      expect(plan.dmWaves).toBe(1);
      // By wave: the DM wave's three. Nothing by drop, so the other waves'
      // events that name a DM drop aren't counted.
      expect(plan.rows[WAVE_RELAY_EVENTS_TABLE]).toBeUndefined();
      expect(plan.rows[`${WAVE_RELAY_EVENTS_TABLE} (by wave)`]).toBe(3);
      // By relay key: the two named without dashes or by key; the three
      // rejected copies under its names.
      expect(plan.rows[`${WAVE_RELAY_EVENTS_TABLE} (by relay key)`]).toBe(2);
      expect(plan.rows[`${WAVE_RELAY_REJECTS_TABLE} (by relay key)`]).toBe(3);
    });

    it("deletes only a direct message's relay events, not other waves' that name its drop", async () => {
      const result = await executeLegacyDmPurge(db, {
        nowMillis: CUTOFF,
        cutoffMillis: CUTOFF
      });
      expect(result.waves).toBe(1);
      expect(await left()).toEqual([
        hex(104),
        hex(105),
        hex(106),
        hex(107),
        hex(108),
        hex(111)
      ]);
      expect(await rejectsLeft()).toEqual([hex(404), hex(405)]);
      expect(await subscriptionsLeft()).toBe(2);
      // A second run finds nothing more to delete.
      await executeLegacyDmPurge(db, {
        nowMillis: CUTOFF,
        cutoffMillis: CUTOFF
      });
      expect(await left()).toEqual([
        hex(104),
        hex(105),
        hex(106),
        hex(107),
        hex(108),
        hex(111)
      ]);
      expect(await rejectsLeft()).toEqual([hex(404), hex(405)]);
      expect(await subscriptionsLeft()).toBe(2);
    });

    it('refuses before the cutoff and deletes nothing', async () => {
      await expect(
        executeLegacyDmPurge(db, {
          nowMillis: CUTOFF - 1,
          cutoffMillis: CUTOFF
        })
      ).rejects.toThrow('has not passed');
      expect(await left()).toHaveLength(11);
      expect(await rejectsLeft()).toHaveLength(5);
    });
  }
);

/** A DROP moderation item, as moderation review writes one. */
const moderationItem = (
  id: string,
  subjectId: string,
  publishedSubjectId: string | null,
  waveId: string
) => ({
  id,
  subject_type: 'DROP',
  subject_id: subjectId,
  author_profile_id: 'author-1',
  actor_profile_id: null,
  operation: 'CREATE',
  policy_family: 'DROP',
  policy_version: 'v1',
  content_fingerprint: 'f'.repeat(64),
  scope: { wave_id: waveId },
  evidence: null,
  outcome: 'ALLOW',
  trigger: 'test',
  review_status: 'NONE',
  override: null,
  permit_expires_at: null,
  permit_consumed_at: null,
  published_subject_id: publishedSubjectId,
  suppressed: false,
  version: 1,
  created_at: 1,
  updated_at: 1,
  evidence_expires_at: null
});

const evaluation = (itemId: string) => ({
  id: `eval-${itemId}`,
  item_id: itemId,
  retry_of: null,
  trigger: 'test',
  outcome: 'ALLOW',
  provider: null,
  model: null,
  policy_version: 'v1',
  result: null,
  cache_hit: false,
  fallback: null,
  started_at: 1,
  completed_at: 1
});

const MODERATION_ITEMS = [
  // A direct message's: its drop, a later revision published as that drop,
  // its description drop, and a rejected draft known only by the wave.
  moderationItem('dm-item', 'dm-drop', 'dm-drop', dmWave.id),
  moderationItem('dm-revision-item', 'dm-draft', 'dm-drop', dmWave.id),
  moderationItem('dm-description-item', 'dm-description', null, dmWave.id),
  moderationItem('dm-rejected-item', 'dm-rejected-draft', null, dmWave.id),
  // A public wave's: stays.
  moderationItem('public-item', 'public-drop', 'public-drop', publicWave.id)
];

/** A device-signed event, as the signed write path stores one. */
const signedEvent = (n: number, waveId: string, dropId: string | null) => ({
  id: hex(600 + n),
  kind: 1,
  kind_version: 1,
  wave_id: waveId,
  drop_id: dropId,
  author: `0x${'2'.repeat(40)}`,
  profile_id: 'author-1',
  key_type: 1,
  device_key: hex(700),
  grant_id: hex(800),
  seq: n,
  anchor: 1,
  claimed_time: 1,
  refs: '[]',
  body: null,
  body_hash: hex(900),
  body_size: 0,
  signature: `0x${'3'.repeat(128)}`,
  created_at: 1
});

const bookmark = (identityId: string, dropId: string) => ({
  identity_id: identityId,
  drop_id: dropId,
  bookmarked_at: 1
});

const quickvoteSkip = (identityId: string, waveId: string, dropId: string) => ({
  identity_id: identityId,
  wave_id: waveId,
  drop_id: dropId,
  skipped_at: 1
});

/** A relay reject as an insert takes it: its JSON columns as text. */
const rejectRow = (n: number, wave: string) => {
  const row = reject(n, wave);
  return {
    ...row,
    event: JSON.stringify(row.event),
    grant_proof: JSON.stringify(row.grant_proof)
  };
};

describeWithSeed(
  'Legacy DM purge: deletes by key',
  [
    withUserGroups([dmGroup]),
    withWaves([dmWave, publicWave]),
    {
      table: DROPS_TABLE,
      rows: [
        drop('dm-description', dmWave.id),
        drop('dm-drop', dmWave.id),
        drop('public-drop', publicWave.id)
      ]
    },
    { table: CONTENT_MODERATION_ITEMS_TABLE, rows: MODERATION_ITEMS },
    {
      table: CONTENT_MODERATION_EVALUATIONS_TABLE,
      rows: MODERATION_ITEMS.map((item) => evaluation(item.id))
    },
    {
      table: DEVICE_SIGNED_EVENTS_TABLE,
      rows: [
        // The DM's: one for its drop, one known only by the wave.
        signedEvent(1, dmWave.id, 'dm-drop'),
        signedEvent(2, dmWave.id, null),
        // The public wave's: stays.
        signedEvent(3, publicWave.id, 'public-drop')
      ]
    },
    {
      table: DROP_BOOKMARKS_TABLE,
      rows: [
        // Two of the DM's in one key batch: the delete binds two tuples.
        bookmark('reader-1', 'dm-drop'),
        bookmark('reader-3', 'dm-drop'),
        bookmark('reader-1', 'public-drop')
      ]
    },
    {
      table: DROP_QUICKVOTE_SKIPS_TABLE,
      rows: [
        quickvoteSkip('reader-1', dmWave.id, 'dm-drop'),
        quickvoteSkip('reader-3', dmWave.id, 'dm-drop'),
        quickvoteSkip('reader-1', publicWave.id, 'public-drop')
      ]
    },
    {
      table: WAVE_RELAY_REJECTS_TABLE,
      rows: [reject(11, dmWave.id), reject(12, publicWave.id)]
    }
  ],
  () => {
    const idsOf = async (table: string, column = 'id') =>
      (
        await db.query<Record<string, string>>(
          `select ${column} as k from ${table} order by k`
        )
      ).map((row) => row.k);

    it('keys each table it deletes by key by its primary key', async () => {
      for (const [table, key] of Object.entries(LEGACY_DM_DELETE_BY_KEY)) {
        const primary = (
          await db.query<{ column_name: string }>(
            `select column_name as column_name from information_schema.key_column_usage
             where table_schema = database() and table_name = ? and constraint_name = 'PRIMARY'
             order by ordinal_position`,
            [table]
          )
        ).map((row) => row.column_name);
        expect([table, primary]).toEqual([table, key]);
      }
    });

    it("deletes a direct message's rows by key and keeps other waves'", async () => {
      expect(await countOrphanedModerationEvaluations(db)).toBe(0);
      const result = await executeLegacyDmPurge(db, {
        nowMillis: CUTOFF,
        cutoffMillis: CUTOFF
      });
      expect(result.waves).toBe(1);
      // Evaluations went with their items: none left without one.
      expect(await countOrphanedModerationEvaluations(db)).toBe(0);
      expect(await idsOf(CONTENT_MODERATION_ITEMS_TABLE)).toEqual([
        'public-item'
      ]);
      expect(await idsOf(CONTENT_MODERATION_EVALUATIONS_TABLE)).toEqual([
        'eval-public-item'
      ]);
      expect(await idsOf(DEVICE_SIGNED_EVENTS_TABLE)).toEqual([hex(603)]);
      expect(await idsOf(DROP_BOOKMARKS_TABLE, 'drop_id')).toEqual([
        'public-drop'
      ]);
      // By the drop and its revision, by the description drop, then the
      // rejected draft by the wave.
      expect(result.rows[CONTENT_MODERATION_ITEMS_TABLE]).toBe(3);
      expect(result.rows[`${CONTENT_MODERATION_ITEMS_TABLE} (by wave)`]).toBe(
        1
      );
      expect(result.rows[CONTENT_MODERATION_EVALUATIONS_TABLE]).toBe(3);
      expect(
        result.rows[`${CONTENT_MODERATION_EVALUATIONS_TABLE} (by wave)`]
      ).toBe(1);
      expect(result.rows[DEVICE_SIGNED_EVENTS_TABLE]).toBe(1);
      expect(result.rows[`${DEVICE_SIGNED_EVENTS_TABLE} (by wave)`]).toBe(1);
      // Both DM bookmarks in one statement: the tuples bind as row values.
      expect(result.rows[DROP_BOOKMARKS_TABLE]).toBe(2);
      // The three-column key, two tuples at once, and the relay step by key.
      expect(await idsOf(DROP_QUICKVOTE_SKIPS_TABLE, 'wave_id')).toEqual([
        publicWave.id
      ]);
      expect(result.rows[DROP_QUICKVOTE_SKIPS_TABLE]).toBe(2);
      expect(await idsOf(WAVE_RELAY_REJECTS_TABLE, 'event_id')).toEqual([
        hex(412)
      ]);
      expect(result.rows[`${WAVE_RELAY_REJECTS_TABLE} (by relay key)`]).toBe(1);
    });

    it('counts an evaluation left without its item', async () => {
      await db.execute(
        `insert into ${CONTENT_MODERATION_EVALUATIONS_TABLE} set ?`,
        [evaluation('no-such-item')]
      );
      expect(await countOrphanedModerationEvaluations(db)).toBe(1);
    });

    it('locks no row of another wave, so live writes in progress never wait on it', async () => {
      // The purge's transactions give up on any lock wait after a second.
      const impatient: LegacyDmDb = {
        ...db,
        inTransaction: (work) =>
          inTransaction(async (tx) => {
            const [{ previous }] = await tx.query<{ previous: number }>(
              'select @@session.innodb_lock_wait_timeout as previous'
            );
            await tx.execute('set session innodb_lock_wait_timeout = 1');
            try {
              return await work(tx);
            } finally {
              await tx.execute('set session innodb_lock_wait_timeout = ?', [
                previous
              ]);
            }
          })
      };
      // Another wave's writes, held open for the whole purge: a drop being
      // published (its moderation item), a new signed event, bookmark,
      // quickvote skip and relay reject.
      const result = await sqlExecutor.executeNativeQueriesInTransaction(
        async (live) => {
          const sql = sqlOn(live.connection as Connection);
          await sql.execute(
            `update ${CONTENT_MODERATION_ITEMS_TABLE}
             set published_subject_id = ?, version = version + 1 where id = ?`,
            ['public-drop-2', 'public-item']
          );
          const event = signedEvent(4, publicWave.id, 'public-drop');
          await sql.execute(`insert into ${DEVICE_SIGNED_EVENTS_TABLE} set ?`, [
            event
          ]);
          await sql.execute(`insert into ${DROP_BOOKMARKS_TABLE} set ?`, [
            bookmark('reader-2', 'public-drop')
          ]);
          await sql.execute(`insert into ${DROP_QUICKVOTE_SKIPS_TABLE} set ?`, [
            quickvoteSkip('reader-2', publicWave.id, 'public-drop')
          ]);
          await sql.execute(`insert into ${WAVE_RELAY_REJECTS_TABLE} set ?`, [
            rejectRow(13, publicWave.id)
          ]);
          return await executeLegacyDmPurge(impatient, {
            nowMillis: CUTOFF,
            cutoffMillis: CUTOFF
          });
        }
      );
      expect(result.waves).toBe(1);
      expect(await idsOf(CONTENT_MODERATION_ITEMS_TABLE)).toEqual([
        'public-item'
      ]);
      expect(await idsOf(CONTENT_MODERATION_EVALUATIONS_TABLE)).toEqual([
        'eval-public-item'
      ]);
      expect(await idsOf(DEVICE_SIGNED_EVENTS_TABLE)).toEqual([
        hex(603),
        hex(604)
      ]);
      expect(await idsOf(DROP_BOOKMARKS_TABLE, 'identity_id')).toEqual([
        'reader-1',
        'reader-2'
      ]);
      expect(await idsOf(DROP_QUICKVOTE_SKIPS_TABLE, 'identity_id')).toEqual([
        'reader-1',
        'reader-2'
      ]);
      expect(await idsOf(WAVE_RELAY_REJECTS_TABLE, 'event_id')).toEqual([
        hex(412),
        hex(413)
      ]);
    });
  }
);
