import 'reflect-metadata';
import * as mysql from 'mysql';
import {
  DROP_MEDIA_UPLOADS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  PINNED_WAVES_TABLE,
  PROFILE_GROUPS_TABLE,
  USER_GROUPS_TABLE,
  VIEWER_GROUP_SET_MEMBERS_TABLE,
  VIEWER_GROUP_SETS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVES_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import type {
  LegacyDmDb,
  LegacyDmMediaEntry,
  LegacyDmSql
} from './legacy-dm-purge';
import { executeLegacyDmShells, planLegacyDmShells } from './legacy-dm-shells';

const CUTOFF = Date.parse('2026-12-04T00:00:00Z');

// The pool's connections format `:name` parameters; the shells' `?` ones are
// formatted here, as the CLI's driver does (arrays become lists).
type Connection = {
  query: (sql: string, callback: (error: unknown, result: any) => void) => void;
};
function sqlOn(connection: Connection): LegacyDmSql {
  const run = (sql: string, params: readonly unknown[] = []) =>
    new Promise<any>((resolve, reject) =>
      connection.query(mysql.format(sql, [...params]), (error, result) =>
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

// Two DM waves share group A (the 11 shared groups in production); B has one
// wave; O is a DM group no wave uses any more; P is a public group.
const groupA = aUserGroup({
  is_direct_message: true,
  profile_group_id: 'pg-a'
});
const groupB = aUserGroup({
  is_direct_message: true,
  profile_group_id: 'pg-b'
});
const groupO = aUserGroup({
  is_direct_message: true,
  profile_group_id: 'pg-o'
});
const groupP = aUserGroup({
  is_direct_message: false,
  profile_group_id: 'pg-p'
});
const dm = (group: typeof groupA, description: string) =>
  aWave({
    is_direct_message: true,
    chat_group_id: group.id,
    visibility_group_id: group.id,
    admin_group_id: group.id,
    description_drop_id: description
  });
const waveA1 = dm(groupA, 'd-a1');
const waveA2 = dm(groupA, 'd-a2');
const waveB = dm(groupB, 'd-b');
const publicWave = aWave({
  visibility_group_id: groupP.id,
  description_drop_id: 'd-p'
});

const drop = (id: string, waveId: string) => ({
  id,
  wave_id: waveId,
  author_id: 'p1',
  created_at: 1,
  title: null,
  parts_count: 1,
  drop_type: 'CHAT'
});
const part = (dropId: string) => ({
  drop_id: dropId,
  drop_part_id: 1,
  content: 'gm! :gm1:',
  quoted_drop_id: null,
  quoted_drop_part_id: null
});
const member = (list: string, profile: string) => ({
  profile_group_id: list,
  profile_id: profile
});
const upload = (id: string, waveId: string | null) => ({
  id,
  profile_id: 'p1',
  source: 'drop',
  public_key: `drops/${id}/${id}.jpg`,
  public_url: `https://cdn.example/drops/${id}/${id}.jpg`,
  ingest_bucket: 'ingest',
  ingest_key: `prod/drop-media-ingest/drops/${id}.jpg`,
  s3_upload_id: `session-${id}`,
  declared_mime_type: 'image/jpeg',
  status: 'ready',
  error_reason: null,
  drop_id: null,
  wave_id: waveId,
  created_at: 1,
  updated_at: 1,
  completed_at: null
});
const subscription = (subscriber: string, waveId: string) => ({
  subscriber_id: subscriber,
  target_id: waveId,
  target_type: 'WAVE',
  target_action: 'DROP_CREATED',
  wave_id: waveId
});

const seed = (extraWaves: ReturnType<typeof aWave>[] = []) => [
  withUserGroups([groupA, groupB, groupO, groupP]),
  withWaves([waveA1, waveA2, waveB, publicWave, ...extraWaves]),
  {
    table: DROPS_TABLE,
    rows: [
      drop('d-a1', waveA1.id),
      drop('d-a2', waveA2.id),
      drop('d-b', waveB.id),
      drop('d-p', publicWave.id),
      drop('public-drop', publicWave.id)
    ]
  },
  {
    table: DROPS_PARTS_TABLE,
    rows: ['d-a1', 'd-a2', 'd-b', 'd-p', 'public-drop'].map(part)
  },
  {
    table: PROFILE_GROUPS_TABLE,
    rows: [
      member('pg-a', 'p1'),
      member('pg-a', 'p2'),
      member('pg-b', 'p1'),
      member('pg-b', 'p3'),
      member('pg-o', 'p4'),
      member('pg-p', 'p1'),
      member('pg-p', 'p5')
    ]
  },
  {
    table: WAVE_READER_METRICS_TABLE,
    rows: [
      { wave_id: waveA1.id, reader_id: 'p1', latest_read_timestamp: 1 },
      { wave_id: publicWave.id, reader_id: 'p1', latest_read_timestamp: 1 }
    ]
  },
  {
    table: PINNED_WAVES_TABLE,
    rows: [
      { profile_id: 'p1', wave_id: waveB.id, position: 1 },
      { profile_id: 'p1', wave_id: publicWave.id, position: 2 }
    ]
  },
  {
    table: IDENTITY_SUBSCRIPTIONS_TABLE,
    rows: [subscription('p2', waveA2.id), subscription('p1', publicWave.id)]
  },
  {
    table: VIEWER_GROUP_SETS_TABLE,
    rows: [
      {
        set_hash: 'h'.repeat(64),
        group_count: 2,
        created_at: 1,
        last_used_at: 1
      }
    ]
  },
  {
    table: VIEWER_GROUP_SET_MEMBERS_TABLE,
    rows: [
      { set_hash: 'h'.repeat(64), group_id: groupA.id },
      { set_hash: 'h'.repeat(64), group_id: groupP.id }
    ]
  },
  {
    table: DROP_MEDIA_UPLOADS_TABLE,
    rows: [upload('up-orphan', null), upload('up-linked', publicWave.id)]
  }
];

const ids = async (sql: string) =>
  (await db.query<{ id: unknown }>(sql)).map((r) => String(r.id)).sort();
const count = async (table: string) =>
  Number(
    (await db.query<{ c: unknown }>(`select count(*) as c from ${table}`))[0].c
  );

describeWithSeed('Legacy DM shell deletion', seed(), () => {
  it('plans waves, groups, member lists and listed orphan uploads', async () => {
    const plan = await planLegacyDmShells(db, ['up-orphan', 'up-gone']);
    expect(plan.dmWaves).toBe(3);
    expect(plan.dmGroups).toBe(3);
    expect(plan.orphanDmGroups).toBe(1);
    expect(plan.sharedDmGroups).toBe(1);
    expect(plan.memberRows).toBe(5);
    expect(Object.values(plan.blockers).every((n) => n === 0)).toBe(true);
    expect(plan.rows[WAVE_READER_METRICS_TABLE]).toBe(1);
    expect(plan.rows[PINNED_WAVES_TABLE]).toBe(1);
    expect(plan.rows[IDENTITY_SUBSCRIPTIONS_TABLE]).toBe(1);
    expect(plan.rows[VIEWER_GROUP_SET_MEMBERS_TABLE]).toBe(1);
    expect(plan.orphanUploads).toEqual({
      listed: 2,
      deletable: 1,
      missing: 1,
      linked: 0
    });
  });

  it('deletes every DM shell and keeps public waves, groups and set members', async () => {
    const media: LegacyDmMediaEntry[] = [];
    const result = await executeLegacyDmShells(db, {
      nowMillis: CUTOFF,
      cutoffMillis: CUTOFF,
      orphanUploadIds: ['up-orphan'],
      onMedia: (entries) => media.push(...entries)
    });
    expect(result.groups).toBe(3);
    expect(result.waves).toBe(3);
    expect(await ids(`select id from ${WAVES_TABLE}`)).toEqual([publicWave.id]);
    expect(await ids(`select id from ${USER_GROUPS_TABLE}`)).toEqual([
      groupP.id
    ]);
    expect(
      await ids(`select profile_id as id from ${PROFILE_GROUPS_TABLE}`)
    ).toEqual(['p1', 'p5']);
    expect(await ids(`select id from ${DROPS_TABLE}`)).toEqual([
      'd-p',
      'public-drop'
    ]);
    expect(await ids(`select drop_id as id from ${DROPS_PARTS_TABLE}`)).toEqual(
      ['d-p', 'public-drop']
    );
    expect(
      await ids(`select wave_id as id from ${WAVE_READER_METRICS_TABLE}`)
    ).toEqual([publicWave.id]);
    expect(
      await ids(`select wave_id as id from ${PINNED_WAVES_TABLE}`)
    ).toEqual([publicWave.id]);
    expect(
      await ids(`select target_id as id from ${IDENTITY_SUBSCRIPTIONS_TABLE}`)
    ).toEqual([publicWave.id]);
    // The set keeps its header and its public member; only the DM group's row goes.
    expect(await count(VIEWER_GROUP_SETS_TABLE)).toBe(1);
    expect(
      await ids(`select group_id as id from ${VIEWER_GROUP_SET_MEMBERS_TABLE}`)
    ).toEqual([groupP.id]);
    expect(await ids(`select id from ${DROP_MEDIA_UPLOADS_TABLE}`)).toEqual([
      'up-linked'
    ]);
    expect(
      media.map((m) => (m.kind === 'upload_object' ? m.key : '')).sort()
    ).toEqual([
      'drops/up-orphan/up-orphan.jpg',
      'prod/drop-media-ingest/drops/up-orphan.jpg'
    ]);
    // A second run finds nothing more.
    const again = await executeLegacyDmShells(db, {
      nowMillis: CUTOFF,
      cutoffMillis: CUTOFF,
      orphanUploadIds: ['up-orphan']
    });
    expect(again.groups).toBe(0);
    expect(again.waves).toBe(0);
    expect(await ids(`select id from ${WAVES_TABLE}`)).toEqual([publicWave.id]);
  });

  it('stops after maxGroups and finishes on the next run, never splitting a group from its waves', async () => {
    await executeLegacyDmShells(db, {
      nowMillis: CUTOFF,
      cutoffMillis: CUTOFF,
      maxGroups: 1
    });
    const groupsLeft = await ids(
      `select id from ${USER_GROUPS_TABLE} where is_direct_message = 1`
    );
    expect(groupsLeft).toHaveLength(2);
    // Every DM wave left still has its group.
    const orphanWaves = await db.query<{ c: unknown }>(
      `select count(*) as c from ${WAVES_TABLE} w
       where w.is_direct_message = 1 and not exists (
         select 1 from ${USER_GROUPS_TABLE} g where g.id = w.chat_group_id)`
    );
    expect(Number(orphanWaves[0].c)).toBe(0);
    await executeLegacyDmShells(db, {
      nowMillis: CUTOFF,
      cutoffMillis: CUTOFF
    });
    expect(
      await ids(
        `select id from ${USER_GROUPS_TABLE} where is_direct_message = 1`
      )
    ).toEqual([]);
  });

  it('refuses a listed upload that now has a wave, and deletes nothing', async () => {
    await expect(
      executeLegacyDmShells(db, {
        nowMillis: CUTOFF,
        cutoffMillis: CUTOFF,
        orphanUploadIds: ['up-orphan', 'up-linked']
      })
    ).rejects.toThrow(/listed uploads now have a drop or a wave/);
    expect(await count(WAVES_TABLE)).toBe(4);
    expect(await count(DROP_MEDIA_UPLOADS_TABLE)).toBe(2);
  });

  it('refuses before the cutoff and deletes nothing', async () => {
    await expect(
      executeLegacyDmShells(db, { nowMillis: CUTOFF - 1, cutoffMillis: CUTOFF })
    ).rejects.toThrow(/has not passed/);
    expect(await count(WAVES_TABLE)).toBe(4);
  });
});

// A public wave that shows only to DM group A's members.
const borrower = aWave({
  visibility_group_id: groupA.id,
  description_drop_id: 'd-borrower'
});

describeWithSeed(
  'Legacy DM shell deletion: a DM group another wave uses',
  seed([borrower]),
  () => {
    it('counts the blocker and refuses to delete anything', async () => {
      const plan = await planLegacyDmShells(db);
      expect(plan.blockers['non-DM waves using a DM group']).toBe(1);
      await expect(
        executeLegacyDmShells(db, { nowMillis: CUTOFF, cutoffMillis: CUTOFF })
      ).rejects.toThrow(/non-DM waves using a DM group/);
      expect(await count(WAVES_TABLE)).toBe(5);
      expect(await count(PROFILE_GROUPS_TABLE)).toBe(7);
    });
  }
);
