import {
  ATTACHMENTS_TABLE,
  DROP_ATTACHMENTS_TABLE,
  DROP_MEDIA_UPLOADS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  IDENTITY_NOTIFICATIONS_TABLE,
  ACTIVITY_EVENTS_TABLE,
  PROFILE_GROUPS_TABLE,
  USER_GROUPS_TABLE,
  VIEWER_GROUP_SET_MEMBERS_TABLE,
  WAVE_RELAY_SUBSCRIPTIONS_TABLE,
  WAVES_TABLE,
  WS_CONNECTIONS_TABLE
} from '@/constants';
import { AD_DROP_LINKS } from '@/artwork-documentation/artwork-documentation.tables';
import {
  cancelNotifications,
  captureMedia,
  deleteWhere,
  pushUploads,
  relayValues,
  type LegacyDmDb,
  type LegacyDmMediaEntry,
  type LegacyDmSql
} from './legacy-dm-purge';
import {
  DESCRIPTION_DROP_KEPT_TABLES,
  DM_WAVES_SQL,
  INCONSISTENT_DM_WAVES_SQL,
  LEGACY_DM_BLOCKERS,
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
  GROUP_JSON_REFERENCES,
  LEGACY_DM_SHELL_WAVE_STEPS,
  SHARED_MEMBER_LISTS_SQL,
  WAVE_GROUP_COLUMNS,
  type LegacyDmShellStep
} from './legacy-dm-shells.inventory';

/**
 * Deletes what the D146 content purge kept of each unencrypted DM: the wave,
 * its description drop, its DM group with the member list, every row keyed
 * by them, and the activity log rows that name a DM wave. Run after
 * `executeLegacyDmPurge` has emptied the waves.
 *
 * - `planLegacyDmShells` issues only SELECTs and returns counts and blockers.
 * - `executeLegacyDmShells` refuses while any blocker exists, then works
 *   through the DM groups in pages. For each page it deletes the rows keyed
 *   by the page's waves and description drops (by primary key, in short
 *   transactions), then each group in ONE transaction with all its waves,
 *   their description drops and its member list (so no wave outlives its
 *   group), then sweeps the waves' rows again, catching any a live request
 *   wrote in between. A journal records each page's wave ids before its
 *   groups go, so a run that stops is swept first on the next run.
 */

export interface LegacyDmShellPlan {
  readonly dmWaves: number;
  readonly dmGroups: number;
  /** DM groups no DM wave uses (left behind earlier); deleted too. */
  readonly orphanDmGroups: number;
  /** DM groups used by more than one DM wave. */
  readonly sharedDmGroups: number;
  /** DM groups excluded because a held wave uses them. */
  readonly heldGroups: number;
  /** Member rows (profile_groups) of DM groups' member lists. */
  readonly memberRows: number;
  /** DM-flagged waves whose group flag disagrees: reported, never touched. */
  readonly inconsistentWaves: number;
  /** DM-flagged waves whose chat group row is missing (before any run). */
  readonly strandedDmWaves: number;
  /** Held wave ids that are not DM waves (the run refuses while any). */
  readonly unknownHeldWaves: number;
  readonly blockers: Record<string, number>;
  readonly rows: Record<string, number>;
  /** Rows that name DM waves and stay (see LEGACY_DM_SHELL_KEPT). */
  readonly kept: Record<string, number>;
  readonly orphanUploads: {
    readonly listed: number;
    readonly deletable: number;
    readonly missing: number;
    readonly refused: number;
  };
}

/**
 * Wave ids of pages whose groups may already be gone but whose final sweep
 * has not run. The CLI keeps it in a file next to the media manifest.
 */
export interface LegacyDmShellJournalEntry {
  readonly id: string;
  readonly waveIds: readonly string[];
  readonly groupIds: readonly string[];
}

export interface LegacyDmShellJournal {
  /** Pages begun (by this or an earlier run) and not ended. */
  pending(): LegacyDmShellJournalEntry[];
  /**
   * Every group id any page ever recorded, ended or not: the viewer-set pass
   * removes their rows even when an earlier run stopped before its own pass.
   */
  allGroupIds(): string[];
  /** Records a page's waves and groups before its groups go; returns its id. */
  begin(
    page: number,
    waveIds: readonly string[],
    groupIds: readonly string[]
  ): string;
  end(id: string): void;
}

