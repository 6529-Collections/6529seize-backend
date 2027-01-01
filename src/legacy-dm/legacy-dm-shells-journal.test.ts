import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileJournal } from './legacy-dm-shells-journal';

describe('legacy DM shell journal file', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'legacy-dm-journal-'));
    path = join(dir, 'media.jsonl.journal');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const line = (entry: object) => JSON.stringify(entry) + '\n';

  it('skips torn lines in the middle and at the end and keeps reading', () => {
    writeFileSync(
      path,
      line({ id: 'r1:1', waveIds: ['w1'], groupIds: ['g1'] }) +
        // Torn in the middle: a later append went to a new line.
        '{"id":"r1:2","waveIds":["w2"],"gro' +
        '\n' +
        line({ id: 'r1:1' }) +
        line({ id: 'r1:3', waveIds: ['w3'], groupIds: ['g3'] }) +
        // Torn at the end (no newline).
        '{"id":"r1:3"'
    );
    const journal = fileJournal(path);
    // r1:1 ended; r1:3 begun and its end torn, so it is swept again.
    expect(journal.pending()).toEqual([
      { id: 'r1:3', waveIds: ['w3'], groupIds: ['g3'] }
    ]);
    expect(journal.allGroupIds().sort()).toEqual(['g1', 'g3']);

    // The next write starts on its own line, and is read back.
    const id = journal.begin(1, ['w4'], ['g4']);
    journal.end('r1:3');
    const lines = readFileSync(path, 'utf8').split('\n');
    expect(lines.filter((l) => l === '{"id":"r1:3"')).toHaveLength(1);
    const again = fileJournal(path);
    expect(again.pending()).toEqual([
      { id, waveIds: ['w4'], groupIds: ['g4'] }
    ]);
    expect(again.allGroupIds().sort()).toEqual(['g1', 'g3', 'g4']);
  });

  it('starts empty when the file does not exist', () => {
    const journal = fileJournal(path);
    expect(journal.pending()).toEqual([]);
    expect(journal.allGroupIds()).toEqual([]);
  });
});
