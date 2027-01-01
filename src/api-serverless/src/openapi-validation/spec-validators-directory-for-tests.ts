import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// For tests only. `specValidatorSet` writes each set of generated validator
// modules to its own folder and loads them from there. The folders must last
// as long as the test run, not just the load: a response module's walk for
// unlisted keys (`k`) requires `./runtime` on its first call, and a module
// that needs no runtime helper to load has not required it before then.
//
// The root Jest config's global setup makes one folder for the run, every
// worker writes under it, and the global teardown removes it. Without the
// setup (another Jest config), the folders stay in the system temp folder.

export const SPEC_VALIDATORS_ROOT_ENV = 'OPENAPI_SPEC_VALIDATORS_TEST_ROOT';

const ROOT_PREFIX = 'openapi-validators-test-run-';

/** Global setup: the run's folder, named in the environment for workers. */
export function createSpecValidatorsRoot(): string {
  const root = mkdtempSync(join(tmpdir(), ROOT_PREFIX));
  process.env[SPEC_VALIDATORS_ROOT_ENV] = root;
  return root;
}

/**
 * Global teardown: removes the run's folder and everything in it. Only a
 * folder like the ones `createSpecValidatorsRoot` makes (its name, directly
 * in the system temp folder), never another path in the variable.
 */
export function removeSpecValidatorsRoot(): void {
  const root = process.env[SPEC_VALIDATORS_ROOT_ENV];
  if (!root || !isSpecValidatorsRoot(resolve(root))) return;
  rmSync(root, { recursive: true, force: true });
  delete process.env[SPEC_VALIDATORS_ROOT_ENV];
}

function isSpecValidatorsRoot(path: string): boolean {
  return (
    basename(path).startsWith(ROOT_PREFIX) &&
    dirname(path) === resolve(tmpdir())
  );
}

/** A new folder for one set of generated modules, kept until the run ends. */
export function newSpecValidatorsDirectory(): string {
  const root = process.env[SPEC_VALIDATORS_ROOT_ENV] || tmpdir();
  return mkdtempSync(join(root, 'openapi-validators-test-'));
}
