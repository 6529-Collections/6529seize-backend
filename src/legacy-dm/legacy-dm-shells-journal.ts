import { appendFileSync, readFileSync } from 'node:fs';
import type { LegacyDmShellJournal } from './legacy-dm-shells';

/**
 * The shell deletion's journal: a page's wave and group ids before its
 * groups go (`begin`), and an `end` once its last sweep ran. Pages begun and
 * not ended are swept again first on the next run, and ended then. A torn
 * line (a crash mid-write) is skipped wherever it sits: a torn `begin` means
 * the run stopped before that page's groups went, and a torn `end` only
 * sweeps the page again. Delete the file once the run is verified: it lists
 * DM wave and group ids.
 */
export function fileJournal(path: string): LegacyDmShellJournal {
  const text = (() => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  })();
  const lines = text.split('\n').filter(Boolean);
  // A crash mid-write leaves a last line without its newline.
  let torn = text.length > 0 && !text.endsWith('\n');
  const open = new Map<string, { waveIds: string[]; groupIds: string[] }>();
  const everyGroup = new Set<string>();
  lines.forEach((line) => {
    let entry: { id: string; waveIds?: string[]; groupIds?: string[] };
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    for (const id of entry.groupIds ?? []) everyGroup.add(id);
    if (entry.waveIds) {
      open.set(entry.id, {
        waveIds: entry.waveIds,
        groupIds: entry.groupIds ?? []
      });
    } else {
      open.delete(entry.id);
    }
  });
  const runAt = new Date().toISOString();
  const write = (entry: object) => {
    appendFileSync(path, (torn ? '\n' : '') + JSON.stringify(entry) + '\n', {
      mode: 0o600
    });
    torn = false;
  };
  return {
    pending: () =>
      Array.from(open.entries()).map(([id, entry]) => ({ id, ...entry })),
    allGroupIds: () => Array.from(everyGroup),
    begin: (page, waveIds, groupIds) => {
      const id = `${runAt}:${page}`;
      for (const groupId of groupIds) everyGroup.add(groupId);
      write({ id, waveIds, groupIds });
      return id;
    },
    end: (id) => write({ id })
  };
}
