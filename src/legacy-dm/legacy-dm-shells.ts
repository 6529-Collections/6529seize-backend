import {
  DROP_MEDIA_UPLOADS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  IDENTITY_NOTIFICATIONS_TABLE,
  PROFILE_GROUPS_TABLE,
  USER_GROUPS_TABLE,
  VIEWER_GROUP_SET_MEMBERS_TABLE,
  WAVE_RELAY_SUBSCRIPTIONS_TABLE,
  WAVES_TABLE
} from '@/constants';
import {
  cancelNotifications,
  deleteWhere,
  relayValues,
  type LegacyDmDb,
  type LegacyDmMediaEntry,
  type LegacyDmSql
} from './legacy-dm-purge';
import {
  DESCRIPTION_DROP_KEPT_TABLES,
  DM_WAVES_SQL,
  INCONSISTENT_DM_WAVES_SQL,
  LEGACY_DM_DROP_ID_TABLES,
  LEGACY_DM_DROP_STEPS,
  LEGACY_DM_RELAY_STEPS,
  LEGACY_DM_WAVE_STEPS,
  NOTIFICATIONS_FOR_DROPS
} from './legacy-dm-purge.inventory';
import {
  BLOCKING_GROUP_REFERENCES,
  DM_GROUPS_SQL,
  DM_MEMBER_ROWS_SQL,
  LEGACY_DM_SHELL_GROUP_STEPS,
  LEGACY_DM_SHELL_WAVE_STEPS,
  SHARED_MEMBER_LISTS_SQL,
  WAVE_GROUP_COLUMNS,
  dmWavesWithForeignGroupsSql,
  nonDmWavesUsingDmGroupsSql,
  type LegacyDmShellStep
} from './legacy-dm-shells.inventory';

/**
 * Deletes what the D146 content purge kept of each unencrypted DM: the wave,
 * its description drop, its DM group with the member list, and every row
 * keyed by them. Run after `executeLegacyDmPurge` has emptied the waves.
 *
 * - `planLegacyDmShells` issues only SELECTs and returns counts and blockers.
 * - `executeLegacyDmShells` refuses while any blocker exists, then deletes in
 *   phases. Satellite rows go by primary key in short transactions; each DM
 *   group goes in ONE transaction with all its waves, their description
 *   drops and its member list, so no wave is ever left without its group.
 *   Every phase selects what is left, so a rerun continues where it stopped.
 */

export interface LegacyDmShellPlan {
  readonly dmWaves: number;
  readonly dmGroups: number;
  /** DM groups no DM wave uses (left behind earlier); deleted too. */
  readonly orphanDmGroups: number;
  /** DM groups used by more than one DM wave. */
  readonly sharedDmGroups: number;
  /** Member rows (profile_groups) of DM groups' member lists. */
  readonly memberRows: number;
  /** DM-flagged waves whose group flag disagrees: reported, never touched. */
  readonly inconsistentWaves: number;
  readonly blockers: Record<string, number>;
  readonly rows: Record<string, number>;
  readonly orphanUploads: {
    readonly listed: number;
    readonly deletable: number;
    readonly missing: number;
    readonly linked: number;
  };
}

export interface LegacyDmShellOptions {
  readonly nowMillis: number;
  readonly cutoffMillis: number;
  /**
   * drop_media_uploads ids of DM uploads the purge missed (no drop, no
   * wave). Each must still have drop_id and wave_id NULL, or the run refuses.
   */
  readonly orphanUploadIds?: readonly string[];
  /** Media keys of those uploads, written before their rows go. */
  readonly onMedia?: (entries: LegacyDmMediaEntry[]) => void;
  /** Stop after this many groups (rehearsal). */
  readonly maxGroups?: number;
  readonly log?: (line: string) => void;
}

export interface LegacyDmShellResult {
  readonly groups: number;
  readonly waves: number;
  readonly rows: Record<string, number>;
}

/** Ids per `in (?)` list. */
export const LEGACY_DM_SHELL_ID_CHUNK = 500;
/** Keys per delete by key (index dives, as the purge). */
const KEY_BATCH = 200;
const GROUP_PAGE = 200;

