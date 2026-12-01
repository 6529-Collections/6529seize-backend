const { createHash } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { TestEnvironment } = require('jest-environment-node');
const monotonicNow = performance.now.bind(performance);
const cpuUsage = process.cpuUsage.bind(process);

const phaseNames = [
  'databaseReset',
  'databaseSeed',
  'testBody',
  'beforeEach',
  'afterEach',
  'beforeAll',
  'afterAll'
];

/** Uses host clocks and writes outside the sandbox's mocked filesystem. */
module.exports = class CiProfilingEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    this.directory = process.env.PR_CI_PROFILE_DIR;
    this.startedAt = monotonicNow();
    this.startedCpu = cpuUsage();
    this.starts = new Map();
    this.profile = {
      // Keep helper timing outside the suite's mocked modules and fake timers.
      now: monotonicNow,
      schemaVersion: 1,
      suite: path
        .relative(config.projectConfig.cwd, context.testPath)
        .split(path.sep)
        .join('/'),
      worker: process.env.JEST_WORKER_ID ?? '1',
      phases: Object.fromEntries(
        phaseNames.map((phase) => [phase, { count: 0, wallMs: 0, failures: 0 }])
      ),
      resetTablesSelected: 0
    };
  }

  async setup() {
    await super.setup();
    if (this.directory) this.global.__PR_CI_TEST_PROFILE__ = this.profile;
  }

  handleTestEvent(event) {
    if (!this.directory) return;
    // Jest runs hooks serially per suite; concurrent bodies have distinct test objects.
    if (event.name === 'hook_start' || event.name === 'test_fn_start') {
      this.starts.set(event.hook ?? event.test, monotonicNow());
    } else if (
      [
        'hook_success',
        'hook_failure',
        'test_fn_success',
        'test_fn_failure'
      ].includes(event.name)
    ) {
      this.finishPhase(event);
    }
  }

  finishPhase(event) {
    const key = event.hook ?? event.test;
    const start = this.starts.get(key);
    this.starts.delete(key);
    if (start === undefined) return;
    const metric = this.profile.phases[event.hook?.type ?? 'testBody'];
    if (!metric) return;
    metric.count++;
    metric.wallMs += monotonicNow() - start;
    if (event.name.endsWith('_failure')) metric.failures++;
  }

  async teardown() {
    try {
      await super.teardown();
    } finally {
      this.saveProfile();
    }
  }

  saveProfile() {
    if (!this.directory) return;
    try {
      mkdirSync(this.directory, { recursive: true });
      const id = createHash('sha256').update(this.profile.suite).digest('hex');
      writeFileSync(
        path.join(this.directory, `suite-${id}.json`),
        `${JSON.stringify({
          ...this.profile,
          suiteWallMs: monotonicNow() - this.startedAt,
          workerCpuMicros: cpuUsage(this.startedCpu)
        })}\n`
      );
    } catch (error) {
      // Diagnostics must not replace a suite's assertion or teardown result.
      process.stderr.write(
        `CI suite profile unavailable (${error.code ?? 'unknown'}).\n`
      );
    }
  }
};
