import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createSpecValidatorsRoot,
  newSpecValidatorsDirectory,
  removeSpecValidatorsRoot,
  SPEC_VALIDATORS_ROOT_ENV
} from '@/api/openapi-validation/spec-validators-directory-for-tests';

describe('spec validators directory', () => {
  // The run's own folder (set by the global setup) is put back after each
  // test, so nothing here touches what other tests in the run wrote.
  const runRoot = process.env[SPEC_VALIDATORS_ROOT_ENV];
  const made: string[] = [];

  afterEach(() => {
    for (const path of made.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
    if (runRoot === undefined) delete process.env[SPEC_VALIDATORS_ROOT_ENV];
    else process.env[SPEC_VALIDATORS_ROOT_ENV] = runRoot;
  });

  it('makes one folder for the run and names it for the workers', () => {
    const root = createSpecValidatorsRoot();
    made.push(root);
    expect(existsSync(root)).toBe(true);
    expect(process.env[SPEC_VALIDATORS_ROOT_ENV]).toBe(root);
  });

  it('puts each set of modules in its own folder under the run folder', () => {
    const root = createSpecValidatorsRoot();
    made.push(root);
    const first = newSpecValidatorsDirectory();
    const second = newSpecValidatorsDirectory();
    expect(dirname(first)).toBe(root);
    expect(dirname(second)).toBe(root);
    expect(first).not.toBe(second);
  });

  it('removes the run folder with everything in it', () => {
    const root = createSpecValidatorsRoot();
    made.push(root);
    const directory = newSpecValidatorsDirectory();
    writeFileSync(join(directory, 'runtime.js'), '', 'utf8');
    removeSpecValidatorsRoot();
    expect(existsSync(root)).toBe(false);
    expect(process.env[SPEC_VALIDATORS_ROOT_ENV]).toBeUndefined();
  });

  it('leaves a folder alone that it did not make', () => {
    const other = mkdtempSync(join(tmpdir(), 'not-validators-'));
    made.push(other);
    process.env[SPEC_VALIDATORS_ROOT_ENV] = other;
    removeSpecValidatorsRoot();
    expect(existsSync(other)).toBe(true);
  });

  it('leaves a folder alone that has the name but is not in the system temp folder', () => {
    const outer = mkdtempSync(join(tmpdir(), 'not-validators-'));
    made.push(outer);
    const lookalike = mkdtempSync(join(outer, 'openapi-validators-test-run-'));
    process.env[SPEC_VALIDATORS_ROOT_ENV] = lookalike;
    removeSpecValidatorsRoot();
    expect(existsSync(lookalike)).toBe(true);
  });

  it('uses the system temp folder without a run folder', () => {
    delete process.env[SPEC_VALIDATORS_ROOT_ENV];
    const directory = newSpecValidatorsDirectory();
    made.push(directory);
    expect(dirname(directory)).toBe(tmpdir());
    expect(() => removeSpecValidatorsRoot()).not.toThrow();
  });
});