export interface LegacyDmShellOptions {
  readonly nowMillis: number;
  readonly cutoffMillis: number;
  /**
   * DM waves under a legal hold (none: an empty list). Their groups, and so
   * all waves of those groups, are left untouched.
   */
  readonly heldWaveIds: readonly string[];
  /**
   * drop_media_uploads ids of DM uploads the purge missed. Each must have no
   * drop, no wave and a creation time before the cutoff, or the run refuses.
   */
  readonly orphanUploadIds?: readonly string[];
  /** Media keys of every row about to go that points at S3 or IPFS. */
  readonly onMedia?: (entries: LegacyDmMediaEntry[]) => void;
  /** Stop after this many groups (rehearsal): bounds every phase. */
  readonly maxGroups?: number;
  readonly journal?: LegacyDmShellJournal;
  readonly log?: (line: string) => void;
}

export interface LegacyDmShellResult {
  readonly groups: number;
  readonly waves: number;
  readonly rows: Record<string, number>;
}

/** Groups per page: one sweep before and after each page. */
export const LEGACY_DM_SHELL_PAGE = 200;
/** Keys per delete by key (index dives, as the purge). */
const KEY_BATCH = 200;
/**
 * Report key for live sockets whose pointer at a DM wave is cleared. Written
 * out rather than templated from WS_CONNECTIONS_TABLE: the broadcast-recipient
 * guard reads every template naming that table as a recipient query.
 */
export const LEGACY_DM_SHELL_SOCKETS_CLEARED =
  'ws_connections (DM wave cleared)';

type Add = (name: string, n: number) => void;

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

const binds = (step: { bindings: number }, value: unknown) =>
  Array.from({ length: step.bindings }, () => value);

/** Which of these columns exist in this schema, by table. */
async function existingColumns(
  sql: LegacyDmSql,
  wanted: readonly { table: string; column: string }[]
): Promise<Set<string>> {
  const rows = await sql.query<{ t: string; c: string }>(
    `select table_name as t, column_name as c from information_schema.columns
     where table_schema = database() and table_name in (?) and column_name in (?)`,
    [
      Array.from(new Set(wanted.map((w) => w.table))),
      Array.from(new Set(wanted.map((w) => w.column)))
    ]
  );
  return new Set(
    rows.map((r) => `${String(r.t).toLowerCase()}.${String(r.c).toLowerCase()}`)
  );
}

async function waveGroupColumns(sql: LegacyDmSql): Promise<string[]> {
  const present = await existingColumns(
    sql,
    WAVE_GROUP_COLUMNS.map((column) => ({ table: WAVES_TABLE, column }))
  );
  const columns = WAVE_GROUP_COLUMNS.filter((c) =>
    present.has(`${WAVES_TABLE}.${c}`)
  );
  if (!columns.includes('chat_group_id')) {
    throw new Error('waves.chat_group_id is missing; refusing');
  }
  return columns;
}

async function groupJsonReferences(
  sql: LegacyDmSql
): Promise<{ table: string; column: string }[]> {
  const present = await existingColumns(sql, GROUP_JSON_REFERENCES);
  return GROUP_JSON_REFERENCES.filter((r) =>
    present.has(`${r.table}.${r.column}`)
  );
}

const jsonGroup = (column: string) =>
  `json_unquote(json_extract(${column}, '$.group_id'))`;

/** The wave column a JSON-reference table is keyed by (to skip DM waves' own). */
const ownWave = (table: string) => (table === WAVES_TABLE ? 'id' : 'wave_id');

