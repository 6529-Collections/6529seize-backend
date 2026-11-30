import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The backend talks to MySQL through mysql2. Only dbDumpsDaily's replica
 * snapshot still uses mysqljs (`mysql`), from the function's own
 * package.json; the root keeps mysql as a dev dependency for that code's
 * tests alone. Anything else importing it would quietly run on the old
 * driver, without the pools' guards and login plugins.
 */
const SRC = path.resolve(__dirname, '..');
const ALLOWED = path.join(SRC, 'dbDumpsDaily') + path.sep;
const MYSQLJS_IMPORT =
  /(?:from\s+['"]mysql['"]|require\(\s*['"]mysql['"]\s*\)|import\(\s*['"]mysql['"]\s*\))/;

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name === 'dist'
        ? []
        : tsFiles(full);
    }
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('mysqljs boundary', () => {
  it('imports the mysql (mysqljs) driver only inside dbDumpsDaily', () => {
    const offenders = tsFiles(SRC)
      .filter((file) => !file.startsWith(ALLOWED))
      .filter((file) => MYSQLJS_IMPORT.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});
