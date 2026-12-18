import 'reflect-metadata';
import { formatTestQuery } from '@/tests/_setup/escape-test-scalar';
import {
  DROP_MEDIA_TABLE,
  DROP_MEDIA_UPLOADS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  PINNED_WAVES_TABLE,
  PROFILE_GROUPS_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE,
  USER_GROUPS_TABLE,
  VIEWER_GROUP_SET_MEMBERS_TABLE,
  VIEWER_GROUP_SETS_TABLE,
  WAVE_CURATIONS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVE_RELAY_SUBSCRIPTIONS_TABLE,
  WAVES_TABLE,
  WS_CONNECTIONS_TABLE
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
import {
  executeLegacyDmShells,
  LEGACY_DM_SHELL_SOCKETS_CLEARED,
  planLegacyDmShells,
  type LegacyDmShellJournal,
  type LegacyDmShellJournalEntry
} from './legacy-dm-shells';

const CUTOFF = Date.parse('2026-12-04T00:00:00Z');
const run = { nowMillis: CUTOFF, cutoffMillis: CUTOFF, heldWaveIds: [] };

// The pool's connections format `:name` parameters; the shells' `?` ones are
// formatted here, as the CLI's driver does (arrays become lists).
type Connection = {
  query: (sql: string, callback: (error: unknown, result: any) => void) => void;
};
function sqlOn(connection: Connection): LegacyDmSql {
  const exec = (sql: string, params: readonly unknown[] = []) =>
    new Promise<any>((resolve, reject) =>
      connection.query(formatTestQuery(sql, params), (error, result) =>
        error ? reject(error) : resolve(result)
      )
    );
  return {
    query: async (sql, params) => await exec(sql, params),
    execute: async (sql, params) => (await exec(sql, params)).affectedRows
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
/** Fails on anything but a SELECT: the plan must only read. */
const readOnly: LegacyDmSql = {
  query: (sql, params) => {
    if (!/^\s*select\b/i.test(sql)) throw new Error(`not a select: ${sql}`);
    return db.query(sql, params);
  },
  execute: (sql) => {
    throw new Error(`plan wrote: ${sql}`);
  }
};

// Two DM groups share member list pg-a (A has two waves, C one); B has one
// wave; O is a DM group no wave uses any more; P is a public group.
const groupA = aUserGroup({
  is_direct_message: true,
  profile_group_id: 'pg-a'
});
const groupC = aUserGroup({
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
const waveC = dm(groupC, 'd-c');
const publicWave = aWave({
  visibility_group_id: groupP.id,
  description_drop_id: 'd-p'
});
const dmWaves = [waveA1, waveA2, waveB, waveC];
// A DM-flagged wave whose group was already missing before any run.
const strandedWave = aWave({
  is_direct_message: true,
  chat_group_id: 'missing-group',
  description_drop_id: 'd-s'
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
const upload = (id: string, waveId: string | null, createdAt = 1) => ({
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
  created_at: createdAt,
  updated_at: createdAt,
  completed_at: null
});
const subscription = (subscriber: string, waveId: string) => ({
  subscriber_id: subscriber,
  target_id: waveId,
  target_type: 'WAVE',
  target_action: 'DROP_CREATED',
  wave_id: waveId
});
const activity = (id: string, type: string, waveId: string) => ({
  id,
  profile_id: 'p1',
  target_id: `drop-of-${id}`,
  contents: JSON.stringify({ reaction: ':+1:' }),
  type,
  additional_data_1: 'p2',
  additional_data_2: waveId
});
const curation = (id: string, waveId: string, groupId: string) => ({
  id,
  name: id,
  wave_id: waveId,
  community_group_id: groupId,
  created_at: 1,
  updated_at: 1
});
const socket = (id: string, waveId: string) => ({
  connection_id: id,
  jwt_expiry: 1,
  identity_id: 'p1',
  wave_id: waveId,
  open_wave_id: waveId
});

const seed = (
  extra: {
    waves?: ReturnType<typeof aWave>[];
    drops?: object[];
    curations?: object[];
  } = {}
) => [
  withUserGroups([groupA, groupB, groupC, groupO, groupP]),
  withWaves([...dmWaves, publicWave, strandedWave, ...(extra.waves ?? [])]),
  {
    table: DROPS_TABLE,
    rows: [
      drop('d-a1', waveA1.id),
      drop('d-a2', waveA2.id),
      drop('d-b', waveB.id),
      drop('d-c', waveC.id),
      drop('d-p', publicWave.id),
      drop('public-drop', publicWave.id),
      ...(extra.drops ?? [])
    ]
  },
  {
    table: DROPS_PARTS_TABLE,
    rows: ['d-a1', 'd-a2', 'd-b', 'd-c', 'd-p', 'public-drop'].map(part)
  },
  {
    table: DROP_MEDIA_TABLE,
    rows: [
      {
        drop_id: 'd-b',
        drop_part_id: 1,
        url: 'https://cdn.example/drops/d-b/photo.jpg',
        mime_type: 'image/jpeg',
        wave_id: waveB.id
      }
    ]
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
      { wave_id: publicWave.id, reader_id: 'p1', latest_read_timestamp: 1 },
      // A row of a wave an earlier, interrupted run already deleted.
      { wave_id: 'gone-wave', reader_id: 'p1', latest_read_timestamp: 1 }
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
    table: PROFILES_ACTIVITY_LOGS_TABLE,
    rows: [
      activity('log-dm-created', 'DROP_CREATED', waveA1.id),
      activity('log-dm-reacted', 'DROP_REACTED', waveB.id),
      activity('log-public', 'DROP_CREATED', publicWave.id)
    ]
  },
  {
    table: WS_CONNECTIONS_TABLE,
    rows: [socket('c-dm', waveB.id), socket('c-public', publicWave.id)]
  },
  {
    table: WAVE_RELAY_SUBSCRIPTIONS_TABLE,
    rows: [
      { relay_id: 'r1', wave: waveA1.id, log_epoch: 1, rseq: 1, updated_at: 1 }
    ]
  },
  {
    table: WAVE_CURATIONS_TABLE,
    rows: [curation('cur-dm', waveA1.id, groupA.id), ...(extra.curations ?? [])]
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
      { set_hash: 'h'.repeat(64), group_id: groupB.id },
      { set_hash: 'h'.repeat(64), group_id: groupC.id },
      { set_hash: 'h'.repeat(64), group_id: groupO.id },
      { set_hash: 'h'.repeat(64), group_id: groupP.id },
      // A group an interrupted run deleted (the journal names it).
      { set_hash: 'h'.repeat(64), group_id: 'gone-group' }
    ]
  },
  {
    table: DROP_MEDIA_UPLOADS_TABLE,
    rows: [
      upload('up-orphan', null),
      upload('up-linked', publicWave.id),
      upload('up-new', null, CUTOFF + 1),
      upload('up-dm-wave', waveB.id)
    ]
  }
];

const ids = async (sql: string) =>
  (await db.query<{ id: unknown }>(sql)).map((r) => String(r.id)).sort();
const count = async (table: string) =>
  Number(
    (await db.query<{ c: unknown }>(`select count(*) as c from ${table}`))[0].c
  );
/** An in-memory journal, as the CLI's file journal behaves. */
const journal = (
  pending: LegacyDmShellJournalEntry[] = [],
  endedGroupIds: string[] = []
) => {
  const events: string[] = [];
  const open = new Map(pending.map((entry) => [entry.id, entry]));
  const everyGroup = new Set([
    ...endedGroupIds,
    ...pending.flatMap((entry) => entry.groupIds)
  ]);
  const j: LegacyDmShellJournal = {
    pending: () => Array.from(open.values()),
    allGroupIds: () => Array.from(everyGroup),
    begin: (page, waveIds, groupIds) => {
      const id = `run:${page}`;
      open.set(id, { id, waveIds: [...waveIds], groupIds: [...groupIds] });
      for (const groupId of groupIds) everyGroup.add(groupId);
      events.push(`begin ${page} ${waveIds.length} ${groupIds.length}`);
      return id;
    },
    end: (id) => {
      open.delete(id);
      events.push(`end ${id}`);
    }
  };
  return { j, events };
};
/** Throws on the nth delete of a community group (a crash mid-page). */
const failingOnGroupDelete = (n: number): LegacyDmDb => {
  let seen = 0;
  const guard = (tx: LegacyDmSql): LegacyDmSql => ({
    query: (sql, params) => tx.query(sql, params),
    execute: (sql, params) => {
      if (sql.startsWith(`delete from ${USER_GROUPS_TABLE}`) && ++seen === n) {
        throw new Error('simulated crash');
      }
      return tx.execute(sql, params);
    }
  });
  return {
    query: db.query,
    execute: db.execute,
    inTransaction: (work) => db.inTransaction((tx) => work(guard(tx)))
  };
};

describeWithSeed('Legacy DM shell deletion', seed(), () => {
  it('plans with SELECTs only: waves, groups, member lists, uploads, kept rows', async () => {
    const plan = await planLegacyDmShells(readOnly, {
      orphanUploadIds: ['up-orphan', 'up-gone', 'up-new'],
      cutoffMillis: CUTOFF
    });
    expect(plan.dmWaves).toBe(4);
    expect(plan.dmGroups).toBe(4);
    expect(plan.strandedDmWaves).toBe(1);
    expect(plan.inconsistentWaves).toBe(1);
    expect(plan.unknownHeldWaves).toBe(0);
    expect(plan.orphanDmGroups).toBe(1);
    expect(plan.sharedDmGroups).toBe(1);
    expect(plan.memberRows).toBe(5);
    expect(Object.values(plan.blockers).every((n) => n === 0)).toBe(true);
    expect(plan.rows[PROFILES_ACTIVITY_LOGS_TABLE]).toBe(2);
    expect(plan.rows[WAVE_READER_METRICS_TABLE]).toBe(1);
    expect(plan.rows[LEGACY_DM_SHELL_SOCKETS_CLEARED]).toBe(1);
    expect(plan.rows[VIEWER_GROUP_SET_MEMBERS_TABLE]).toBe(4);
    expect(plan.kept[WAVE_RELAY_SUBSCRIPTIONS_TABLE]).toBe(1);
    expect(plan.orphanUploads).toEqual({
      listed: 3,
      deletable: 1,
      missing: 1,
      refused: 1
    });
  });

  it('deletes every DM shell and keeps public rows, relay cursors and sockets', async () => {
    const media: LegacyDmMediaEntry[] = [];
    // An earlier run: one page left begun (its cursor row stays), and one
    // page ended whose group's viewer-set row was never removed.
    const { j, events } = journal(
      [{ id: 'old', waveIds: ['gone-wave'], groupIds: [] }],
      ['gone-group']
    );
    const result = await executeLegacyDmShells(db, {
      ...run,
      orphanUploadIds: ['up-orphan'],
      journal: j,
      onMedia: (entries) => {
        media.push(...entries);
      }
    });
    expect(result.groups).toBe(4);
    expect(result.waves).toBe(4);
    expect(await ids(`select id from ${WAVES_TABLE}`)).toEqual(
      [publicWave.id, strandedWave.id].sort()
    );
    expect(await ids(`select id from ${USER_GROUPS_TABLE}`)).toEqual([
      groupP.id
    ]);
    // pg-a went only once both groups using it were gone.
    expect(
      await ids(`select profile_group_id as id from ${PROFILE_GROUPS_TABLE}`)
    ).toEqual(['pg-p', 'pg-p']);
    expect(await ids(`select id from ${DROPS_TABLE}`)).toEqual([
      'd-p',
      'public-drop'
    ]);
    expect(await ids(`select drop_id as id from ${DROPS_PARTS_TABLE}`)).toEqual(
      ['d-p', 'public-drop']
    );
    // The journal's pending page was swept too.
    expect(
      await ids(`select wave_id as id from ${WAVE_READER_METRICS_TABLE}`)
    ).toEqual([publicWave.id]);
    expect(events).toEqual(['end old', 'begin 1 4 4', 'end run:1']);
    expect(
      await ids(`select wave_id as id from ${PINNED_WAVES_TABLE}`)
    ).toEqual([publicWave.id]);
    expect(
      await ids(`select target_id as id from ${IDENTITY_SUBSCRIPTIONS_TABLE}`)
    ).toEqual([publicWave.id]);
    expect(await ids(`select id from ${PROFILES_ACTIVITY_LOGS_TABLE}`)).toEqual(
      ['log-public']
    );
    expect(await count(WAVE_CURATIONS_TABLE)).toBe(0);
    // Sockets stay; only their pointer at the DM goes.
    expect(
      await db.query(
        `select connection_id, wave_id, open_wave_id from ${WS_CONNECTIONS_TABLE} order by connection_id`
      )
    ).toEqual([
      { connection_id: 'c-dm', wave_id: null, open_wave_id: null },
      {
        connection_id: 'c-public',
        wave_id: publicWave.id,
        open_wave_id: publicWave.id
      }
    ]);
    expect(await count(WAVE_RELAY_SUBSCRIPTIONS_TABLE)).toBe(1);
    // The set keeps its header and its public member.
    expect(await count(VIEWER_GROUP_SETS_TABLE)).toBe(1);
    expect(
      await ids(`select group_id as id from ${VIEWER_GROUP_SET_MEMBERS_TABLE}`)
    ).toEqual([groupP.id]);
    expect(await ids(`select id from ${DROP_MEDIA_UPLOADS_TABLE}`)).toEqual([
      'up-linked',
      'up-new'
    ]);
    expect(
      media.map((m) => (m.kind === 'upload_object' ? m.key : '')).sort()
    ).toEqual([
      '',
      'drops/up-dm-wave/up-dm-wave.jpg',
      'drops/up-orphan/up-orphan.jpg',
      'prod/drop-media-ingest/drops/up-dm-wave.jpg',
      'prod/drop-media-ingest/drops/up-orphan.jpg'
    ]);
    // The description drop's media reached the manifest before its row went.
    expect(media).toContainEqual({
      kind: 'drop_media_url',
      url: 'https://cdn.example/drops/d-b/photo.jpg'
    });
    expect(await count(DROP_MEDIA_TABLE)).toBe(0);
    // A second run finds nothing more.
    const again = await executeLegacyDmShells(db, {
      ...run,
      orphanUploadIds: ['up-orphan']
    });
    expect(again.groups).toBe(0);
    expect(again.waves).toBe(0);
    expect(await ids(`select id from ${WAVES_TABLE}`)).toEqual(
      [publicWave.id, strandedWave.id].sort()
    );
  });

  it('bounds every phase by maxGroups and never splits a group from its waves', async () => {
    await executeLegacyDmShells(db, { ...run, maxGroups: 1 });
    expect(
      await ids(
        `select id from ${USER_GROUPS_TABLE} where is_direct_message = 1`
      )
    ).toHaveLength(3);
    const stranded = await db.query<{ c: unknown }>(
      `select count(*) as c from ${WAVES_TABLE} w
       where w.is_direct_message = 1 and not exists (
         select 1 from ${USER_GROUPS_TABLE} g where g.id = w.chat_group_id)`
    );
    // Only the wave that had no group before the run.
    expect(Number(stranded[0].c)).toBe(1);
    // A list two groups use stays while either exists.
    const aOrC = await ids(
      `select id from ${USER_GROUPS_TABLE} where id in ('${groupA.id}', '${groupC.id}')`
    );
    if (aOrC.length) {
      expect(
        await ids(
          `select profile_id as id from ${PROFILE_GROUPS_TABLE} where profile_group_id = 'pg-a'`
        )
      ).toEqual(['p1', 'p2']);
    }
    await executeLegacyDmShells(db, run);
    expect(
      await ids(
        `select id from ${USER_GROUPS_TABLE} where is_direct_message = 1`
      )
    ).toEqual([]);
  });

  it('leaves a held wave, its group and its member list untouched', async () => {
    const result = await executeLegacyDmShells(db, {
      ...run,
      heldWaveIds: [waveB.id]
    });
    expect(result.groups).toBe(3);
    expect(await ids(`select id from ${WAVES_TABLE}`)).toEqual(
      [publicWave.id, waveB.id, strandedWave.id].sort()
    );
    expect(
      await ids(
        `select profile_id as id from ${PROFILE_GROUPS_TABLE} where profile_group_id = 'pg-b'`
      )
    ).toEqual(['p1', 'p3']);
    expect(
      await ids(`select wave_id as id from ${PINNED_WAVES_TABLE}`)
    ).toEqual([publicWave.id, waveB.id].sort());
  });

  it('refuses listed uploads that are linked or newer than the cutoff', async () => {
    for (const id of ['up-linked', 'up-new']) {
      await expect(
        executeLegacyDmShells(db, {
          ...run,
          orphanUploadIds: ['up-orphan', id]
        })
      ).rejects.toThrow(/listed uploads/);
    }
    expect(await count(WAVES_TABLE)).toBe(6);
    expect(await count(DROP_MEDIA_UPLOADS_TABLE)).toBe(4);
  });

  it('refuses a held id that is not a DM wave', async () => {
    await expect(
      executeLegacyDmShells(db, { ...run, heldWaveIds: [waveB.id, 'typo'] })
    ).rejects.toThrow(/held wave ids are not DM waves \(typo\)/);
    expect(await count(WAVES_TABLE)).toBe(6);
  });

  it('survives a crash mid-page: the group in flight rolls back, the next run finishes and sweeps', async () => {
    const { j, events } = journal();
    await expect(
      executeLegacyDmShells(failingOnGroupDelete(2), { ...run, journal: j })
    ).rejects.toThrow(/simulated crash/);
    // Begun, not ended; one group gone, the failing one intact with its waves.
    expect(events).toEqual(['begin 1 4 4']);
    expect(
      await ids(
        `select id from ${USER_GROUPS_TABLE} where is_direct_message = 1`
      )
    ).toHaveLength(3);
    const stranded = await db.query<{ c: unknown }>(
      `select count(*) as c from ${WAVES_TABLE} w
       where w.is_direct_message = 1 and not exists (
         select 1 from ${USER_GROUPS_TABLE} g where g.id = w.chat_group_id)`
    );
    // Only the wave that had no group before the run.
    expect(Number(stranded[0].c)).toBe(1);
    const result = await executeLegacyDmShells(db, { ...run, journal: j });
    expect(events.slice(1)).toEqual([
      'end run:1',
      `begin 1 ${result.waves} ${result.groups}`,
      'end run:1'
    ]);
    expect(
      await ids(
        `select id from ${USER_GROUPS_TABLE} where is_direct_message = 1`
      )
    ).toEqual([]);
    // The group deleted before the crash left no row in the viewer set
    // (gone-group is not in this run's journal, so it stays).
    expect(
      await ids(`select group_id as id from ${VIEWER_GROUP_SET_MEMBERS_TABLE}`)
    ).toEqual(['gone-group', groupP.id].sort());
    expect(await ids(`select id from ${WAVES_TABLE}`)).toEqual(
      [publicWave.id, strandedWave.id].sort()
    );
  });

  it('refuses before the cutoff and a bad maxGroups, deleting nothing', async () => {
    await expect(
      executeLegacyDmShells(db, { ...run, nowMillis: CUTOFF - 1 })
    ).rejects.toThrow(/has not passed/);
    await expect(
      executeLegacyDmShells(db, { ...run, maxGroups: 0 })
    ).rejects.toThrow(/positive integer/);
    expect(await count(WAVES_TABLE)).toBe(6);
  });
});

// Public waves that use DM group A: by a column, by hub JSON, by a curation.
const byColumn = aWave({
  visibility_group_id: groupA.id,
  description_drop_id: 'd-col'
});
const byJson = aWave({
  description_drop_id: 'd-json',
  hub_voting_config: JSON.stringify({ group_id: groupA.id }) as any
});
const curated = aWave({ description_drop_id: 'd-cur' });

describeWithSeed(
  'Legacy DM shell deletion: blockers',
  seed({
    waves: [byColumn, byJson, curated],
    curations: [curation('cur-public', curated.id, groupA.id)]
  }),
  () => {
    it('counts each blocker and refuses to delete anything', async () => {
      const plan = await planLegacyDmShells(readOnly, { cutoffMillis: CUTOFF });
      expect(plan.blockers['non-DM waves using a DM group']).toBe(1);
      expect(
        plan.blockers[
          'waves.hub_voting_config group_id naming a DM group outside DM waves'
        ]
      ).toBe(1);
      expect(
        plan.blockers['wave curations of non-DM waves using a DM group']
      ).toBe(1);
      await expect(executeLegacyDmShells(db, run)).rejects.toThrow(/refused/);
      expect(await count(WAVES_TABLE)).toBe(9);
      expect(await count(PROFILE_GROUPS_TABLE)).toBe(7);
    });
  }
);

describeWithSeed(
  'Legacy DM shell deletion: a DM wave that still has content',
  seed({ drops: [drop('b-extra', waveB.id)] }),
  () => {
    it('refuses unless the wave is held, and then leaves it alone', async () => {
      await expect(executeLegacyDmShells(db, run)).rejects.toThrow(
        /drops in DM waves other than the description drop/
      );
      expect(await count(WAVES_TABLE)).toBe(6);
      await executeLegacyDmShells(db, { ...run, heldWaveIds: [waveB.id] });
      expect(await ids(`select id from ${WAVES_TABLE}`)).toEqual(
        [publicWave.id, waveB.id, strandedWave.id].sort()
      );
      expect(
        await ids(`select id from ${DROPS_TABLE} where wave_id = '${waveB.id}'`)
      ).toEqual(['b-extra', 'd-b']);
    });
  }
);
