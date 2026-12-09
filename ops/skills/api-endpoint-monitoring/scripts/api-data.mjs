#!/usr/bin/env node
// Read-only access to the API endpoint monitoring data: the request records in
// the API's log group and the `6529/Api` `Latency` metric (see ../SKILL.md).
// It runs the AWS CLI, GitHub CLI and git with fixed argument lists and no
// shell, so no value is word-split or globbed, and it refuses any operation
// that is not in READ_ONLY. Option values must match VALUE_PATTERNS before
// anything runs, so none can add an option or name a file, and none that
// `callers` puts in a Logs Insights query can end a quoted string there. The
// AWS CLI reads the free-text Logs Insights query, metric queries and alarm
// names from temporary files. Node.js only; no dependencies.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const ENVIRONMENTS = Object.freeze({
  prod: { region: 'us-east-1', branch: 'main' },
  staging: { region: 'eu-west-1', branch: '1a-staging' }
});
const LOG_GROUP = '/aws/lambda/seizeAPI';
const NAMESPACE = '6529/Api';
const METRIC = 'Latency';
const REPOSITORY = '6529-Collections/6529seize-backend';
const ROWS_CAP = 10000;
const SEARCH_CAP = 500;
// CloudWatch can count a short batch of request records twice in the metric.
const REQUESTS_NOTE =
  "requests are the metric's sample count, which can run slightly high; count records with logs for an exact number";
