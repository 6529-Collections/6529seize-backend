import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseCpu,
  parseMemory,
  parsePressure,
  parseDiskIo,
  resourceSummary
} from './pr-ci-profile-run.cjs';

const runner = path.join(__dirname, 'pr-ci-profile-run.cjs');
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'ci-profile-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('parses Linux CPU, memory, pressure and per-device IO without counting guest CPU twice', () => {
  expect(parseCpu('cpu 10 0 20 60 5 2 1 2 100 50\ncpu0 1 2 3')).toEqual({
    total: 100,
    idle: 60,
    iowait: 5,
    steal: 2
  });
  expect(parseCpu(null)).toBeNull();
  expect(
    parseMemory(
      'MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 20 kB\nSwapFree: 5 kB\n'
    )
  ).toEqual({
    totalBytes: 1024000,
    availableBytes: 409600,
    swapUsedBytes: 15360
  });
  expect(
    parsePressure('some avg10=1.25 avg60=0.50 avg300=0.10 total=300\n')
  ).toEqual({ some: { avg10: 1.25, avg60: 0.5, avg300: 0.1, total: 300 } });
  expect(
    parseDiskIo(
      '8 0 sda 1 0 2 3 4 0 5 6 0 7 8\n7 0 loop0 1 0 2 3 4 0 5 6 0 7 8'
    )
  ).toEqual({
    sda: {
      reads: 1,
      readSectors: 2,
      writes: 4,
      writeSectors: 5,
      ioMillis: 7,
      weightedIoMillis: 8
    }
  });
});

it('summarizes CPU execution separately from IO wait and stolen time', () => {
  expect(
    resourceSummary([
      {
        cpuTicks: { total: 100, idle: 60, iowait: 5, steal: 2 },
        memory: { availableBytes: 400 }
      },
      {
        cpuTicks: { total: 200, idle: 100, iowait: 15, steal: 7 },
        memory: { availableBytes: 300 }
      }
    ])
  ).toMatchObject({
    cpuBusyPercent: 45,
    cpuIowaitPercent: 10,
    cpuStealPercent: 5,
    minimumAvailableMemoryBytes: 300
  });
  expect(resourceSummary([]).cpuBusyPercent).toBeNull();
  expect(
    resourceSummary([
      { cpuTicks: { total: 100, idle: 60, iowait: 5, steal: 2 } },
      { cpuTicks: { total: 200, idle: 100, iowait: 4, steal: 7 } }
    ]).cpuIowaitPercent
  ).toBeNull();
});

it.each([0, 7])(
  'preserves command exit code %s and records final samples on failure too',
  (code) => {
    const result = spawnSync(
      process.execPath,
      [
        runner,
        '--',
        process.execPath,
        '-e',
        'process.exit(Number(process.argv[1]))',
        String(code)
      ],
      {
        env: { ...process.env, PR_CI_PROFILE_DIR: directory },
        encoding: 'utf8'
      }
    );
    expect(result.status).toBe(code);
    const summary = JSON.parse(
      readFileSync(path.join(directory, 'runner-summary.json'), 'utf8')
    );
    expect(summary.sampleCount).toBeGreaterThanOrEqual(2);
    expect(summary.result.code).toBe(code);
    expect(existsSync(path.join(directory, 'runner-metadata.json'))).toBe(true);
    expect(
      readFileSync(path.join(directory, 'runner-samples.jsonl'), 'utf8')
        .trim()
        .split('\n')
    ).toHaveLength(summary.sampleCount);
  }
);

it('runs arguments literally and keeps command failure when profiling cannot write', () => {
  const blocked = path.join(directory, 'not-a-directory');
  writeFileSync(blocked, 'fixture');
  const result = spawnSync(
    process.execPath,
    [
      runner,
      '--',
      process.execPath,
      '-e',
      "process.exit(process.argv[1] === '$(exit 0)' ? 7 : 8)",
      '$(exit 0)'
    ],
    {
      env: { ...process.env, PR_CI_PROFILE_DIR: blocked },
      encoding: 'utf8'
    }
  );
  expect(result.status).toBe(7);
  expect(result.stderr).toContain('CI resource profile unavailable');
});

it('replaces stale resource samples when an output directory is reused', () => {
  writeFileSync(path.join(directory, 'runner-samples.jsonl'), 'stale\n');
  const result = spawnSync(
    process.execPath,
    [runner, '--', process.execPath, '-e', 'process.exit(0)'],
    {
      env: { ...process.env, PR_CI_PROFILE_DIR: directory },
      encoding: 'utf8'
    }
  );
  expect(result.status).toBe(0);
  const samples = readFileSync(
    path.join(directory, 'runner-samples.jsonl'),
    'utf8'
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const summary = JSON.parse(
    readFileSync(path.join(directory, 'runner-summary.json'), 'utf8')
  );
  expect(samples).toHaveLength(summary.sampleCount);
});

it('forwards cancellation and remains nonzero when the child exits cleanly after cleanup', async () => {
  const receipt = path.join(directory, 'terminated');
  // The grandchild must receive SIGTERM through the process group too.
  // All fixture data is passed as arguments; the JavaScript stays constant.
  const code = `
    const { spawn } = require('node:child_process');
    const worker = spawn(process.execPath, ['-e',
      "process.on('SIGTERM', () => { require('node:fs').writeFileSync(process.argv[1], 'cleaned'); process.exit(0); }); process.stdout.write('ready'); setInterval(() => {}, 1000);",
      process.argv[1]
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    process.on('SIGTERM', () => {});
    worker.once('close', () => process.exit(0));
    worker.stdout.once('data', () => process.stdout.write('ready'));
  `;
  const child = spawn(
    process.execPath,
    [runner, '--', process.execPath, '-e', code, receipt],
    {
      env: { ...process.env, PR_CI_PROFILE_DIR: directory },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  try {
    const exit = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', () =>
        reject(new Error('Profiler exited before child readiness'))
      );
    });
    child.kill('SIGTERM');
    expect(await exit).toBe(143);
    expect(readFileSync(receipt, 'utf8')).toBe('cleaned');
    expect(
      JSON.parse(
        readFileSync(path.join(directory, 'runner-summary.json'), 'utf8')
      ).result.interruptedBy
    ).toBe('SIGTERM');
    expect(
      JSON.parse(
        readFileSync(path.join(directory, 'runner-summary.json'), 'utf8')
      ).result.code
    ).toBe(0);
  } finally {
    child.kill('SIGKILL');
  }
});
