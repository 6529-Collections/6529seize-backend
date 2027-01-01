import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(
    path.resolve(__dirname, '../.github/workflows/on-pull-request.yml'),
    'utf8'
  )
);
const finalSteps: { name?: string; run?: string }[] = workflow.jobs.build.steps;
const shardNumbers = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

/** Finds an executable gate step and reports workflow renames explicitly. */
function getRunScript(name: string): string {
  const step = finalSteps.find((candidate) => candidate.name === name);
  if (typeof step?.run !== 'string') {
    throw new Error(`Expected workflow step "${name}" to contain a run script`);
  }
  return step.run;
}

const gateScript = getRunScript('Require all checks and shards to pass');
const inventoryScript = getRunScript(
  'Verify every discovered suite appears in exactly one shard result'
);

/** Exercises the script's own fail-fast guards without implicit Bash options. */
function runScript(
  script: string,
  cwd: string,
  env: Record<string, string> = {}
) {
  return spawnSync('bash', ['-c', script], {
    cwd,
    env: { ...process.env, LC_ALL: 'C', ...env },
    encoding: 'utf8'
  });
}

describe('parallel PR workflow', () => {
  it('profiles the same shard command and uploads diagnostics after failed tests', () => {
    const steps = workflow.jobs.test.steps;
    const testStep = steps.find(
      (step: { name?: string }) => step.name === 'Test backend shard'
    );
    const upload = steps.find(
      (step: { name?: string }) =>
        step.name === 'Upload shard inventory and timings'
    );
    expect(testStep.env.PR_CI_PROFILE_DIR).toBe(
      'pr-ci-jest-inventory/profile-${{ matrix.shard }}'
    );
    expect(testStep.run).toContain('node scripts/pr-ci-profile-run.cjs --');
    expect(testStep.run).toContain(
      '--maxWorkers=2 --shard="$SHARD/$SHARD_COUNT"'
    );
    expect(testStep.run).toContain(
      '--env=./scripts/pr-ci-jest-environment.cjs'
    );
    expect(upload.if).toBe('${{ always() }}');
    expect(upload.with.path).toBe('pr-ci-jest-inventory/');
  });

  it('runs twelve shards independently of builds and keeps the required gate', () => {
    expect(workflow.jobs.checks.needs).toBeUndefined();
    expect(workflow.jobs.test.needs).toBeUndefined();
    expect(workflow.jobs.test.strategy.matrix.shard).toEqual(shardNumbers);
    expect(workflow.jobs.test.strategy['fail-fast']).toBe(false);
    expect(workflow.jobs.build.name).toBe('Build backend and API');
    expect(workflow.jobs.build.needs).toEqual(['checks', 'test']);
    expect(workflow.jobs.build.if).toBe('${{ always() }}');
  });

  it('accepts successful builds and shards', () => {
    expect(
      runScript(gateScript, __dirname, {
        CHECKS_RESULT: 'success',
        TEST_RESULT: 'success'
      }).status
    ).toBe(0);
  });

  it.each(['failure', 'cancelled', 'skipped', ''])(
    'rejects %j from either prerequisite',
    (result) => {
      for (const prerequisite of ['CHECKS_RESULT', 'TEST_RESULT']) {
        expect(
          runScript(gateScript, __dirname, {
            CHECKS_RESULT: 'success',
            TEST_RESULT: 'success',
            [prerequisite]: result
          }).status
        ).not.toBe(0);
      }
    }
  );

  it.each(['CHECKS_RESULT', 'TEST_RESULT'])(
    'rejects an unset prerequisite result: %s',
    (prerequisite) => {
      expect(
        runScript(`unset ${prerequisite}\n${gateScript}`, __dirname, {
          CHECKS_RESULT: 'success',
          TEST_RESULT: 'success'
        }).status
      ).not.toBe(0);
    }
  );
});

describe('cross-runner test inventory', () => {
  let directory: string;
  let inventoryDirectory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'pr-ci-inventory-'));
    inventoryDirectory = path.join(directory, 'pr-ci-jest-inventory');
    // Use the same directory layout as download-artifact's merge-multiple mode.
    mkdirSync(inventoryDirectory);
    const complete = shardNumbers.map((shard) => `${shard}.test.ts\n`).join('');
    for (const shard of shardNumbers) {
      writeFileSync(
        path.join(inventoryDirectory, `complete-${shard}.txt`),
        complete
      );
      writeFileSync(
        path.join(inventoryDirectory, `shard-${shard}.txt`),
        `${shard}.test.ts\n`
      );
    }
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('accepts complete, disjoint inventories', () => {
    expect(runScript(inventoryScript, directory).status).toBe(0);
  });

  it.each([
    ['missing test', 'shard-12.txt', ''],
    ['duplicate test across shards', 'shard-12.txt', '1.test.ts\n'],
    [
      'duplicate test within a shard',
      'shard-12.txt',
      '12.test.ts\n12.test.ts\n'
    ],
    ['unexpected test', 'shard-12.txt', 'other.test.ts\n'],
    ['extra test', 'shard-12.txt', '12.test.ts\nother.test.ts\n'],
    ['inconsistent discovery', 'complete-12.txt', 'other.test.ts\n'],
    ['corrupt comparison baseline', 'complete-1.txt', '1.test.ts\n']
  ])('rejects %s', (_reason, file, content) => {
    writeFileSync(path.join(inventoryDirectory, file), content);
    expect(runScript(inventoryScript, directory).status).not.toBe(0);
  });

  it.each(['complete-12.txt', 'shard-12.txt'])(
    'rejects a missing artifact file: %s',
    (file) => {
      rmSync(path.join(inventoryDirectory, file));
      expect(runScript(inventoryScript, directory).status).not.toBe(0);
    }
  );
});