// The route labels of requests without a route of their own (the same three
// as FALLBACK_LABELS in ops/monitoring/scripts/api-routes.mjs).
export const BUCKET_LABELS = Object.freeze([
  'OPTIONS (preflight)',
  '(rate limited)',
  '(unmatched)'
]);
const READ_ONLY = new Set([
  'aws sts get-caller-identity',
  'aws cloudformation describe-stacks',
  'aws logs start-query',
  'aws logs get-query-results',
  'aws cloudwatch list-metrics',
  'aws cloudwatch get-metric-data',
  'aws cloudwatch describe-alarms',
  'aws cloudwatch describe-alarm-history',
  'gh pr view',
  'gh run list',
  'gh run view',
  'git merge-base',
  'git cat-file',
  'git diff',
  'git archive',
  'git rev-parse',
  // Writes only into temporary directories that the helper creates and
  // removes: `routes --rev` unpacks a git archive of src/ with tar, and
  // withAwsInputFile writes values for the AWS CLI to read.
  'tar -x -C'
]);
// Every option value that reaches a command, an AWS request or a file path
// matches one of these, so none starts with "-" or leaves src/. Route labels
// and addresses hold no quote or backslash, so a Logs Insights query can
// carry them in a quoted string.
const VALUE_PATTERNS = Object.freeze({
  env: /^(?:prod|staging)$/,
  profile: /^[A-Za-z0-9][\w.@+-]{0,127}$/,
  pr: /^[1-9]\d{0,6}$/,
  commit: /^[0-9a-f]{7,40}$/i,
  rev: /^(?!.*\.\.)[A-Za-z0-9][\w./@{}^~-]{0,199}$/,
  file: /^(?!.*\.\.)src\/[\w./@-]+\.tsx?$/,
  route:
    /^(?:[A-Z]+ \/[^\s"'`\\]*|OPTIONS \(preflight\)|\(rate limited\)|\(unmatched\))$/,
  // An IPv4 or IPv6 address without a zone; recordIp also checks it with
  // net.isIP.
  ip: /^[\dA-Fa-f:.]{2,45}$/,
  by: /^(?:ip|user-agent|origin|referer|country|route|time)$/,
  // A name (Average, p99, p99.9, tm90) or a range (TM(10%:90%), PR(:500)).
  stat: /^(?:[A-Za-z]{1,11}(?:\d{1,3}(?:\.\d{1,6})?)?|[A-Z]{2}\([\d.%:]*\))$/,
  period: /^[1-9]\d{0,6}$/,
  top: /^[1-9]\d{0,4}$/,
  'min-requests': /^\d{1,9}$/,
  sort: /^(?:stat|requests|product)$/
});
const UNITS = Object.freeze({ m: 60e3, h: 3600e3, d: 86400e3 });
const DAY = UNITS.d;

const USAGE = `Usage: node ops/skills/api-endpoint-monitoring/scripts/api-data.mjs <command> [options]

Every AWS command needs --env prod|staging and --profile <AWS CLI profile>, and
first checks that the profile reaches that environment's API account.
Times: ISO 8601 with a zone (2026-12-07T10:00:00Z), "now", or an age such as
90m, 12h or 7d. A window is --since <age> or --start <time> [--end <time>].

  check                         Show the account and confirm the environment.
  logs <window> --query '<query>'
                                Run a Logs Insights query on ${LOG_GROUP}.
  callers <window> [--route <label>]... [--ip <address>] [--top 20]
          [--by ip|user-agent|origin|referer|country|route|time] [--period 300]
                                Requests per caller from the request records,
                                by source address (the default, or route with
                                --ip), another caller field, route, or time in
                                --period second bins. Distinct counts are
                                approximate when large.
  rank <window> [--stat p99] [--min-requests 1] [--sort stat|requests|product]
       [--top 50] [--route <label>]...
                                Requests, requests per minute and one statistic
                                per route over the whole window, from the
                                metric; product = requests x statistic / 1000.
  series <window> --route <label> [--stat p95] [--period 300]
                                One route over time, from the metric.
  compare --before <start>/<end> --after <start>/<end> [--stat p95]
          [--min-requests 100] [--route <label>]...
                                Every route in two windows, largest change first.
  alarms <window> [--all]       Alarm state changes: the API's alarms, or --all.
  deployed --pr <number> | --commit <sha>   (needs --env, not --profile)
                                The first successful "Deploy api to <env>" run
                                that contains the change.
  routes [--route <label>]... [--pr <number>] [--file <path>]... [--rev <commit>]
                                (needs neither --env nor --profile) Where each
                                route label is registered and handled, in this
                                checkout or at --rev; with --pr or --file, the
                                routes whose code loads a changed file.
Add --json for JSON instead of tab-separated rows. Values must be what they
name (a profile name, a PR number, a commit hash, a route label, a CloudWatch
statistic, a path under src/, an IP address); anything else is refused before
it runs.`;

class UsageError extends Error {}

class AwsError extends Error {
  constructor(operation, stderr) {
    super(`${operation} failed: ${stderr}`);
    this.stderr = stderr;
  }
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function note(message) {
  process.stderr.write(`# ${message}\n`);
}

// Checks for values whose characters alone do not make them valid.
const VALUE_CHECKS = Object.freeze({ ip: (value) => isIP(value) !== 0 });

/**
 * Refuses any option value that does not match its VALUE_PATTERNS entry or
 * fails its VALUE_CHECKS entry.
 */
export function validateOptions(options) {
  for (const [name, pattern] of Object.entries(VALUE_PATTERNS))
    for (const value of [options[name] ?? []].flat())
      if (!pattern.test(value) || VALUE_CHECKS[name]?.(value) === false)
        throw new UsageError(`Not a valid --${name}: ${JSON.stringify(value)}`);
}

// ------------------------------------------------------------ processes

function run(tool, args, { allowFailure = false, input, binary = false } = {}) {
  const operation = [tool, ...args.slice(0, tool === 'git' ? 1 : 2)].join(' ');
  if (!READ_ONLY.has(operation))
    throw new Error(`Refusing ${operation}: not a read-only operation`);
  const spawnOptions = {
    encoding: binary ? 'buffer' : 'utf8',
    env: { ...process.env, AWS_PAGER: '' },
    input,
    maxBuffer: 512 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
  };
  try {
    // Every value in args is a constant, command output, a temporary file's
    // URI, or an option value that validateOptions matched against
    // VALUE_PATTERNS (none starts with "-"), and no shell runs. Sonar's taint
    // analysis does not see validateOptions.
    return execFileSync(tool, args, spawnOptions); // NOSONAR(S8705)
  } catch (error) {
    if (allowFailure) return null;
    throw error;
  }
}

/** JSON.parse that also accepts raw control characters inside strings. */
export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(escapeControlCharacters(text));
  }
}

export function escapeControlCharacters(text) {
  let result = '';
  let inString = false;
  let escaped = false;
  for (const character of text) {
    const code = character.codePointAt(0);
    if (inString && !escaped && code < 0x20) {
      result += JSON.stringify(character).slice(1, -1);
      continue;
    }
    if (escaped) escaped = false;
    else if (inString && character === '\\') escaped = true;
    else if (character === '"') inString = !inString;
    result += character;
  }
  return result;
}

function aws(context, service, operation, args) {
  try {
    const output = run('aws', [
      service,
      operation,
      ...args,
      '--profile',
      context.profile,
      '--region',
      context.region,
      '--output',
      'json'
    ]);
    return output.trim() ? parseJson(output) : {};
  } catch (error) {
    const stderr = String(error.stderr ?? error.message).trim();
    if (
      /sso|token/i.test(stderr) &&
      /expired|invalid|refresh|login/i.test(stderr)
    )
      fail(
        `The AWS SSO session of profile "${context.profile}" has expired or is not signed in. Ask the user to run: aws sso login --profile ${context.profile}`,
        3
      );
    throw new AwsError(`aws ${service} ${operation}`, stderr);
  }
}

/**
 * Runs `use` with the file:// URI of a temporary file that holds `text`, for
 * AWS CLI values that are free text, come from AWS, or are too long for one
 * argument. The file is private to the user and removed afterwards.
 */
function withAwsInputFile(text, use) {
  const directory = mkdtempSync(path.join(tmpdir(), 'api-data-'));
  try {
    const file = path.join(directory, 'input');
    writeFileSync(file, text, { mode: 0o600 });
    return use(`file://${file}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- times

export function parseTime(text, now) {
  if (text === 'now') return now;
  const age = /^(\d+)([mhd])$/.exec(text);
  if (age) return now - Number(age[1]) * UNITS[age[2]];
  const time = Date.parse(text);
  if (Number.isNaN(time) || !/(Z|[+-]\d{2}:?\d{2})$/i.test(text))
    throw new UsageError(
      `Not a time: ${text}. Use ISO 8601 with a zone, "now", or an age such as 12h.`
    );
  return time;
}

function windowOf(options, now) {
  if (options.since && (options.start || options.end))
    throw new UsageError('Give --since or --start/--end, not both');
  if (options.since) return checked(parseTime(options.since, now), now, now);
  if (!options.start)
    throw new UsageError('Give a window: --since <age> or --start <time>');
  return checked(
    parseTime(options.start, now),
    options.end ? parseTime(options.end, now) : now,
    now
  );
}

function intervalOf(text, now, name) {
  const parts = (text ?? '').split('/');
  if (parts.length !== 2) throw new UsageError(`--${name} needs <start>/<end>`);
  return checked(parseTime(parts[0], now), parseTime(parts[1], now), now);
}

/** A window that ends after it starts, cut at now: there is no later data. */
function checked(start, end, now) {
  if (end > now) {
    note(`The window ends after now; it is cut to end at ${iso(now)}`);
    end = now;
  }
  if (start >= end) throw new UsageError('The window must end after it starts');
  return { start, end };
}

/**
 * CloudWatch keeps 1-minute data for 15 days, 5-minute data for 63 days and
 * hourly data for 455 days; a query's period must fit the oldest data it reads.
 */
export function granularity(start, now) {
  const age = now - start;
  if (age > 63 * DAY) return 3600;
  if (age > 15 * DAY) return 300;
  return 60;
}

/** The window cut to whole periods of the data it reads. */
export function metricWindow({ start, end }, now) {
  const step = granularity(start, now) * 1000;
  const aligned = {
    start: Math.floor(start / step) * step,
    end: Math.floor(end / step) * step
  };
  if (aligned.end <= aligned.start)
    throw new UsageError(`The window is shorter than ${step / 60e3} minute(s)`);
  return aligned;
}

/**
 * The window of a series. Periods of 1, 5, 10 and 30 s read the 1-second
 * data, kept for three hours, so their window starts on a whole period inside
 * those hours. Any other period must be a multiple of the oldest data's.
 */
export function seriesWindow(requested, period, now) {
  if ([1, 5, 10, 30].includes(period) && now - requested.start <= 3 * UNITS.h) {
    const step = period * 1000;
    const window = {
      start: Math.ceil(requested.start / step) * step,
      end: Math.floor(requested.end / step) * step
    };
    if (window.end <= window.start)
      throw new UsageError(`The window is shorter than ${period} seconds`);
    return window;
  }
  const window = metricWindow(requested, now);
  const step = granularity(window.start, now);
  if (period % step !== 0)
    throw new UsageError(
      `--period must be a multiple of ${step} seconds for this window (1, 5, 10 or 30 only within the last three hours)`
    );
  return window;
}

const iso = (time) => new Date(time).toISOString().replace('.000Z', 'Z');

// ---------------------------------------------------------------- output

function round(value) {
  return typeof value === 'number' ? Math.round(value * 10) / 10 : value;
}

function print(rows, columns, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  const cell = (value) =>
    String(round(value) ?? '').replaceAll(/[\t\r\n]+/g, ' ');
  const lines = [columns.join('\t')];
  for (const row of rows)
    lines.push(columns.map((key) => cell(row[key])).join('\t'));
  process.stdout.write(`${lines.join('\n')}\n`);
}

// --------------------------------------------------------------- account

function check(context) {
  const { Account: account } = aws(context, 'sts', 'get-caller-identity', []);
  const stack = `seize-monitoring-${context.env}-source`;
  try {
    aws(context, 'cloudformation', 'describe-stacks', [
      '--stack-name',
      stack,
      '--query',
      'Stacks[0].StackName'
    ]);
  } catch (error) {
    if (!/does not exist/.test(error.stderr ?? '')) throw error;
    fail(
      `Profile "${context.profile}" (account ${account}) is not the ${context.env} API account: it has no ${stack} stack in ${context.region}.`,
      4
    );
  }
  return account;
}

// ------------------------------------------------------------------ logs

async function logs(context, window, queryString) {
  // The query is free text, so it is never a command argument.
  const { queryId } = withAwsInputFile(queryString, (queryFile) =>
    aws(context, 'logs', 'start-query', [
      '--log-group-name',
      LOG_GROUP,
      '--start-time',
      String(Math.floor(window.start / 1000)),
      // Logs Insights includes the end second; stop before it, as the metric
      // does, so adjacent windows do not share a second.
      '--end-time',
      String(Math.ceil(window.end / 1000) - 1),
      '--query-string',
      queryFile
    ])
  );
  return queryResults(context, queryId, Date.now() + 20 * 60e3);
}

async function queryResults(context, queryId, deadline) {
  const result = aws(context, 'logs', 'get-query-results', [
    '--query-id',
    queryId
  ]);
  if (result.status === 'Complete') return result;
  if (!['Scheduled', 'Running'].includes(result.status))
    throw new Error(`Logs Insights query ${queryId} ended ${result.status}`);
  if (Date.now() > deadline)
    throw new Error(`Logs Insights query ${queryId} is still running`);
  await sleep(1500);
  return queryResults(context, queryId, deadline);
}

async function logsCommand(context, options, now) {
  const window = windowOf(options, now);
  if (!options.query?.trim()) throw new UsageError("Give --query '<query>'");
  note(`window ${iso(window.start)} to ${iso(window.end)}`);
  const result = await logs(context, window, options.query);
  const rows = result.results.map((fields) =>
    Object.fromEntries(
      fields
        .filter(({ field }) => field !== '@ptr')
        .map(({ field, value }) => [field, value])
    )
  );
  const stats = result.statistics ?? {};
  note(
    `${rows.length} rows; scanned ${((stats.bytesScanned ?? 0) / 1e6).toFixed(1)} MB, ${stats.recordsMatched ?? 0} of ${stats.recordsScanned ?? 0} records matched`
  );
  if (rows.length >= ROWS_CAP)
    note(
      `Logs Insights returns at most ${ROWS_CAP} rows, so rows are missing: narrow the query or split the window`
    );
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  print(rows, columns, options.json);
}

// --------------------------------------------------------------- callers

// What `callers --by` groups the request records by: a caller field of the
// record (references/data.md) or the route, and the column it becomes.
// --by time groups by --period instead.
const CALLER_GROUPS = Object.freeze({
  ip: { field: 'Ip', column: 'ip' },
  'user-agent': { field: 'UserAgent', column: 'user_agent' },
  origin: { field: 'Origin', column: 'origin' },
  referer: { field: 'Referer', column: 'referer' },
  country: { field: 'Country', column: 'country' },
  route: { field: 'Route', column: 'route' }
});
// The group of the records that have no value for the field.
export const NO_VALUE = '(none)';
const CALLER_TIMES = new Set(['time', 'first', 'last']);
const CALLER_NUMBERS = new Set([
  'requests',
  'ips',
  'user_agents',
  'routes',
  'authenticated',
  'rate_limited',
  'status_4xx',
  'status_5xx'
]);

/**
 * The values of --ip that a record can hold for that address: the address
 * as given and its canonical form, which is IPv4, IPv4-mapped IPv6 unwrapped
 * to IPv4 (as normalizeIp in the API's policies.ts does), or compressed
 * lowercase IPv6.
 */
export function recordIps(text) {
  const mapped = /^::ffff:([\d.]+)$/i.exec(text);
  const version = VALUE_PATTERNS.ip.test(text) ? isIP(text) : 0;
  if (!version) throw new UsageError(`Not a valid --ip: ${JSON.stringify(text)}`);
  let canonical = text;
  if (mapped && isIP(mapped[1]) === 4) canonical = mapped[1];
  else if (version === 6)
    canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  return [...new Set([canonical, text])];
}

function oneOf(field, values) {
  if (values.length === 0) return [];
  const quoted = values.map((value) => `"${value}"`);
  return values.length === 1
    ? [`${field} = ${quoted[0]}`]
    : [`${field} in [${quoted.join(', ')}]`];
}

/**
 * The Logs Insights query of `callers` and the columns it prints. Route
 * labels and addresses passed VALUE_PATTERNS, so none ends a quoted string.
 */
export function callersQuery({ routes = [], ips = [], by, top, period }) {
  const group = CALLER_GROUPS[by];
  const key = group?.column ?? 'time';
  const filters = [
    '_type = "6529.api.request.v1"',
    ...oneOf('Route', routes),
    ...oneOf('Ip', ips)
  ];
  const counts = [
    ['count(*)', 'requests'],
    ...(by === 'ip' || ips.length ? [] : [['count_distinct(Ip)', 'ips']]),
    ...(by === 'user-agent'
      ? []
      : [['count_distinct(UserAgent)', 'user_agents']]),
    ...(by === 'route' || routes.length === 1
      ? []
      : [['count_distinct(Route)', 'routes']]),
    ...(by === 'ip'
      ? [
          ['latest(UserAgent)', 'last_user_agent'],
          ['latest(Country)', 'country']
        ]
      : []),
    ['sum(Authenticated = "true")', 'authenticated'],
    ['sum(Status = 429)', 'rate_limited'],
    ['sum(StatusClass = "4xx")', 'status_4xx'],
    ['sum(StatusClass = "5xx")', 'status_5xx'],
    ...(group
      ? [
          ['min(@timestamp)', 'first'],
          ['max(@timestamp)', 'last']
        ]
      : [])
  ];
  const stats = counts
    .map(([expression, name]) => `${expression} as ${name}`)
    .join(', ');
  const lines = group
    ? [
        `fields coalesce(${group.field}, "${NO_VALUE}") as ${key}`,
        `stats ${stats} by ${key}`,
        'sort requests desc',
        `limit ${top}`
      ]
    : [
        `stats ${stats} by bin(${insightsBin(period)}) as time`,
        'sort time asc',
        `limit ${ROWS_CAP}`
      ];
  return {
    query: [`filter ${filters.join(' and ')}`, ...lines].join('\n| '),
    key,
    columns: [
      key,
      'requests',
      'per_min',
      ...(group ? ['share_pct'] : []),
      ...counts.slice(1).map(([, name]) => name)
    ]
  };
}

/**
 * The Logs Insights bin of --period seconds. Logs Insights takes at most 60 s,
 * 60 m or 24 h, so the period must divide a minute, an hour or a day; its
 * bins then start on whole periods of the UTC clock.
 */
export function insightsBin(period) {
  for (const [unit, seconds, most] of [
    ['s', 1, 60],
    ['m', 60, 60],
    ['h', 3600, 24]
  ]) {
    const count = period / seconds;
    if (Number.isInteger(count) && count <= most && most % count === 0)
      return `${count}${unit}`;
  }
  throw new UsageError(
    'With --by time, --period must divide a minute, an hour or a day, such as 60, 300, 3600 or 86400'
  );
}

/** Logs Insights writes times as "2026-12-08 10:00:00.000", in UTC. */
function insightsTime(value) {
  return /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? iso(Date.parse(`${value.replace(' ', 'T')}Z`))
    : value;
}

/** For --by time, a window of whole --period bins, so no bin is partial. */
function binnedWindow({ start, end }, period) {
  const step = period * 1000;
  const window = {
    start: Math.ceil(start / step) * step,
    end: Math.floor(end / step) * step
  };
  if (window.end <= window.start)
    throw new UsageError(`The window is shorter than one ${period} s bin`);
  if ((window.end - window.start) / step > ROWS_CAP)
    throw new UsageError(
      `More than ${ROWS_CAP} bins of ${period} s: give a larger --period`
    );
  return window;
}

async function callersCommand(context, options, now) {
  const by = options.by ?? (options.ip ? 'route' : 'ip');
  const period = Number(options.period ?? 300);
  const top = Number(options.top ?? 20);
  if (top > ROWS_CAP)
    throw new UsageError(
      `--top can be at most ${ROWS_CAP}, the most rows Logs Insights returns`
    );
  const ips = options.ip === undefined ? [] : recordIps(options.ip);
  const routes = options.route ?? [];
  const requested = windowOf(options, now);
  const window =
    by === 'time' ? binnedWindow(requested, period) : requested;
  const { query, key, columns } = callersQuery({
    routes,
    ips,
    by,
    top,
    period
  });
  const grouping = by === 'time' ? `${period} s bins` : key;
  note(
    `window ${iso(window.start)} to ${iso(window.end)}; requests by ${grouping}`
  );
  const result = await logs(context, window, query);
  const total = Number(result.statistics?.recordsMatched ?? 0);
  const minutes =
    by === 'time' ? period / 60 : (window.end - window.start) / 60e3;
  const rows = result.results.map((fields) => {
    const row = {};
    for (const { field, value } of fields) {
      if (field === '@ptr') continue;
      if (CALLER_TIMES.has(field)) row[field] = insightsTime(value);
      else if (CALLER_NUMBERS.has(field)) row[field] = Number(value);
      else row[field] = value;
    }
    row.per_min = row.requests / minutes;
    if (by !== 'time')
      row.share_pct = total > 0 ? (100 * row.requests) / total : undefined;
    return row;
  });
  note(
    `${rows.length} rows; ${total} matching requests; scanned ${((result.statistics?.bytesScanned ?? 0) / 1e6).toFixed(1)} MB`
  );
  if (by !== 'time' && rows.length >= top)
    note(`The ${top} groups with the most requests; --top shows more`);
  if (rows.some((row) => row[key] === NO_VALUE))
    note(
      `${NO_VALUE}: records without ${CALLER_GROUPS[by].field}, because the request had none or the record is older than the caller fields (references/data.md)`
    );
  print(rows, columns, options.json);
}

// ---------------------------------------------------------------- metric

function routesWithData(context, extra = []) {
  const { Metrics: metrics = [] } = aws(context, 'cloudwatch', 'list-metrics', [
    '--namespace',
    NAMESPACE,
    '--metric-name',
    METRIC,
    '--dimensions',
    `Name=Environment,Value=${context.env}`
  ]);
  const routes = metrics
    .map(({ Dimensions }) => Dimensions.find(({ Name }) => Name === 'Route'))
    .filter(Boolean)
    .map(({ Value }) => Value);
  return [...new Set([...routes, ...extra])].sort((left, right) =>
    left < right ? -1 : Number(left > right)
  );
}

/**
 * Values of `stats` for every route, one GetMetricData query per route and
 * statistic (no SEARCH, so no 500-series cap). Returns
 * Map<route, Map<stat, [{time, value}]>>.
 */
function metricValues(context, routes, stats, window, period) {
  const queries = routes.flatMap((route, routeIndex) =>
    stats.map((stat, statIndex) => ({
      Id: `r${routeIndex}s${statIndex}`,
      MetricStat: {
        Metric: {
          Namespace: NAMESPACE,
          MetricName: METRIC,
          Dimensions: [
            { Name: 'Environment', Value: context.env },
            { Name: 'Route', Value: route }
          ]
        },
        Period: period,
        Stat: stat
      },
      ReturnData: true
    }))
  );
  const values = new Map(routes.map((route) => [route, new Map()]));
  for (let offset = 0; offset < queries.length; offset += SEARCH_CAP) {
    const batch = queries.slice(offset, offset + SEARCH_CAP);
    // A batch of 500 queries is about 130 KB of JSON, over Linux's 128 KiB
    // limit for one argument, so it goes in a file.
    const response = withAwsInputFile(JSON.stringify(batch), (queriesFile) =>
      aws(context, 'cloudwatch', 'get-metric-data', [
        '--metric-data-queries',
        queriesFile,
        '--start-time',
        iso(window.start),
        '--end-time',
        iso(window.end),
        '--scan-by',
        'TimestampAscending'
      ])
    );
    for (const message of response.Messages ?? [])
      note(`CloudWatch: ${message.Value}`);
    const results = resultsById(response);
    for (const { Id } of batch) {
      const [, routeIndex, statIndex] = /^r(\d+)s(\d+)$/.exec(Id);
      const name = `${routes[routeIndex]} ${stats[statIndex]}`;
      values
        .get(routes[routeIndex])
        .set(stats[statIndex], completeSeries(results.get(Id) ?? [], name));
    }
  }
  return values;
}

function resultsById(response) {
  const results = new Map();
  for (const result of response.MetricDataResults ?? [])
    results.set(result.Id, [...(results.get(result.Id) ?? []), result]);
  return results;
}

/**
 * The points of one query. The AWS CLI fetches every page of a response and
 * returns one result per query and page, so the pages are joined; the last
 * one says whether the series is whole. Anything but Complete (PartialData,
 * InternalError, Forbidden, no result) stops the helper: CloudWatch does not
 * treat a series cut short as an error.
 */
function completeSeries(results, name) {
  for (const result of results)
    for (const message of result.Messages ?? [])
      note(`CloudWatch (${name}): ${message.Value}`);
  const status = results.at(-1)?.StatusCode ?? 'no result';
  if (status !== 'Complete')
    throw new Error(
      `CloudWatch returned ${status} for ${name}: the numbers are incomplete, so nothing is printed. Retry, or ask for less data (a shorter window, fewer routes or a larger --period).`
    );
  return results
    .flatMap((result) =>
      result.Timestamps.map((time, index) => ({
        time: Date.parse(time),
        value: result.Values[index]
      }))
    )
    .sort((left, right) => left.time - right.time);
}

/** Requests and the statistic per route over the whole window. */
function windowTotals(context, routes, stat, window) {
  const seconds = (window.end - window.start) / 1000;
  const values = metricValues(
    context,
    routes,
    [stat, 'SampleCount'],
    window,
    seconds
  );
  const totals = new Map();
  for (const [route, byStat] of values) {
    const requests = byStat.get('SampleCount')?.[0]?.value ?? 0;
    if (requests > 0)
      totals.set(route, { requests, value: byStat.get(stat)?.[0]?.value });
  }
  return totals;
}

/** A ranking by requests lists the buckets among the endpoints; say their share. */
function noteBuckets(totals) {
  let all = 0;
  for (const { requests } of totals.values()) all += requests;
  if (all === 0) return;
  const shares = BUCKET_LABELS.map(
    (label) =>
      `${label} ${((100 * (totals.get(label)?.requests ?? 0)) / all).toFixed(1)}%`
  );
  note(`buckets, not endpoints: ${shares.join(', ')} of ${all} requests`);
}

/** An empty window would print an empty table, which reads as "no change". */
function requireRequests(name, window, totals) {
  if (totals.size > 0) return;
  throw new Error(
    `No requests in the ${name} window (${iso(window.start)} to ${iso(window.end)}), so there is nothing to compare. The metric starts with each environment's first request record (ops/skills/api-endpoint-monitoring/references/data.md, "Where it is").`
  );
}

function minRequests(options, fallback) {
  return Number(options['min-requests'] ?? fallback);
}

function rankCommand(context, options, now) {
  const stat = options.stat ?? 'p99';
  const window = metricWindow(windowOf(options, now), now);
  const routes = routesWithData(context, options.route ?? []);
  note(
    `window ${iso(window.start)} to ${iso(window.end)}; ${routes.length} routes with data in the last two weeks`
  );
  note(REQUESTS_NOTE);
  const floor = minRequests(options, 1);
  const sortKey = options.sort ?? 'stat';
  const minutes = (window.end - window.start) / 60e3;
  const totals = windowTotals(context, routes, stat, window);
  if (sortKey === 'requests') noteBuckets(totals);
  const rows = [...totals]
    .filter(([, total]) => total.requests >= floor)
    .map(([route, { requests, value }]) => ({
      route,
      requests,
      per_min: requests / minutes,
      [stat]: value,
      product: value === undefined ? undefined : (requests * value) / 1000
    }))
    .sort(
      (left, right) =>
        (right[sortKey === 'stat' ? stat : sortKey] ?? -1) -
        (left[sortKey === 'stat' ? stat : sortKey] ?? -1)
    )
    .slice(0, Number(options.top ?? 50));
  print(rows, ['route', 'requests', 'per_min', stat, 'product'], options.json);
}

function seriesCommand(context, options, now) {
  const [route] = options.route ?? [];
  if (!route || options.route.length > 1)
    throw new UsageError('series needs exactly one --route');
  const stat = options.stat ?? 'p95';
  const period = Number(options.period ?? 300);
  const window = seriesWindow(windowOf(options, now), period, now);
  note(
    `${route}: ${iso(window.start)} to ${iso(window.end)}, ${period} s periods`
  );
  note(REQUESTS_NOTE);
  const byStat = metricValues(
    context,
    [route],
    [stat, 'SampleCount'],
    window,
    period
  ).get(route);
  const requests = new Map(
    (byStat.get('SampleCount') ?? []).map(({ time, value }) => [time, value])
  );
  const rows = (byStat.get(stat) ?? []).map(({ time, value }) => ({
    time: iso(time),
    requests: requests.get(time) ?? 0,
    [stat]: value
  }));
  print(rows, ['time', 'requests', stat], options.json);
}

function compareCommand(context, options, now) {
  const stat = options.stat ?? 'p95';
  const before = metricWindow(intervalOf(options.before, now, 'before'), now);
  const after = metricWindow(intervalOf(options.after, now, 'after'), now);
  const lengths = [before.end - before.start, after.end - after.start];
  if (Math.abs(lengths[0] - lengths[1]) > 60e3)
    note('The windows differ in length: compare requests per hour, not totals');
  const routes = routesWithData(context, options.route ?? []);
  note(
    `before ${iso(before.start)} to ${iso(before.end)}; after ${iso(after.start)} to ${iso(after.end)}; ${stat}`
  );
  note(REQUESTS_NOTE);
  const floor = minRequests(options, 100);
  const first = windowTotals(context, routes, stat, before);
  const second = windowTotals(context, routes, stat, after);
  requireRequests('before', before, first);
  requireRequests('after', after, second);
  const rows = routes
    .filter((route) => first.has(route) && second.has(route))
    .map((route) => ({ route, a: first.get(route), b: second.get(route) }))
    .filter(({ a, b }) => a.requests >= floor && b.requests >= floor)
    .map(({ route, a, b }) => ({
      route,
      requests_before: a.requests,
      requests_after: b.requests,
      [`${stat}_before`]: a.value,
      [`${stat}_after`]: b.value,
      change_ms: b.value - a.value,
      change_pct:
        a.value > 0 ? ((b.value - a.value) / a.value) * 100 : undefined
    }))
    .sort((left, right) => (right.change_pct ?? -1) - (left.change_pct ?? -1));
  const skipped = routes.filter(
    (route) => first.has(route) !== second.has(route)
  ).length;
  if (skipped)
    note(`${skipped} routes had requests in only one window and are left out`);
  print(
    rows,
    [
      'route',
      'requests_before',
      'requests_after',
      `${stat}_before`,
      `${stat}_after`,
      'change_ms',
      'change_pct'
    ],
    options.json
  );
}

// ---------------------------------------------------------------- alarms

function routeOfAlarm(alarm) {
  const dimensions = [
    ...(alarm.Dimensions ?? []),
    ...(alarm.Metrics ?? []).flatMap(
      ({ MetricStat }) => MetricStat?.Metric?.Dimensions ?? []
    )
  ];
  if (dimensions.some(({ Value }) => Value === 'seizeAPI'))
    return '(whole API)';
  return dimensions.find(({ Name }) => Name === 'Route')?.Value ?? '';
}

function alarmsCommand(context, options, now) {
  const window = windowOf(options, now);
  const prefixes = [
    `seize-monitoring-${context.env}-api-`,
    `seize-monitoring-${context.env}-seizeAPI-`
  ];
  const { AlarmHistoryItems: items = [] } = aws(
    context,
    'cloudwatch',
    'describe-alarm-history',
    [
      '--history-item-type',
      'StateUpdate',
      '--alarm-types',
      'MetricAlarm',
      'CompositeAlarm',
      '--start-date',
      iso(window.start),
      '--end-date',
      iso(window.end)
    ]
  );
  const relevant = items.filter(
    ({ AlarmName }) =>
      options.all || prefixes.some((prefix) => AlarmName.startsWith(prefix))
  );
  const names = [...new Set(relevant.map(({ AlarmName }) => AlarmName))];
  const alarms = new Map();
  for (let offset = 0; offset < names.length; offset += 100) {
    // Alarm names come from AWS and could start with "-", so they go in a
    // file rather than in arguments.
    const input = JSON.stringify({
      AlarmNames: names.slice(offset, offset + 100),
      AlarmTypes: ['MetricAlarm', 'CompositeAlarm']
    });
    const { MetricAlarms = [], CompositeAlarms = [] } = withAwsInputFile(
      input,
      (inputFile) =>
        aws(context, 'cloudwatch', 'describe-alarms', [
          '--cli-input-json',
          inputFile
        ])
    );
    for (const alarm of [...MetricAlarms, ...CompositeAlarms])
      alarms.set(alarm.AlarmName, alarm);
  }
  const scope = options.all ? '' : ` of ${prefixes.join('* and ')}*`;
  note(
    `${iso(window.start)} to ${iso(window.end)}: ${relevant.length} state changes${scope}`
  );
  const rows = relevant
    .map((item) => {
      const data = parseJson(item.HistoryData ?? '{}');
      const alarm = alarms.get(item.AlarmName);
      return {
        time: iso(Math.floor(Date.parse(item.Timestamp) / 1000) * 1000),
        alarm: item.AlarmName,
        from: data.oldState?.stateValue,
        to: data.newState?.stateValue,
        route: alarm ? routeOfAlarm(alarm) : '(alarm no longer exists)',
        reason: data.newState?.stateReason
      };
    })
    .sort((left, right) => (left.time < right.time ? -1 : 1));
  print(rows, ['time', 'alarm', 'from', 'to', 'route', 'reason'], options.json);
}

// -------------------------------------------------------------- deployed

function gh(args) {
  return parseJson(run('gh', args));
}

function changeToFind(options, environment) {
  if (options.commit) return { commit: options.commit, label: options.commit };
  if (!options.pr)
    throw new UsageError('deployed needs --pr <number> or --commit <sha>');
  const pr = gh([
    'pr',
    'view',
    options.pr,
    '--repo',
    REPOSITORY,
    '--json',
    'number,title,mergedAt,mergeCommit,headRefOid,baseRefName'
  ]);
  if (environment === 'prod' && !pr.mergeCommit)
    fail(`PR #${pr.number} is not merged, so it is not in prod`, 5);
  // Prod deploys main, which holds the merge commit. Staging deploys
  // 1a-staging, into which branches are merged directly.
  const commit = environment === 'prod' ? pr.mergeCommit.oid : pr.headRefOid;
  return {
    commit,
    label: `PR #${pr.number} "${pr.title}" (${environment === 'prod' ? 'merge' : 'head'} commit ${commit.slice(0, 9)})`
  };
}

function deployStepEnd(runId) {
  const { jobs = [] } = gh([
    'run',
    'view',
    String(runId),
    '--repo',
    REPOSITORY,
    '--json',
    'jobs'
  ]);
  const step = jobs
    .flatMap(({ steps = [] }) => steps)
    .find(({ name }) => name === 'Deploy API');
  return step?.completedAt;
}

function deployedCommand(options) {
  const environment = options.env;
  const { commit, label } = changeToFind(options, environment);
  if (
    run('git', ['cat-file', '-e', `${commit}^{commit}`], {
      allowFailure: true
    }) === null
  )
    fail(
      `Commit ${commit} is not in this clone. Run: git fetch origin ${ENVIRONMENTS[environment].branch}`,
      5
    );
  const runs = gh([
    'run',
    'list',
    '--repo',
    REPOSITORY,
    '--workflow',
    'deploy.yml',
    '--branch',
    ENVIRONMENTS[environment].branch,
    '--status',
    'success',
    '--limit',
    '400',
    '--json',
    'databaseId,displayTitle,headSha,createdAt,url'
  ])
    .filter(
      ({ displayTitle }) => displayTitle === `Deploy api to ${environment}`
    )
    .sort((left, right) => (left.createdAt < right.createdAt ? -1 : 1));
  const contains = (sha) => {
    if (
      run('git', ['cat-file', '-e', `${sha}^{commit}`], {
        allowFailure: true
      }) === null
    )
      return false;
    return (
      run('git', ['merge-base', '--is-ancestor', commit, sha], {
        allowFailure: true
      }) !== null
    );
  };
  const index = runs.findIndex(({ headSha }) => contains(headSha));
  if (index < 0) {
    note(
      `${label}: no successful "Deploy api to ${environment}" run among the last ${runs.length} contains it (fetch origin ${ENVIRONMENTS[environment].branch} if runs are newer than this clone)`
    );
    process.exitCode = 6;
    return;
  }
  const found = runs[index];
  const previous = runs[index - 1];
  print(
    [
      {
        change: label,
        environment,
        deployed_at: deployStepEnd(found.databaseId) ?? found.createdAt,
        run: found.url,
        deployed_commit: found.headSha.slice(0, 9),
        previous_api_deploy_at: previous
          ? (deployStepEnd(previous.databaseId) ?? previous.createdAt)
          : ''
      }
    ],
    [
      'change',
      'environment',
      'deployed_at',
      'run',
      'deployed_commit',
      'previous_api_deploy_at'
    ],
    options.json
  );
}

// ---------------------------------------------------------------- routes

const CHECKOUT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..'
);
const ROUTE_SCAN = new URL(
  '../../../monitoring/scripts/api-routes.mjs',
  import.meta.url
);
const GENERATED_ROUTES =
  'src/api-serverless/src/generated/routes/openapi-generated.routes.ts';
const ENTRY_POINTS = [
  'src/api-serverless/src/app.ts',
  'src/api-serverless/src/handler.ts'
];

async function loadRouteScan() {
  try {
    const { scanApiRoutes } = await import(ROUTE_SCAN);
    return {
      scanApiRoutes,
      typescript: createRequire(ROUTE_SCAN)('typescript')
    };
  } catch (error) {
    if (!['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code))
      throw error;
    fail(
      'The route scan needs the ops/monitoring dependencies. Install them with: cd ops/monitoring && ../../bin/6529 ci',
      2
    );
  }
}

/** A module specifier as the repo-relative .ts file it loads, if it is one. */
export function resolveModule(fromFile, specifier, exists) {
  let base;
  if (specifier.startsWith('@/api/'))
    base = path.posix.join('src/api-serverless/src', specifier.slice(6));
  else if (specifier.startsWith('@/'))
    base = path.posix.join('src', specifier.slice(2));
  else if (specifier.startsWith('.'))
    base = path.posix.join(path.posix.dirname(fromFile), specifier);
  else return undefined;
  base = base.replace(/\.js$/, '');
  return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((candidate) =>
    exists(candidate)
  );
}

function sourceFiles(root, directory, files = []) {
  for (const entry of readdirSync(path.join(root, directory), {
    withFileTypes: true
  })) {
    const file = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') sourceFiles(root, file, files);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
      files.push(file);
  }
  return files;
}

/** Map<file, Set<files that import it>> over src/. */
function importersOf(root, files, typescript) {
  const known = new Set(files);
  const importers = new Map();
  for (const file of files) {
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const { fileName } of typescript.preProcessFile(text, true, true)
      .importedFiles) {
      const target = resolveModule(file, fileName, (candidate) =>
        known.has(candidate)
      );
      if (!target || target === file) continue;
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
    }
  }
  return importers;
}

/**
 * The generated router registers each operation as
 * `res.send(await handleX(req))` with handleX imported from its module, so a
 * generated route's handler module is the module of the function it awaits.
 */
function generatedHandlers(root, known) {
  const lines = readFileSync(path.join(root, GENERATED_ROUTES), 'utf8').split(
    '\n'
  );
  const modules = new Map();
  for (const line of lines) {
    const match = /^import \{([^}]*)\} from '(@\/api\/[^']+)';$/.exec(line);
    if (!match) continue;
    const file = resolveModule(GENERATED_ROUTES, match[2], (candidate) =>
      known.has(candidate)
    );
    for (const name of match[1].split(',').map((part) => part.trim()))
      if (name) modules.set(name, file);
  }
  return (registrationLine) => {
    for (let index = registrationLine; index < lines.length; index++) {
      if (index > registrationLine && lines[index].startsWith('router.'))
        return undefined;
      const call = /await (\w+)\(/.exec(lines[index]);
      if (call) return modules.get(call[1]);
    }
    return undefined;
  };
}

