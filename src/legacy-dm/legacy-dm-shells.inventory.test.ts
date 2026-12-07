import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as documentationTables from '@/artwork-documentation/artwork-documentation.tables';
import * as constants from '@/constants';
import * as tables from '@/constants/db-tables';
import {
  LEGACY_DM_DROP_ID_TABLES,
  LEGACY_DM_DROP_STEPS,
  LEGACY_DM_KEPT_TABLES,
  LEGACY_DM_RELAY_STEPS,
  LEGACY_DM_WAVE_STEPS
} from './legacy-dm-purge.inventory';
import {
  BLOCKING_GROUP_REFERENCES,
  GROUP_JSON_REFERENCES,
  LEGACY_DM_SHELL_KEPT,
  LEGACY_DM_SHELL_WAVE_STEPS
} from './legacy-dm-shells.inventory';

/**
 * Columns through which a row can name a DM wave, a DM group or its member
 * list, or a DM drop's author and wave (the activity log keeps the wave in
 * additional_data_2 and a drop or profile in target_id / additional_data_1).
 */
const REFERENCE_COLUMNS = [
  'wave_id',
  'open_wave_id',
  'wave',
  'target_id',
  'additional_data_1',
  'additional_data_2',
  'group_id',
  'visibility_group_id',
  'chat_group_id',
  'admin_group_id',
  'community_group_id',
  'direct_message_group_id',
  'profile_group_id',
  'excluded_profile_group_id'
];

/** Tables the shell deletion handles outside its plain wave steps. */
const HANDLED_SPECIALLY: Readonly<Record<string, string>> = {
  [tables.WAVES_TABLE]: 'Deleted with its group, in one transaction',
  [tables.WAVES_ARCHIVE_TABLE]: 'Shell wave step (by wave id)',
  [tables.USER_GROUPS_TABLE]: 'Deleted with its waves',
  [tables.PROFILE_GROUPS_TABLE]:
    'Member lists, deleted with the last group that uses them',
  [tables.DROPS_TABLE]: 'Description drops, deleted with their wave',
  [tables.DROPS_PARTS_TABLE]: 'Description drop parts, deleted with their wave',
  [tables.IDENTITY_NOTIFICATIONS_TABLE]:
    'Cancelled and deleted by wave and by visibility group',
  [tables.ACTIVITY_EVENTS_TABLE]:
    'Deleted by wave (step) and by visibility group (one pass)',
  [tables.WS_CONNECTIONS_TABLE]:
    "A live socket's pointer at a DM is cleared; the socket row stays",
  [tables.VIEWER_GROUP_SET_MEMBERS_TABLE]:
    "The deleted groups' member rows, after the groups go",
  [tables.DROP_MEDIA_UPLOADS_TABLE]:
    'By wave (purge wave step, media captured) and listed orphans',
  [tables.ATTACHMENTS_TABLE]:
    "A description drop's attachments, deleted once no drop links them (media captured)",
  [tables.PUSH_NOTIFICATION_CANCELLATIONS_TABLE]:
    'Receives the ids of the notifications cancelled with the shells (no content)'
};

/**
 * Tables outside the shell deletion by construction: chain and competition
 * storage (DMs never move to the chain; competition entries and decisions
 * in DM waves block the purge, and competition JSON naming a DM group
 * blocks this deletion), meme collaborations, and proxy relations between
 * profiles.
 */
const OUT_OF_SCOPE_PREFIXES = [
  'chain_',
  'waves_chain_',
  'competition',
  'wave_decision',
  'winner_drop',
  'meme_collaboration'
];
const OUT_OF_SCOPE: Readonly<Record<string, string>> = {
  [tables.PROFILE_PROXIES_TABLE]:
    'Proxy relations between two profiles; target_id is a profile',
  [tables.ART_CURATION_TOKEN_WATCHES_TABLE]:
    'Blocker: any watch on a DM wave stops the purge and this deletion',
  [tables.OFFICIAL_WAVES_TABLE]:
    'Official wave registry; DMs are never official',
  [tables.DROP_FORGE_FUNDING_TABLE]:
    'Mint operations receipts (public drops); no DM wave, group or member',
  [tables.DROP_FORGE_JOBS_TABLE]:
    'Mint distribution checkpoints (public drops); no DM wave, group or member',
  [tables.DROP_FORGE_READINESS_TABLE]:
    'Mint readiness checkpoints (public drops); no DM wave, group or member',
  [tables.UNVERIFIED_MINT_PRICING_ALERTS_TABLE]:
    'On-chain mint pricing alert receipts (public drops); no DM wave, group or member'
};

function entityFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', 'generated', 'dist'].includes(entry.name)
        ? []
        : entityFiles(path);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')
      ? [path]
      : [];
  });
}

function referencingTables(): Map<string, string[]> {
  const names = {
    ...documentationTables,
    ...tables,
    ...constants
  } as unknown as Record<string, unknown>;
  const found = new Map<string, string[]>();
  for (const file of entityFiles(join(__dirname, '..'))) {
    const source = readFileSync(file, 'utf8');
    for (const chunk of source.split('@Entity(').slice(1)) {
      const name = chunk.slice(0, chunk.indexOf(')')).trim();
      const table =
        typeof names[name] === 'string' ? (names[name] as string) : name;
      const columns = REFERENCE_COLUMNS.filter((column) =>
        new RegExp(String.raw`\b${column}[!?]?:`).test(chunk)
      );
      if (columns.length) found.set(table, columns);
    }
  }
  return found;
}

describe('legacy DM shell inventory', () => {
  const handled = new Set<string>([
    ...LEGACY_DM_SHELL_WAVE_STEPS.map((step) => step.table),
    ...LEGACY_DM_WAVE_STEPS.map((step) => step.table),
    ...LEGACY_DM_RELAY_STEPS.map((step) => step.table),
    ...LEGACY_DM_DROP_ID_TABLES,
    ...LEGACY_DM_DROP_STEPS.map((step) => step.table),
    ...BLOCKING_GROUP_REFERENCES.map((ref) => ref.table),
    ...GROUP_JSON_REFERENCES.map((ref) => ref.table),
    ...Object.keys(HANDLED_SPECIALLY)
  ]);

  it('finds the activity log and the group tables it is meant to guard', () => {
    const found = referencingTables();
    expect(found.get(tables.PROFILES_ACTIVITY_LOGS_TABLE)).toEqual(
      expect.arrayContaining(['additional_data_2'])
    );
    expect(found.has(tables.PROFILE_PREFERENCES_TABLE)).toBe(true);
    expect(found.has(tables.VIEWER_GROUP_SET_MEMBERS_TABLE)).toBe(true);
  });

  it('accounts for every table that can name a DM wave, group or member list', () => {
    const unaccounted = Array.from(referencingTables().keys()).filter(
      (table) =>
        !handled.has(table) &&
        !(table in LEGACY_DM_SHELL_KEPT) &&
        !(table in OUT_OF_SCOPE) &&
        !OUT_OF_SCOPE_PREFIXES.some((prefix) => table.startsWith(prefix))
    );
    expect(unaccounted.sort((a, b) => a.localeCompare(b))).toEqual([]);
  });

  it('keeps nothing it deletes', () => {
    const deleted = LEGACY_DM_SHELL_WAVE_STEPS.map((step) => step.table);
    expect(deleted.filter((table) => table in LEGACY_DM_SHELL_KEPT)).toEqual(
      []
    );
  });

  it('deletes what the content purge kept, except what it keeps on purpose', () => {
    const stillKept = Object.keys(LEGACY_DM_KEPT_TABLES).filter(
      (table) =>
        !handled.has(table) &&
        !(table in LEGACY_DM_SHELL_KEPT) &&
        !(table in OUT_OF_SCOPE) &&
        !OUT_OF_SCOPE_PREFIXES.some((prefix) => table.startsWith(prefix))
    );
    expect(stillKept.sort((a, b) => a.localeCompare(b))).toEqual([]);
  });

  it('binds every step placeholder and deletes by a key', () => {
    for (const step of LEGACY_DM_SHELL_WAVE_STEPS) {
      expect(step.where.split('?').length - 1).toBe(step.bindings);
      expect(step.key.length).toBeGreaterThan(0);
    }
  });
});