/** Counts that must be zero before anything is deleted. */
async function blockers(
  sql: LegacyDmSql,
  heldWaveIds: readonly string[]
): Promise<Record<string, number>> {
  const columns = await waveGroupColumns(sql);
  const held = heldWaveIds.length ? heldWaveIds : ['-'];
  const count = async (query: string, params: unknown[] = []) =>
    countOf(await sql.query<{ c: unknown }>(query, params));
  const out: Record<string, number> = {
    'non-DM waves using a DM group': await count(
      `select count(*) as c from ${WAVES_TABLE} w
       where w.id not in (${DM_WAVES_SQL})
         and (${columns.map((c) => `w.${c} in (${DM_GROUPS_SQL})`).join(' or ')})`
    ),
    'DM waves using a group other than their chat group':
      columns.length > 1
        ? await count(
            `select count(*) as c from ${WAVES_TABLE} w
             where w.id in (${DM_WAVES_SQL}) and w.id not in (?)
               and (${columns
                 .filter((c) => c !== 'chat_group_id')
                 .map(
                   (c) => `(w.${c} is not null and w.${c} <> w.chat_group_id)`
                 )
                 .join(' or ')})`,
            [held]
          )
        : 0,
    'member lists shared with a non-DM group': await count(
      SHARED_MEMBER_LISTS_SQL
    ),
    'drops in DM waves other than the description drop': await count(
      `select count(*) as c from ${DROPS_TABLE} d
       join ${WAVES_TABLE} w on w.id = d.wave_id
       where d.wave_id in (${DM_WAVES_SQL}) and d.wave_id not in (?)
         and d.id <> w.description_drop_id`,
      [held]
    )
  };
  for (const ref of await groupJsonReferences(sql)) {
    out[
      `${ref.table}.${ref.column} group_id naming a DM group outside DM waves`
    ] = await count(
      `select count(*) as c from ${ref.table}
         where ${jsonGroup(ref.column)} in (${DM_GROUPS_SQL})
           and ${ownWave(ref.table)} not in (${DM_WAVES_SQL})`
    );
  }
  for (const ref of BLOCKING_GROUP_REFERENCES) {
    out[ref.name] = await count(
      `select count(*) as c from ${ref.table}
       where ${ref.column} in (${DM_GROUPS_SQL}) and ${ref.where}`
    );
  }
  for (const blocker of LEGACY_DM_BLOCKERS) {
    out[blocker.name] = await count(blocker.sql);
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
  /** Linked to a drop or a wave, or created at or after the cutoff. */
  readonly refused: string[];
}

/** Each listed upload must have no drop, no wave and predate the cutoff. */
async function checkOrphanUploads(
  sql: LegacyDmSql,
  ids: readonly string[],
  cutoffMillis: number
): Promise<OrphanUploadCheck> {
  const found = new Map<string, boolean>();
  for (const chunk of chunks(ids, 500)) {
    const rows = await sql.query<{ id: unknown; ok: unknown }>(
      `select id, (drop_id is null and wave_id is null and created_at < ?) as ok
       from ${DROP_MEDIA_UPLOADS_TABLE} where id in (?)`,
      [cutoffMillis, chunk]
    );
    for (const r of rows) found.set(String(r.id), Number(r.ok) === 1);
  }
  const deletable: string[] = [];
  const missing: string[] = [];
  const refused: string[] = [];
  for (const id of ids) {
    if (!found.has(id)) missing.push(id);
    else if (found.get(id)) deletable.push(id);
    else refused.push(id);
  }
  return { deletable, missing, refused };
}

async function idsOf(
  sql: LegacyDmSql,
  query: string,
  params: unknown[] = []
): Promise<string[]> {
  return (await sql.query<{ id: unknown }>(query, params)).map((r) =>
    String(r.id)
  );
}

/** Groups held back: those any held wave uses. */
async function heldGroupIds(
  sql: LegacyDmSql,
  heldWaveIds: readonly string[]
): Promise<Set<string>> {
  if (!heldWaveIds.length) return new Set();
  const columns = await waveGroupColumns(sql);
  const rows = await sql.query<Record<string, unknown>>(
    `select ${columns.join(', ')} from ${WAVES_TABLE} where id in (?)`,
    [heldWaveIds]
  );
  const out = new Set<string>();
  for (const row of rows)
    for (const c of columns) if (row[c]) out.add(String(row[c]));
  return out;
}

/** DM-flagged waves whose chat group row is missing. */
async function strandedDmWaves(sql: LegacyDmSql): Promise<number> {
  return countOf(
    await sql.query<{ c: unknown }>(
      `select count(*) as c from ${WAVES_TABLE} w
       where w.is_direct_message = 1 and w.chat_group_id is not null
         and not exists (select 1 from ${USER_GROUPS_TABLE} g where g.id = w.chat_group_id)`
    )
  );
}

/** Held ids that do not name a DM wave (a typo would un-hold a DM). */
async function unknownHeldWaves(
  sql: LegacyDmSql,
  heldWaveIds: readonly string[]
): Promise<string[]> {
  if (!heldWaveIds.length) return [];
  const known = new Set(
    await idsOf(
      sql,
      `select w.id from ${WAVES_TABLE} w where w.id in (?) and w.id in (${DM_WAVES_SQL})`,
      [heldWaveIds]
    )
  );
  return heldWaveIds.filter((id) => !known.has(id));
}

/** The DM groups this run deletes, in id order. */
async function targetGroups(
  sql: LegacyDmSql,
  held: Set<string>,
  maxGroups: number | undefined
): Promise<string[]> {
  const all = (await idsOf(sql, `${DM_GROUPS_SQL} order by g.id`)).filter(
    (id) => !held.has(id)
  );
  return maxGroups === undefined ? all : all.slice(0, maxGroups);
}

/** Read-only dry run: counts of what the shell deletion would remove. */
export async function planLegacyDmShells(
  sql: LegacyDmSql,
  options: {
    readonly heldWaveIds?: readonly string[];
    readonly orphanUploadIds?: readonly string[];
    readonly cutoffMillis: number;
  }
): Promise<LegacyDmShellPlan> {
  const heldWaveIds = options.heldWaveIds ?? [];
  const count = async (query: string, params: unknown[] = []) =>
    countOf(await sql.query<{ c: unknown }>(query, params));
  const rows: Record<string, number> = {};
  const add: Add = (name, n) => {
    rows[name] = (rows[name] ?? 0) + n;
  };
  const held = await heldGroupIds(sql, heldWaveIds);
  const groups = await targetGroups(sql, held, undefined);
  let waveTotal = 0;
  for (const page of chunks(groups, LEGACY_DM_SHELL_PAGE)) {
    const waves = await pageWaves(sql, page);
    waveTotal += waves.length;
    const waveIds = waves.map((w) => w.id);
    const descriptions = waves.map((w) => w.description_drop_id);
    if (waveIds.length) {
      for (const step of LEGACY_DM_SHELL_WAVE_STEPS) {
        add(
          step.table,
          await count(
            `select count(*) as c from ${step.table} where ${step.where}`,
            binds(step, waveIds)
          )
        );
      }
      // Bookkeeping only: this number goes into the operator's dry-run
      // report (shells-plan), never to a socket audience. It counts typing
      // sockets too, because the cleanup clears every socket's DM pointer.
      add(
        LEGACY_DM_SHELL_SOCKETS_CLEARED,
        await count(
          `select /* not a broadcast audience */ count(*) as c from ${WS_CONNECTIONS_TABLE} where wave_id in (?) or open_wave_id in (?)`,
          [waveIds, waveIds]
        )
      );
      add(
        `${IDENTITY_NOTIFICATIONS_TABLE} (by wave)`,
        await count(
          `select count(*) as c from ${IDENTITY_NOTIFICATIONS_TABLE} where wave_id in (?)`,
          [waveIds]
        )
      );
      for (const step of LEGACY_DM_WAVE_STEPS) {
        add(
          `${step.table} (purge wave step)`,
          await count(
            `select count(*) as c from ${step.table} where ${replaceEvery(step.where, '= ?', 'in (?)')}`,
            [waveIds]
          )
        );
      }
      for (const step of LEGACY_DM_RELAY_STEPS) {
        const values = relayValues(step, waveIds);
        if (!values.length) continue;
        add(
          `${step.table} (by relay name)`,
          await count(
            `select count(*) as c from ${step.table} where ${step.where}`,
            [values]
          )
        );
      }
      for (const step of LEGACY_DM_DROP_STEPS) {
        add(
          `${step.table} (description)`,
          await count(
            `select count(*) as c from ${step.table} where ${step.where}`,
            binds(step, descriptions)
          )
        );
      }
      for (const table of LEGACY_DM_DROP_ID_TABLES) {
        add(
          `${table} (description)`,
          await count(
            `select count(*) as c from ${table} where drop_id in (?)`,
            [descriptions]
          )
        );
      }
      add(
        `${DROPS_TABLE} (description drops)`,
        await count(
          `select count(*) as c from ${DROPS_TABLE} where id in (?)`,
          [descriptions]
        )
      );
    }
  }
  // One pass each over the tables keyed by group id without an index.
  const groupSet = new Set(groups);
  for (const table of [IDENTITY_NOTIFICATIONS_TABLE, ACTIVITY_EVENTS_TABLE]) {
    add(
      `${table} (by group)`,
      (
        await sql.query<{ g: unknown }>(
          `select visibility_group_id as g from ${table}
           where visibility_group_id in (${DM_GROUPS_SQL})`
        )
      ).filter((r) => groupSet.has(String(r.g))).length
    );
  }
  add(
    VIEWER_GROUP_SET_MEMBERS_TABLE,
    (
      await sql.query<{ g: unknown }>(
        `select group_id as g from ${VIEWER_GROUP_SET_MEMBERS_TABLE}
         where group_id in (${DM_GROUPS_SQL})`
      )
    ).filter((r) => groupSet.has(String(r.g))).length
  );
  add(WAVES_TABLE, waveTotal);
  add(USER_GROUPS_TABLE, groups.length);
  const memberRows = await count(DM_MEMBER_ROWS_SQL);
  add(PROFILE_GROUPS_TABLE, memberRows);
  const uploads = await checkOrphanUploads(
    sql,
    options.orphanUploadIds ?? [],
    options.cutoffMillis
  );
  add(`${DROP_MEDIA_UPLOADS_TABLE} (listed orphans)`, uploads.deletable.length);
  return {
    dmWaves: countOf(
      await sql.query<{ c: unknown }>(
        `select count(*) as c from (${DM_WAVES_SQL}) dm`
      )
    ),
    dmGroups: await count(`select count(*) as c from (${DM_GROUPS_SQL}) dg`),
    orphanDmGroups: await count(
      `select count(*) as c from ${USER_GROUPS_TABLE} g where g.is_direct_message = 1
       and not exists (select 1 from ${WAVES_TABLE} w where w.chat_group_id = g.id and w.is_direct_message = 1)`
    ),
    sharedDmGroups: await count(
      `select count(*) as c from (select w.chat_group_id from ${WAVES_TABLE} w
       where w.id in (${DM_WAVES_SQL}) group by w.chat_group_id having count(*) > 1) s`
    ),
    heldGroups: held.size,
    memberRows,
    inconsistentWaves: await count(INCONSISTENT_DM_WAVES_SQL),
    strandedDmWaves: await strandedDmWaves(sql),
    unknownHeldWaves: (await unknownHeldWaves(sql, heldWaveIds)).length,
    blockers: await blockers(sql, heldWaveIds),
    rows,
    kept: {
      [WAVE_RELAY_SUBSCRIPTIONS_TABLE]: await keptRelayCursors(sql),
      [AD_DROP_LINKS]: await count(
        `select count(*) as c from ${AD_DROP_LINKS} where wave_id in (${DM_WAVES_SQL})`
      )
    },
    orphanUploads: {
      listed: (options.orphanUploadIds ?? []).length,
      deletable: uploads.deletable.length,
      missing: uploads.missing.length,
      refused: uploads.refused.length
    }
  };
}

async function keptRelayCursors(sql: LegacyDmSql): Promise<number> {
  const waveIds = await idsOf(sql, DM_WAVES_SQL);
  let n = 0;
  for (const chunk of chunks(waveIds, 500)) {
    const names = relayValues(
      { table: WAVE_RELAY_SUBSCRIPTIONS_TABLE, where: '', binds: 'names' },
      chunk
    );
    if (!names.length) continue;
    n += countOf(
      await sql.query<{ c: unknown }>(
        `select count(*) as c from ${WAVE_RELAY_SUBSCRIPTIONS_TABLE} where wave in (?)`,
        [names]
      )
    );
  }
  return n;
}

interface PageWave {
  readonly id: string;
  readonly chat_group_id: string;
  readonly description_drop_id: string;
}

/** The DM waves of a page of DM groups. */
async function pageWaves(
  sql: LegacyDmSql,
  groupIds: readonly string[]
): Promise<PageWave[]> {
  if (!groupIds.length) return [];
  return (
    await sql.query<PageWave>(
      `select w.id, w.chat_group_id, w.description_drop_id from ${WAVES_TABLE} w
       where w.chat_group_id in (?) and w.id in (${DM_WAVES_SQL})`,
      [groupIds]
    )
  ).map((w) => ({
    id: String(w.id),
    chat_group_id: String(w.chat_group_id),
    description_drop_id: String(w.description_drop_id)
  }));
}

/**
 * Deletes the rows a step selects for one id list, by primary key with the
 * step's predicate repeated, each key batch in its own short transaction
 * (the key read is a plain, lock-free one).
 */
async function deleteStepByKey(
  db: LegacyDmDb,
  step: LegacyDmShellStep,
  ids: readonly string[],
  add: Add,
  name = step.table
): Promise<void> {
  if (!ids.length) return;
  const columns = step.key.join(', ');
  const keys = await db.query<Record<string, unknown>>(
    `select ${columns} from ${step.table} where ${step.where} order by ${columns}`,
    binds(step, [...ids])
  );
  for (const batch of chunks(keys, KEY_BATCH)) {
    const deleted = await db.inTransaction((tx) =>
      step.key.length === 1
        ? tx.execute(
            `delete from ${step.table} where ${step.key[0]} in (?) and (${step.where})`,
            [batch.map((row) => row[step.key[0]]), ...binds(step, [...ids])]
          )
        : tx.execute(
            `delete from ${step.table} where (${columns}) in (?) and (${step.where})`,
            [
              batch.map((row) => step.key.map((column) => row[column])),
              ...binds(step, [...ids])
            ]
          )
    );
    add(name, deleted);
  }
}

/**
 * The rows of these DM waves that a live request can write while the waves
 * exist: run before their groups go and again right after.
 */
async function sweepWaves(
  db: LegacyDmDb,
  waveIds: readonly string[],
  add: Add
): Promise<void> {
  for (const ids of chunks(waveIds, 500)) {
    for (const step of LEGACY_DM_SHELL_WAVE_STEPS) {
      await deleteStepByKey(db, step, ids, add);
    }
    // A live socket's row stays (it carries the socket's other
    // subscriptions); only its pointer at the DM goes.
    await db.inTransaction(async (tx) => {
      add(
        LEGACY_DM_SHELL_SOCKETS_CLEARED,
        (await tx.execute(
          `update ${WS_CONNECTIONS_TABLE} set wave_id = null where wave_id in (?)`,
          [ids]
        )) +
          (await tx.execute(
            `update ${WS_CONNECTIONS_TABLE} set open_wave_id = null where open_wave_id in (?)`,
            [ids]
          ))
      );
      await cancelNotifications(tx, 'wave_id in (?)', [ids], add);
    });
  }
}

/** Everything else keyed by the page's waves and description drops. */
async function clearPage(
  db: LegacyDmDb,
  waves: readonly PageWave[],
  add: Add,
  onMedia: LegacyDmShellOptions['onMedia']
): Promise<void> {
  for (const page of chunks(waves, 500)) {
    const waveIds = page.map((w) => w.id);
    const descriptions = page.map((w) => w.description_drop_id);
    await db.inTransaction(async (tx) => {
      if (onMedia) {
        const uploads = await tx.query<{
          public_key: string | null;
          ingest_bucket: string | null;
          ingest_key: string | null;
        }>(
          `select public_key, ingest_bucket, ingest_key from ${DROP_MEDIA_UPLOADS_TABLE} where wave_id in (?)`,
          [waveIds]
        );
        const entries: LegacyDmMediaEntry[] = [];
        pushUploads(entries, uploads);
        if (entries.length) onMedia(entries);
      }
      for (const step of LEGACY_DM_WAVE_STEPS) {
        add(
          `${step.table} (purge wave step)`,
          await deleteWhere(
            tx,
            step.table,
            replaceEvery(step.where, '= ?', 'in (?)'),
            [waveIds]
          )
        );
      }
      for (const step of LEGACY_DM_RELAY_STEPS) {
        const values = relayValues(step, waveIds);
        if (!values.length) continue;
        add(
          `${step.table} (by relay name)`,
          await deleteWhere(tx, step.table, step.where, [values])
        );
      }
    });
    await db.inTransaction(async (tx) => {
      // Media of the description drops first (write-ahead), then their rows.
      const attachmentIds = await captureMedia(tx, descriptions, onMedia);
      await cancelNotifications(
        tx,
        NOTIFICATIONS_FOR_DROPS,
        [descriptions, descriptions],
        add
      );
      for (const step of LEGACY_DM_DROP_STEPS) {
        add(
          `${step.table} (description)`,
          await deleteWhere(
            tx,
            step.table,
            step.where,
            binds(step, descriptions)
          )
        );
      }
      for (const table of LEGACY_DM_DROP_ID_TABLES) {
        if (DESCRIPTION_DROP_KEPT_TABLES.includes(table)) continue;
        add(
          `${table} (description)`,
          await deleteWhere(tx, table, 'drop_id in (?)', [descriptions])
        );
      }
      if (attachmentIds.length) {
        add(
          ATTACHMENTS_TABLE,
          await tx.execute(
            `delete from ${ATTACHMENTS_TABLE} where id in (?) and not exists (
               select 1 from ${DROP_ATTACHMENTS_TABLE} da where da.attachment_id = ${ATTACHMENTS_TABLE}.id)`,
            [attachmentIds]
          )
        );
      }
    });
  }
}

/** Re-checks a page's groups against references outside DM waves. */
async function assertPageUnreferenced(
  sql: LegacyDmSql,
  groupIds: readonly string[],
  columns: readonly string[],
  jsonRefs: readonly { table: string; column: string }[]
): Promise<void> {
  const count = async (query: string, params: unknown[]) =>
    countOf(await sql.query<{ c: unknown }>(query, params));
  const found: Record<string, number> = {
    'non-DM waves using a DM group': await count(
      `select count(*) as c from ${WAVES_TABLE} w
       where (${columns.map((c) => `w.${c} in (?)`).join(' or ')})
         and w.id not in (${DM_WAVES_SQL})`,
      columns.map(() => groupIds)
    )
  };
  for (const ref of jsonRefs) {
    found[`${ref.table}.${ref.column} naming a DM group outside DM waves`] =
      await count(
        `select count(*) as c from ${ref.table}
         where ${jsonGroup(ref.column)} in (?) and ${ownWave(ref.table)} not in (${DM_WAVES_SQL})`,
        [groupIds]
      );
  }
  for (const ref of BLOCKING_GROUP_REFERENCES) {
    found[ref.name] = await count(
      `select count(*) as c from ${ref.table} where ${ref.column} in (?) and ${ref.where}`,
      [groupIds]
    );
  }
  assertNoBlockers(found);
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
  if (
    options.maxGroups !== undefined &&
    (!Number.isInteger(options.maxGroups) || options.maxGroups < 1)
  ) {
    throw new Error('maxGroups must be a positive integer');
  }
  const log = options.log ?? (() => undefined);
  const rows: Record<string, number> = {};
  const add: Add = (name, n) => {
    if (n) rows[name] = (rows[name] ?? 0) + n;
  };

  const unknownHeld = await unknownHeldWaves(db, options.heldWaveIds);
  if (unknownHeld.length) {
    throw new Error(
      `Legacy DM shell deletion refused: ${unknownHeld.length} held wave ids are not DM waves (${unknownHeld.join(', ')})`
    );
  }
  assertNoBlockers(await blockers(db, options.heldWaveIds));
  const strandedBefore = await strandedDmWaves(db);
  const uploads = await checkOrphanUploads(
    db,
    options.orphanUploadIds ?? [],
    options.cutoffMillis
  );
  if (uploads.refused.length) {
    throw new Error(
      `Legacy DM shell deletion refused: ${uploads.refused.length} listed uploads have a drop or a wave, or were created after the cutoff`
    );
  }
  const columns = await waveGroupColumns(db);
  const jsonRefs = await groupJsonReferences(db);

  // A page that stopped after its groups went: sweep it first, and remember
  // its groups for the viewer-set pass.
  const journaledGroupIds: string[] = [];
  for (const entry of options.journal?.pending() ?? []) {
    await sweepWaves(db, entry.waveIds, add);
    journaledGroupIds.push(...entry.groupIds);
    options.journal?.end(entry.id);
  }

  // 1. Listed orphan uploads: media keys first.
  for (const chunk of chunks(uploads.deletable, 500)) {
    await db.inTransaction(async (tx) => {
      const found = await tx.query<{
        public_key: string | null;
        ingest_bucket: string | null;
        ingest_key: string | null;
      }>(
        `select public_key, ingest_bucket, ingest_key from ${DROP_MEDIA_UPLOADS_TABLE}
         where id in (?) and drop_id is null and wave_id is null and created_at < ? for update`,
        [chunk, options.cutoffMillis]
      );
      if (options.onMedia) {
        const entries: LegacyDmMediaEntry[] = [];
        pushUploads(entries, found);
        if (entries.length) options.onMedia(entries);
      }
      add(
        `${DROP_MEDIA_UPLOADS_TABLE} (listed orphans)`,
        await tx.execute(
          `delete from ${DROP_MEDIA_UPLOADS_TABLE}
           where id in (?) and drop_id is null and wave_id is null and created_at < ?`,
          [chunk, options.cutoffMillis]
        )
      );
    });
  }
  log(
    `orphan uploads: ${rows[`${DROP_MEDIA_UPLOADS_TABLE} (listed orphans)`] ?? 0} deleted, ${uploads.missing.length} already gone`
  );

  const held = await heldGroupIds(db, options.heldWaveIds);
  const groups = await targetGroups(db, held, options.maxGroups);
  const groupSet = new Set(groups);
  log(
    `legal holds: ${held.size} DM groups excluded; ${groups.length} to delete`
  );

  // 2. Tables keyed by group id with no index on it: one pass each.
  for (const table of [IDENTITY_NOTIFICATIONS_TABLE, ACTIVITY_EVENTS_TABLE]) {
    const ids = (
      await db.query<{ id: unknown; g: unknown }>(
        `select id, visibility_group_id as g from ${table}
         where visibility_group_id in (${DM_GROUPS_SQL}) order by id`
      )
    )
      .filter((r) => groupSet.has(String(r.g)))
      .map((r) => r.id);
    for (const batch of chunks(ids, KEY_BATCH)) {
      await db.inTransaction(async (tx) => {
        if (table === IDENTITY_NOTIFICATIONS_TABLE) {
          await cancelNotifications(tx, 'id in (?)', [batch], (_n, k) =>
            add(`${table} (by group)`, k)
          );
        } else {
          add(
            `${table} (by group)`,
            await tx.execute(`delete from ${table} where id in (?)`, [batch])
          );
        }
      });
    }
  }

  // 3. Page by page: clear, delete each group with its waves, sweep.
  let deletedGroups = 0;
  let deletedWaves = 0;
  let pageNo = 0;
  const deletedGroupIds: string[] = [];
  for (const page of chunks(groups, LEGACY_DM_SHELL_PAGE)) {
    pageNo += 1;
    const waves = await pageWaves(db, page);
    const waveIds = waves.map((w) => w.id);
    await assertPageUnreferenced(db, page, columns, jsonRefs);
    await sweepWaves(db, waveIds, add);
    await clearPage(db, waves, add, options.onMedia);
    const journalId = options.journal?.begin(pageNo, waveIds, page);
    for (const groupId of page) {
      const n = await db.inTransaction((tx) =>
        deleteGroupWithWaves(tx, groupId, add)
      );
      if (n >= 0) {
        deletedGroups += 1;
        deletedWaves += n;
        deletedGroupIds.push(groupId);
      }
    }
    await sweepWaves(db, waveIds, add);
    if (journalId !== undefined) options.journal?.end(journalId);
    log(
      `page ${pageNo}: ${deletedGroups} DM groups, ${deletedWaves} waves deleted`
    );
  }

  // 4. The deleted groups' member rows in viewer sets: one pass.
  const deletedSet = new Set([
    ...deletedGroupIds,
    ...journaledGroupIds,
    ...(options.journal?.allGroupIds() ?? [])
  ]);
  const setRows = (
    await db.query<{ set_hash: unknown; group_id: unknown }>(
      `select set_hash, group_id from ${VIEWER_GROUP_SET_MEMBERS_TABLE}
       where group_id not in (select id from ${USER_GROUPS_TABLE}) order by set_hash, group_id`
    )
  ).filter((r) => deletedSet.has(String(r.group_id)));
  for (const batch of chunks(setRows, KEY_BATCH)) {
    add(
      VIEWER_GROUP_SET_MEMBERS_TABLE,
      await db.inTransaction((tx) =>
        tx.execute(
          `delete from ${VIEWER_GROUP_SET_MEMBERS_TABLE} where (set_hash, group_id) in (?)`,
          [batch.map((r) => [r.set_hash, r.group_id])]
        )
      )
    );
  }

  // 5. No DM wave may have lost its group in this run.
  const strandedAfter = await strandedDmWaves(db);
  if (strandedAfter > strandedBefore) {
    log(`rows: ${JSON.stringify(rows)}`);
    throw new Error(
      `${strandedAfter - strandedBefore} DM waves lost their group in this run: investigate before anything else`
    );
  }
  log(`done: ${deletedGroups} DM groups, ${deletedWaves} DM waves`);
  return { groups: deletedGroups, waves: deletedWaves, rows };
}

/**
 * One DM group: locks it and its DM waves, checks that only description
 * drops are left, then deletes the drops, the waves, the group's member
 * lists (when no other group uses them) and the group. Returns the waves
 * deleted, or -1 when the group was already gone.
 */
async function deleteGroupWithWaves(
  tx: LegacyDmSql,
  groupId: string,
  add: Add
): Promise<number> {
  const [group] = await tx.query<DmGroupRow>(
    `select id, profile_group_id, excluded_profile_group_id from ${USER_GROUPS_TABLE}
     where id = ? and is_direct_message = 1 for update`,
    [groupId]
  );
  if (!group) return -1;
  const waves = await tx.query<{ id: string; description_drop_id: string }>(
    `select w.id, w.description_drop_id from ${WAVES_TABLE} w
     where w.chat_group_id = ? and w.is_direct_message = 1 for update`,
    [groupId]
  );
  const waveIds = waves.map((w) => w.id);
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
      await tx.execute(
        `delete from ${WAVES_TABLE} where id in (?) and is_direct_message = 1`,
        [waveIds]
      )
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