function changedFiles(options) {
  const files = new Set(options.file ?? []);
  if (!options.pr)
    return { files: [...files], label: `${files.size} given files` };
  const pr = gh([
    'pr',
    'view',
    options.pr,
    '--repo',
    REPOSITORY,
    '--json',
    'number,title,files,changedFiles,mergeCommit'
  ]);
  let listed = pr.files.map(({ path: file }) => file);
  if (listed.length < pr.changedFiles) {
    // GitHub lists at most 100 files; the merge commit's diff has them all.
    const merge = pr.mergeCommit?.oid;
    if (
      !merge ||
      run('git', ['cat-file', '-e', `${merge}^{commit}`], {
        allowFailure: true
      }) === null
    )
      fail(
        `GitHub lists ${listed.length} of the PR's ${pr.changedFiles} files. Fetch the branch that holds its merge commit (git fetch origin main), or pass the files with --file.`,
        5
      );
    listed = run('git', ['diff', '--name-only', `${merge}^1`, merge])
      .split('\n')
      .filter(Boolean);
  }
  for (const file of listed) files.add(file);
  return { files: [...files], label: `PR #${pr.number} "${pr.title}"` };
}

/** Import distance from `source` to each file that loads it, stopping at `stops`. */
function importDistances(source, importers, stops) {
  const depth = new Map([[source, 0]]);
  const queue = [source];
  // The array iterator also visits the files pushed while it runs.
  for (const file of queue) {
    if (stops.has(file)) continue;
    for (const importer of importers.get(file) ?? []) {
      if (depth.has(importer)) continue;
      depth.set(importer, depth.get(file) + 1);
      queue.push(importer);
    }
  }
  return depth;
}

