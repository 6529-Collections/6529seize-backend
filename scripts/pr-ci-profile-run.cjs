const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function readOptional(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function parseCpu(text) {
  const line = text?.split('\n').find((row) => row.startsWith('cpu '));
  if (!line) return null;
  // guest/guest_nice are already included in user/nice, so exclude them.
  const values = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (values.length !== 8 || !values.every(Number.isFinite)) return null;
  return {
    total: values.reduce((sum, value) => sum + value, 0),
    idle: values[3],
    iowait: values[4],
    steal: values[7]
  };
}

function parseMemory(text) {
  if (!text) return null;
  const values = Object.fromEntries(
    [...text.matchAll(/^(\w+):\s+(\d+) kB$/gm)].map((match) => [
      match[1],
      Number(match[2]) * 1024
    ])
  );
  return {
    totalBytes: values.MemTotal ?? null,
    availableBytes: values.MemAvailable ?? null,
    swapUsedBytes:
      values.SwapTotal === undefined || values.SwapFree === undefined
        ? null
        : values.SwapTotal - values.SwapFree
  };
}

function parsePressure(text) {
  if (!text) return null;
  return Object.fromEntries(
    text
      .trim()
      .split('\n')
      .map((line) => {
        const [kind, ...fields] = line.split(/\s+/);
        return [
          kind,
          Object.fromEntries(
            fields.map((field) => {
              const [key, value] = field.split('=');
              return [key, Number(value)];
            })
          )
        ];
      })
  );
}

function parseDiskIo(text) {
  if (!text) return null;
  // Keep devices separate: whole disks and their partitions must not be summed.
  return Object.fromEntries(
    text
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(
        (fields) => fields.length >= 14 && !/^(loop|ram)\d/.test(fields[2])
      )
      .map((fields) => [
        fields[2],
        {
          reads: Number(fields[3]),
          readSectors: Number(fields[5]),
          writes: Number(fields[7]),
          writeSectors: Number(fields[9]),
          ioMillis: Number(fields[12]),
          weightedIoMillis: Number(fields[13])
        }
      ])
  );
}

function resourceSample() {
  return {
    sampledAt: new Date().toISOString(),
    cpuTicks: parseCpu(readOptional('/proc/stat')),
    memory: parseMemory(readOptional('/proc/meminfo')),
    diskIo: parseDiskIo(readOptional('/proc/diskstats')),
    pressure: Object.fromEntries(
      ['cpu', 'memory', 'io'].map((kind) => [
        kind,
        parsePressure(readOptional(`/proc/pressure/${kind}`))
      ])
    )
  };
}

function resourceSummary(samples) {
  const first = samples.find((sample) => sample.cpuTicks)?.cpuTicks;
  const last = samples.at(-1)?.cpuTicks;
  const ticks = first && last ? last.total - first.total : 0;
  const idle = ticks > 0 ? last.idle - first.idle : -1;
  const iowait = ticks > 0 ? last.iowait - first.iowait : -1;
  const steal = ticks > 0 ? last.steal - first.steal : -1;
  // Linux can report decreasing iowait counters. Keep raw samples, but do not
  // publish misleading negative or >100% derived utilization in that case.
  const valid =
    ticks > 0 &&
    Math.min(idle, iowait, steal) >= 0 &&
    idle + iowait + steal <= ticks;
  const available = samples
    .map((sample) => sample.memory?.availableBytes)
    .filter(Number.isFinite);
  return {
    schemaVersion: 1,
    sampleCount: samples.length,
    cpuBusyPercent: valid
      ? (100 * (ticks - idle - iowait - steal)) / ticks
      : null,
    cpuIowaitPercent: valid ? (100 * iowait) / ticks : null,
    cpuStealPercent: valid ? (100 * steal) / ticks : null,
    minimumAvailableMemoryBytes: available.length
      ? Math.min(...available)
      : null
  };
}

async function profileCommand(
  command,
  args,
  { directory = process.env.PR_CI_PROFILE_DIR, intervalMs = 5000 } = {}
) {
  const samples = [];
  let warned = false;
  function write(name, value, append = false) {
    if (!directory) return;
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, name),
        `${JSON.stringify(value)}\n`,
        { flag: append ? 'a' : 'w' }
      );
    } catch (error) {
      if (!warned)
        process.stderr.write(
          `CI resource profile unavailable (${error.code ?? 'unknown'}).\n`
        );
      warned = true;
    }
  }
  function sample() {
    if (!directory) return;
    const current = resourceSample();
    samples.push(current);
    write('runner-samples.jsonl', current, samples.length > 1);
  }
  write('runner-metadata.json', {
    schemaVersion: 1,
    platform: process.platform,
    architecture: process.arch,
    cpuModels: [...new Set(os.cpus().map((cpu) => cpu.model))],
    cpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    cpuQuota: readOptional('/sys/fs/cgroup/cpu.max')?.trim() ?? null,
    memoryLimit: readOptional('/sys/fs/cgroup/memory.max')?.trim() ?? null,
    intervalMs
  });
  sample();
  const timer = setInterval(sample, intervalMs);
  timer.unref();
  const grouped = process.platform !== 'win32';
  const child = spawn(command, args, { stdio: 'inherit', detached: grouped });
  let interruptedBy = null;
  const handlers = ['SIGINT', 'SIGTERM'].map((signal) => {
    const handler = () => {
      interruptedBy ??= signal;
      try {
        if (child.pid) process.kill(grouped ? -child.pid : child.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) =>
        resolve({ code, signal, interruptedBy })
      );
    });
    return result;
  } finally {
    clearInterval(timer);
    for (const [signal, handler] of handlers)
      process.removeListener(signal, handler);
    sample();
    write('runner-summary.json', {
      ...resourceSummary(samples),
      result: result ?? { code: null, signal: null }
    });
  }
}

module.exports = {
  parseCpu,
  parseMemory,
  parsePressure,
  parseDiskIo,
  resourceSummary,
  profileCommand
};

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  const command = args.shift();
  if (!command) {
    process.stderr.write('Expected a command after --.\n');
    process.exitCode = 2;
  } else {
    profileCommand(command, args)
      .then(({ code, signal, interruptedBy }) => {
        const termination = interruptedBy ?? signal;
        process.exitCode = termination
          ? 128 + (os.constants.signals[termination] ?? 1)
          : code;
      })
      .catch((error) => {
        process.stderr.write(
          `CI command could not start (${error.code ?? 'unknown'}).\n`
        );
        process.exitCode = 127;
      });
  }
}