function countOf(rows: { c?: unknown }[]): number {
  return Number(rows[0]?.c ?? 0);
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/** Replaces every occurrence (the backend targets ES5 typings). */
function replaceEvery(text: string, find: string, replacement: string): string {
  return text.split(find).join(replacement);
}

/** The `waves` group columns that exist in this schema. */
async function waveGroupColumns(sql: LegacyDmSql): Promise<string[]> {
  const rows = await sql.query<{ name: string }>(
    `select column_name as name from information_schema.columns
     where table_schema = database() and table_name = ? and column_name in (?)`,
    [WAVES_TABLE, [...WAVE_GROUP_COLUMNS]]
  );
  const present = new Set(rows.map((r) => String(r.name).toLowerCase()));
  if (!present.has('chat_group_id')) {
    throw new Error('waves.chat_group_id is missing; refusing');
  }
  return WAVE_GROUP_COLUMNS.filter((c) => present.has(c));
}

/** Counts that must be zero before anything is deleted. */
async function blockers(sql: LegacyDmSql): Promise<Record<string, number>> {
  const columns = await waveGroupColumns(sql);
  const count = async (query: string) =>
    countOf(await sql.query<{ c: unknown }>(query));
  const out: Record<string, number> = {
    'non-DM waves using a DM group': await count(
      nonDmWavesUsingDmGroupsSql(columns)
    ),
    'DM waves using a group other than their chat group': await count(
      dmWavesWithForeignGroupsSql(columns)
    ),
    'member lists shared with a non-DM group': await count(
      SHARED_MEMBER_LISTS_SQL
    ),
    'drops in DM waves other than the description drop': await count(
      `select count(*) as c from ${DROPS_TABLE} d
       join ${WAVES_TABLE} w on w.id = d.wave_id
       where d.wave_id in (${DM_WAVES_SQL}) and d.id <> w.description_drop_id`
    )
  };
  for (const ref of BLOCKING_GROUP_REFERENCES) {
    out[ref.name] = await count(
      `select count(*) as c from ${ref.table} where ${ref.column} in (${DM_GROUPS_SQL})`
    );
  }
  return out;
}

function assertNoBlockers(found: Record<string, number>): void {
  const blocking = Object.entries(found).filter(([, n]) => n > 0);
  if (blocking.length) {
    throw new Error(
      `Legacy DM shell deletion refused: ${blocking.map(([name, n]) => `${n} ${name}`).join(', ')}`
    );
  }
}

interface OrphanUploadCheck {
  readonly deletable: string[];
  readonly missing: string[];
  readonly linked: string[];
}

/** Each listed upload must exist with no drop and no wave to be deleted. */
async function checkOrphanUploads(
  sql: LegacyDmSql,
  ids: readonly string[]
): Promise<OrphanUploadCheck> {
  const found = new Map<string, boolean>();
  for (const chunk of chunks(ids, LEGACY_DM_SHELL_ID_CHUNK)) {
    const rows = await sql.query<{ id: unknown; linked: unknown }>(
      `select id, (drop_id is not null or wave_id is not null) as linked
       from ${DROP_MEDIA_UPLOADS_TABLE} where id in (?)`,
      [chunk]
    );
    for (const r of rows) found.set(String(r.id), Number(r.linked) === 1);
  }
  const deletable: string[] = [];
  const missing: string[] = [];
  const linked: string[] = [];
  for (const id of ids) {
    if (!found.has(id)) missing.push(id);
    else if (found.get(id)) linked.push(id);
    else deletable.push(id);
  }
  return { deletable, missing, linked };
}

async function allIds(sql: LegacyDmSql, query: string): Promise<string[]> {
  return (await sql.query<{ id: unknown }>(query)).map((r) => String(r.id));
}

/** Read-only dry run: counts of what the shell deletion would remove. */
export async function planLegacyDmShells(
  sql: LegacyDmSql,
  orphanUploadIds: readonly string[] = []
): Promise<LegacyDmShellPlan> {
  const count = async (query: string, params: unknown[] = []) =>
    countOf(await sql.query<{ c: unknown }>(query, params));
  const rows: Record<string, number> = {};
  const add = (name: string, n: number) => {
    rows[name] = (rows[name] ?? 0) + n;
  };
  const waveIds = await allIds(sql, DM_WAVES_SQL);
  const groupIds = await allIds(sql, DM_GROUPS_SQL);
  for (const chunk of chunks(waveIds, LEGACY_DM_SHELL_ID_CHUNK)) {
    for (const step of LEGACY_DM_SHELL_WAVE_STEPS) {
      add(
        step.table,
        await count(
          `select count(*) as c from ${step.table} where ${step.where}`,
          Array.from({ length: step.bindings }, () => chunk)
        )
      );
    }
    add(
      `${IDENTITY_NOTIFICATIONS_TABLE} (by wave)`,
      await count(
        `select count(*) as c from ${IDENTITY_NOTIFICATIONS_TABLE} where wave_id in (?)`,
        [chunk]
      )
    );
    for (const step of LEGACY_DM_WAVE_STEPS) {
      add(
        `${step.table} (purge wave step)`,
        await count(
          `select count(*) as c from ${step.table} where ${replaceEvery(step.where, '= ?', 'in (?)')}`,
          [chunk]
        )
      );
    }
    for (const step of [
      ...LEGACY_DM_RELAY_STEPS,
      {
        table: WAVE_RELAY_SUBSCRIPTIONS_TABLE,
        where: 'wave in (?)',
        binds: 'names' as const
      }
    ]) {
      const values = relayValues(step, chunk);
      if (!values.length) continue;
      add(
        `${step.table} (by relay name)`,
        await count(
          `select count(*) as c from ${step.table} where ${step.where}`,
          [values]
        )
      );
    }
  }
  for (const chunk of chunks(groupIds, LEGACY_DM_SHELL_ID_CHUNK)) {
    for (const step of LEGACY_DM_SHELL_GROUP_STEPS) {
      add(
        `${step.table} (by group)`,
        await count(
          `select count(*) as c from ${step.table} where ${step.where}`,
          [chunk]
        )
      );
    }
    add(
      `${IDENTITY_NOTIFICATIONS_TABLE} (by group)`,
      await count(
        `select count(*) as c from ${IDENTITY_NOTIFICATIONS_TABLE} where visibility_group_id in (?)`,
        [chunk]
      )
    );
    add(
      VIEWER_GROUP_SET_MEMBERS_TABLE,
      await count(
        `select count(*) as c from ${VIEWER_GROUP_SET_MEMBERS_TABLE} where group_id in (?)`,
        [chunk]
      )
    );
  }
  add(
    `${DROPS_TABLE} (description drops)`,
    await count(
      `select count(*) as c from ${DROPS_TABLE} d join ${WAVES_TABLE} w on w.description_drop_id = d.id
       where w.id in (${DM_WAVES_SQL})`
    )
  );
  add(
    `${DROPS_PARTS_TABLE} (description drops)`,
    await count(
      `select count(*) as c from ${DROPS_PARTS_TABLE} p join ${WAVES_TABLE} w on w.description_drop_id = p.drop_id
       where w.id in (${DM_WAVES_SQL})`
    )
  );
  add(WAVES_TABLE, waveIds.length);
  add(USER_GROUPS_TABLE, groupIds.length);
  const memberRows = await count(DM_MEMBER_ROWS_SQL);
  add(PROFILE_GROUPS_TABLE, memberRows);
  const uploads = await checkOrphanUploads(sql, orphanUploadIds);
  add(`${DROP_MEDIA_UPLOADS_TABLE} (listed orphans)`, uploads.deletable.length);
  return {
    dmWaves: waveIds.length,
    dmGroups: groupIds.length,
    orphanDmGroups: await count(
      `select count(*) as c from ${USER_GROUPS_TABLE} g where g.is_direct_message = 1
       and not exists (select 1 from ${WAVES_TABLE} w where w.chat_group_id = g.id and w.id in (${DM_WAVES_SQL}))`
    ),
    sharedDmGroups: await count(
      `select count(*) as c from (select w.chat_group_id from ${WAVES_TABLE} w
       where w.id in (${DM_WAVES_SQL}) group by w.chat_group_id having count(*) > 1) s`
    ),
    memberRows,
    inconsistentWaves: await count(INCONSISTENT_DM_WAVES_SQL),
    blockers: await blockers(sql),
    rows,
    orphanUploads: {
      listed: orphanUploadIds.length,
      deletable: uploads.deletable.length,
      missing: uploads.missing.length,
      linked: uploads.linked.length
    }
  };
}

/**
 * Deletes the rows a step selects for one id list, by primary key, each key
 * batch in its own short transaction (the read is a plain, lock-free one).
 */
async function deleteStepByKey(
  db: LegacyDmDb,
  step: LegacyDmShellStep,
  ids: readonly string[],
  add: (name: string, n: number) => void,
  name = step.table
): Promise<void> {
  const columns = step.key.join(', ');
  const keys = await db.query<Record<string, unknown>>(
    `select ${columns} from ${step.table} where ${step.where} order by ${columns}`,
    Array.from({ length: step.bindings }, () => [...ids])
  );
  for (const batch of chunks(keys, KEY_BATCH)) {
    const deleted = await db.inTransaction((tx) =>
      step.key.length === 1
        ? tx.execute(`delete from ${step.table} where ${step.key[0]} in (?)`, [
            batch.map((row) => row[step.key[0]])
          ])
        : tx.execute(`delete from ${step.table} where (${columns}) in (?)`, [
            batch.map((row) => step.key.map((column) => row[column]))
          ])
    );
    add(name, deleted);
  }
}

interface DmGroupRow {
  readonly id: string;
  readonly profile_group_id: string | null;
  readonly excluded_profile_group_id: string | null;
}

/** Deletes the shells of unencrypted DMs. Never call before the cutoff. */
export async function executeLegacyDmShells(
  db: LegacyDmDb,
  options: LegacyDmShellOptions
): Promise<LegacyDmShellResult> {
  if (options.nowMillis < options.cutoffMillis) {
    throw new Error(
      `Legacy DM shell deletion refused: the cutoff ${new Date(options.cutoffMillis).toISOString()} has not passed`
    );
  }
  const log = options.log ?? (() => undefined);
  assertNoBlockers(await blockers(db));
  const orphanIds = options.orphanUploadIds ?? [];
  const uploads = await checkOrphanUploads(db, orphanIds);
  if (uploads.linked.length) {
    throw new Error(
      `Legacy DM shell deletion refused: ${uploads.linked.length} listed uploads now have a drop or a wave`
    );
  }
  const columns = await waveGroupColumns(db);
  const rows: Record<string, number> = {};
  const add = (name: string, n: number) => {
    if (n) rows[name] = (rows[name] ?? 0) + n;
  };

  // 1. Orphan uploads (explicit, pre-checked list): media keys first.
  for (const chunk of chunks(uploads.deletable, LEGACY_DM_SHELL_ID_CHUNK)) {
    await db.inTransaction(async (tx) => {
      const found = await tx.query<{
        public_key: string | null;
        ingest_bucket: string | null;
        ingest_key: string | null;
      }>(
        `select public_key, ingest_bucket, ingest_key from ${DROP_MEDIA_UPLOADS_TABLE}
         where id in (?) and drop_id is null and wave_id is null for update`,
        [chunk]
      );
      if (options.onMedia) {
        const entries: LegacyDmMediaEntry[] = [];
        for (const u of found) {
          if (u.public_key)
            entries.push({
              kind: 'upload_object',
              bucket: null,
              key: u.public_key,
              role: 'public'
            });
          if (u.ingest_key)
            entries.push({
              kind: 'upload_object',
              bucket: u.ingest_bucket,
              key: u.ingest_key,
              role: 'ingest'
            });
        }
        if (entries.length) options.onMedia(entries);
      }
      add(
        `${DROP_MEDIA_UPLOADS_TABLE} (listed orphans)`,
        await tx.execute(
          `delete from ${DROP_MEDIA_UPLOADS_TABLE} where id in (?) and drop_id is null and wave_id is null`,
          [chunk]
        )
      );
    });
  }
  log(
    `orphan uploads: ${rows[`${DROP_MEDIA_UPLOADS_TABLE} (listed orphans)`] ?? 0} deleted, ${uploads.missing.length} already gone`
  );

  // 2. Rows keyed by DM wave ids.
  const waveIds = await allIds(db, DM_WAVES_SQL);
  for (const chunk of chunks(waveIds, LEGACY_DM_SHELL_ID_CHUNK)) {
    for (const step of LEGACY_DM_SHELL_WAVE_STEPS) {
      await deleteStepByKey(db, step, chunk, add);
    }
    await db.inTransaction((tx) =>
      cancelNotifications(tx, 'wave_id in (?)', [chunk], add)
    );
    for (const step of LEGACY_DM_WAVE_STEPS) {
      await db.inTransaction(async (tx) =>
        add(
          `${step.table} (purge wave step)`,
          await deleteWhere(
            tx,
            step.table,
            replaceEvery(step.where, '= ?', 'in (?)'),
            [chunk]
          )
        )
      );
    }
    for (const step of [
      ...LEGACY_DM_RELAY_STEPS,
      {
        table: WAVE_RELAY_SUBSCRIPTIONS_TABLE,
        where: 'wave in (?)',
        binds: 'names' as const
      }
    ]) {
      const values = relayValues(step, chunk);
      if (!values.length) continue;
      await db.inTransaction(async (tx) =>
        add(
          `${step.table} (by relay name)`,
          await deleteWhere(tx, step.table, step.where, [values])
        )
      );
    }
  }
  log(`wave-keyed rows done for ${waveIds.length} DM waves`);

  // 3. Rows keyed by DM group ids (the member side of the viewer sets too).
  const groupIds = await allIds(db, DM_GROUPS_SQL);
  for (const chunk of chunks(groupIds, LEGACY_DM_SHELL_ID_CHUNK)) {
    for (const step of LEGACY_DM_SHELL_GROUP_STEPS) {
      await deleteStepByKey(db, step, chunk, add, `${step.table} (by group)`);
    }
    await db.inTransaction((tx) =>
      cancelNotifications(tx, 'visibility_group_id in (?)', [chunk], add)
    );
    // Only the DM group's own member row of each set: the set stays valid
    // for its other groups (a reader of the set just no longer gets the DM
    // group, whose waves are going).
    await deleteStepByKey(
      db,
      {
        table: VIEWER_GROUP_SET_MEMBERS_TABLE,
        where: 'group_id in (?)',
        bindings: 1,
        key: ['set_hash', 'group_id']
      },
      chunk,
      add
    );
  }
  log(`group-keyed rows done for ${groupIds.length} DM groups`);

  // 4. Everything still keyed by a description drop, except its row and
  //    parts (they go with their wave in step 5).
  const descriptionIds = (
    await db.query<{ id: unknown }>(
      `select w.description_drop_id as id from ${WAVES_TABLE} w where w.id in (${DM_WAVES_SQL})`
    )
  ).map((r) => String(r.id));
  for (const chunk of chunks(descriptionIds, LEGACY_DM_SHELL_ID_CHUNK)) {
    await db.inTransaction(async (tx) => {
      await cancelNotifications(
        tx,
        NOTIFICATIONS_FOR_DROPS,
        [chunk, chunk],
        add
      );
      for (const step of LEGACY_DM_DROP_STEPS) {
        add(
          `${step.table} (description)`,
          await deleteWhere(
            tx,
            step.table,
            step.where,
            Array.from({ length: step.bindings }, () => chunk)
          )
        );
      }
      for (const table of LEGACY_DM_DROP_ID_TABLES) {
        if (DESCRIPTION_DROP_KEPT_TABLES.includes(table)) continue;
        add(
          `${table} (description)`,
          await deleteWhere(tx, table, 'drop_id in (?)', [chunk])
        );
      }
    });
  }
  log(`description-drop rows done for ${descriptionIds.length} drops`);

  // 5. Each DM group with all its DM waves, in one transaction.
  let groups = 0;
  let waves = 0;
  let after = '';
  const limitReached = () =>
    options.maxGroups !== undefined && groups >= options.maxGroups;
  while (!limitReached()) {
    const page = await db.query<{ id: unknown }>(
      `select g.id from ${USER_GROUPS_TABLE} g where g.is_direct_message = 1 and g.id > ?
       order by g.id limit ${GROUP_PAGE}`,
      [after]
    );
    for (const row of page) {
      if (limitReached()) break;
      after = String(row.id);
      waves += await db.inTransaction((tx) =>
        deleteGroupWithWaves(tx, after, columns, add)
      );
      groups += 1;
      if (groups % 500 === 0)
        log(`${groups} DM groups, ${waves} waves deleted`);
    }
    if (page.length < GROUP_PAGE) break;
  }
  log(`done: ${groups} DM groups, ${waves} DM waves`);
  return { groups, waves, rows };
}

/**
 * One DM group: locks it and its DM waves, re-checks that nothing outside
 * them uses the group, then deletes the waves' description drops, the waves,
 * the group's member lists and the group. Returns the waves deleted.
 */
async function deleteGroupWithWaves(
  tx: LegacyDmSql,
  groupId: string,
  columns: readonly string[],
  add: (name: string, n: number) => void
): Promise<number> {
  const [group] = await tx.query<DmGroupRow>(
    `select id, profile_group_id, excluded_profile_group_id from ${USER_GROUPS_TABLE}
     where id = ? and is_direct_message = 1 for update`,
    [groupId]
  );
  if (!group) return 0;
  const waves = await tx.query<{ id: string; description_drop_id: string }>(
    `select w.id, w.description_drop_id from ${WAVES_TABLE} w
     where w.chat_group_id = ? and w.id in (${DM_WAVES_SQL}) for update`,
    [groupId]
  );
  const waveIds = waves.map((w) => w.id);
  const others = countOf(
    await tx.query<{ c: unknown }>(
      `select count(*) as c from ${WAVES_TABLE} w
       where (${columns.map((c) => `w.${c} = ?`).join(' or ')})
       ${waveIds.length ? 'and w.id not in (?)' : ''}`,
      [...columns.map(() => groupId), ...(waveIds.length ? [waveIds] : [])]
    )
  );
  if (others) {
    throw new Error(
      `DM group ${groupId} is used by ${others} other waves; stopping`
    );
  }
  for (const ref of BLOCKING_GROUP_REFERENCES) {
    const n = countOf(
      await tx.query<{ c: unknown }>(
        `select count(*) as c from ${ref.table} where ${ref.column} = ?`,
        [groupId]
      )
    );
    if (n) throw new Error(`DM group ${groupId}: ${n} ${ref.name}; stopping`);
  }
  if (waveIds.length) {
    const descriptions = waves.map((w) => w.description_drop_id);
    const extra = countOf(
      await tx.query<{ c: unknown }>(
        `select count(*) as c from ${DROPS_TABLE} where wave_id in (?) and id not in (?)`,
        [waveIds, descriptions]
      )
    );
    if (extra) {
      throw new Error(
        `DM group ${groupId}: ${extra} drops besides the description drops; run the content purge first`
      );
    }
    add(
      `${DROPS_PARTS_TABLE} (description drops)`,
      await tx.execute(
        `delete from ${DROPS_PARTS_TABLE} where drop_id in (?)`,
        [descriptions]
      )
    );
    add(
      `${DROPS_TABLE} (description drops)`,
      await tx.execute(
        `delete from ${DROPS_TABLE} where id in (?) and wave_id in (?)`,
        [descriptions, waveIds]
      )
    );
    add(
      WAVES_TABLE,
      await tx.execute(`delete from ${WAVES_TABLE} where id in (?)`, [waveIds])
    );
  }
  for (const listId of [
    group.profile_group_id,
    group.excluded_profile_group_id
  ]) {
    if (!listId) continue;
    const sharers = countOf(
      await tx.query<{ c: unknown }>(
        `select count(*) as c from ${USER_GROUPS_TABLE}
         where id <> ? and (profile_group_id = ? or excluded_profile_group_id = ?)`,
        [groupId, listId, listId]
      )
    );
    if (sharers) continue;
    add(
      PROFILE_GROUPS_TABLE,
      await tx.execute(
        `delete from ${PROFILE_GROUPS_TABLE} where profile_group_id = ?`,
        [listId]
      )
    );
  }
  add(
    USER_GROUPS_TABLE,
    await tx.execute(
      `delete from ${USER_GROUPS_TABLE} where id = ? and is_direct_message = 1`,
      [groupId]
    )
  );
  return waveIds.length;
}