/**
 * The routes each changed file reaches through imports, nearest first: depth
 * 0 when the changed file registers or handles the route, n when the route's
 * file loads it through n imports. A router file ends the walk, because what
 * imports a router only mounts it; a generated route counts through its
 * handler module only, because the generated router imports every handler.
 * `routes` must be every scanned route, so that every router ends the walk;
 * `wanted` labels, if any, filter only the returned rows. `entry` lists the
 * changed files that the API entry point loads without a router: they can
 * affect every request. `reaching` lists the changed files that reach any
 * route, and `total` counts the routes reached.
 */
export function reachedRoutes(routes, changed, importers, wanted = []) {
  const routers = new Set(routes.map(({ file }) => file));
  const reached = new Map();
  const entry = [];
  const reaching = [];
  for (const source of changed) {
    const depth = importDistances(source, importers, routers);
    if (ENTRY_POINTS.some((file) => depth.has(file))) entry.push(source);
    const hits = routes.filter((route) =>
      depth.has(route.handler ?? route.file)
    );
    if (hits.length) reaching.push(source);
    for (const route of hits) {
      const distance = depth.get(route.handler ?? route.file);
      if (distance < (reached.get(route)?.depth ?? Infinity))
        reached.set(route, { depth: distance, via: source });
    }
  }
  const rows = [...reached]
    .filter(([route]) => !wanted.length || wanted.includes(route.label))
    .map(([route, { depth, via }]) => ({ ...route, depth, via }))
    .sort(
      (left, right) =>
        left.depth - right.depth || compareText(left.label, right.label)
    );
  return { rows, entry, reaching, total: reached.size };
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Runs `scan(root, description)` on this checkout, or on src/ at `rev`. */
async function withSourceTree(rev, scan) {
  if (!rev) {
    const head = run('git', ['rev-parse', '--short=9', 'HEAD'], {
      allowFailure: true
    })?.trim();
    return scan(
      CHECKOUT,
      `this checkout (HEAD ${head ?? 'unknown'} and any uncommitted changes)`
    );
  }
  const commit = run(
    'git',
    ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`],
    {
      allowFailure: true
    }
  )?.trim();
  if (!commit)
    fail(
      `${rev} is not a commit in this clone. Fetch it first (git fetch origin main).`,
      5
    );
  const root = mkdtempSync(path.join(tmpdir(), 'api-routes-'));
  try {
    const archive = run('git', ['archive', '--format=tar', commit, 'src'], {
      binary: true
    });
    run('tar', ['-x', '-C', root], { input: archive });
    return await scan(root, `${rev} (${commit.slice(0, 9)})`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function routesCommand(options) {
  const { scanApiRoutes, typescript } = await loadRouteScan();
  await withSourceTree(options.rev, (root, tree) => {
    const files = sourceFiles(root, 'src');
    const known = new Set(files);
    const handlerOf = generatedHandlers(root, known);
    const routes = scanApiRoutes({ root }).routes.map((route) => ({
      ...route,
      handler:
        route.file === GENERATED_ROUTES ? handlerOf(route.line) : undefined
    }));
    note(`Route labels of ${tree}`);
    const wanted = options.route ?? [];
    const unknown = wanted.filter(
      (label) => !routes.some((route) => route.label === label)
    );
    if (unknown.length)
      note(
        `Not a route label there: ${unknown.join(', ')} (labels differ between commits)`
      );
    const selected = wanted.length
      ? routes.filter((route) => wanted.includes(route.label))
      : routes;
    const columns = ['label', 'file', 'line', 'handler'];
    if (!options.pr && !options.file?.length) {
      print(selected, columns, options.json);
      return;
    }
    const { files: listed, label } = changedFiles(options);
    // Tests and files outside src/ are not API runtime code.
    const other = listed.filter(
      (file) => !file.startsWith('src/') || /\.test\.tsx?$/.test(file)
    );
    const changed = listed.filter((file) => !other.includes(file));
    const { rows, entry, reaching, total } = reachedRoutes(
      routes,
      changed,
      importersOf(root, files, typescript),
      wanted
    );
    const missing = changed.filter(
      (file) => !existsSync(path.join(root, file))
    );
    const quiet = changed.filter(
      (file) =>
        !reaching.includes(file) &&
        !entry.includes(file) &&
        !missing.includes(file)
    );
    note(
      `${label}: ${changed.length} changed source files reach ${total} routes`
    );
    if (wanted.length)
      note(`${rows.length} of those routes have a given --route label`);
    if (entry.length)
      note(
        `The API entry point loads these without a router, so they can affect every request: ${entry.join(', ')}`
      );
    if (missing.length)
      note(
        `Not in that tree (deleted, renamed, not merged there, or mistyped): ${missing.join(', ')}`
      );
    if (quiet.length)
      note(`No route or entry point loads: ${quiet.join(', ')}`);
    if (other.length)
      note(`Tests and files outside src/, left out: ${other.join(', ')}`);
    print(rows, ['label', 'depth', 'via', ...columns.slice(1)], options.json);
  });
}

// ------------------------------------------------------------------ main

const OPTIONS = {
  env: { type: 'string' },
  profile: { type: 'string' },
  since: { type: 'string' },
  start: { type: 'string' },
  end: { type: 'string' },
  query: { type: 'string' },
  stat: { type: 'string' },
  period: { type: 'string' },
  route: { type: 'string', multiple: true },
  ip: { type: 'string' },
  by: { type: 'string' },
  before: { type: 'string' },
  after: { type: 'string' },
  'min-requests': { type: 'string' },
  sort: { type: 'string' },
  top: { type: 'string' },
  all: { type: 'boolean' },
  pr: { type: 'string' },
  commit: { type: 'string' },
  file: { type: 'string', multiple: true },
  rev: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean' }
};

const AWS_COMMANDS = {
  check: (context, options) =>
    print(
      [
        {
          environment: context.env,
          account: context.account,
          region: context.region,
          profile: context.profile
        }
      ],
      ['environment', 'account', 'region', 'profile'],
      options.json
    ),
  logs: logsCommand,
  callers: callersCommand,
  rank: rankCommand,
  series: seriesCommand,
  compare: compareCommand,
  alarms: alarmsCommand
};

async function main() {
  const { values: options, positionals } = parseArgs({
    options: OPTIONS,
    allowPositionals: true
  });
  const [command] = positionals;
  if (options.help || !command) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  validateOptions(options);
  if (command === 'routes') {
    await routesCommand(options);
    return;
  }
  if (!options.env) throw new UsageError('Give --env prod or --env staging');
  if (command === 'deployed') {
    deployedCommand(options);
    return;
  }
  const handler = AWS_COMMANDS[command];
  if (!handler) throw new UsageError(`Unknown command: ${command}`);
  if (!options.profile)
    throw new UsageError(
      'Give --profile <AWS CLI profile>; `aws configure list-profiles` lists them'
    );
  const context = {
    env: options.env,
    profile: options.profile,
    region: ENVIRONMENTS[options.env].region
  };
  context.account = check(context);
  note(
    `${context.env}: account ${context.account}, ${context.region}, profile ${context.profile}`
  );
  await handler(context, options, Math.floor(Date.now() / 1000) * 1000);
}

const invoked = process.argv[1] && realpathSync(process.argv[1]);
if (invoked === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    if (error instanceof UsageError || error.code?.startsWith('ERR_PARSE_ARGS'))
      fail(`${error.message}\n\n${USAGE}`, 2);
    fail(error.message ?? String(error));
  }
}
