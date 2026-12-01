import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

function runFixture(directory: string, profiles: string) {
  return spawnSync(
    path.resolve(__dirname, '../bin/6529'),
    [
      'exec',
      'jest',
      '--runInBand',
      '--config',
      JSON.stringify({
        rootDir: directory,
        testMatch: ['**/*.test.cjs'],
        testEnvironment: path.join(__dirname, 'pr-ci-jest-environment.cjs')
      })
    ],
    {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, PR_CI_PROFILE_DIR: profiles },
      encoding: 'utf8'
    }
  );
}

it('records real Jest hooks and failures using a clock unaffected by fake timers', () => {
  const directory = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'ci-environment-'))
  );
  const profiles = path.join(directory, 'profiles');
  try {
    writeFileSync(
      path.join(directory, 'example.test.cjs'),
      `
      beforeAll(() => {});
      beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(0); });
      afterEach(() => jest.useRealTimers());
      afterAll(() => {});
      test('fake clock', () => { jest.advanceTimersByTime(86400000); expect(true).toBe(true); });
      test('failing fixture', () => { throw new Error('expected fixture failure'); });
    `
    );
    const result = runFixture(directory, profiles);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('expected fixture failure');
    const files = readdirSync(profiles);
    expect(files).toHaveLength(1);
    const profile = JSON.parse(
      readFileSync(path.join(profiles, files[0]), 'utf8')
    );
    expect(profile.suite).toBe(
      path
        .relative(
          path.resolve(__dirname, '..'),
          path.join(directory, 'example.test.cjs')
        )
        .split(path.sep)
        .join('/')
    );
    expect(profile.phases.testBody).toMatchObject({ count: 2, failures: 1 });
    // Jest also runs its own assertion-state beforeEach hook for each test.
    expect(profile.phases.beforeEach.count).toBeGreaterThanOrEqual(2);
    expect(profile.phases.afterEach.count).toBe(2);
    expect(profile.phases.beforeAll.count).toBe(1);
    expect(profile.phases.afterAll.count).toBe(1);
    expect(profile.phases.testBody.wallMs).toBeGreaterThanOrEqual(0);
    expect(profile.phases.testBody.wallMs).toBeLessThan(3600000);
    expect(profile.workerCpuMicros.user).toBeGreaterThanOrEqual(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it('keeps passing Jest assertions successful when the profile directory is unwritable', () => {
  const directory = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'ci-environment-'))
  );
  try {
    const blocked = path.join(directory, 'not-a-directory');
    writeFileSync(blocked, 'fixture');
    writeFileSync(
      path.join(directory, 'example.test.cjs'),
      "test('passes', () => expect(true).toBe(true));"
    );
    const result = runFixture(directory, blocked);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('CI suite profile unavailable');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);
