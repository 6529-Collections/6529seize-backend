// The API endpoint monitoring skill's helper
// (ops/skills/api-endpoint-monitoring/scripts/api-data.mjs) reads this
// package's route scan and the generated API router. These tests fail when
// either changes in a way the helper no longer reads, and pin the helper's
// refusal of option values that could add a command option or name a file,
// and how it hands values to the AWS CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FALLBACK_LABELS, scanApiRoutes } from './api-routes.mjs';
import {
  BUCKET_LABELS,
  NO_VALUE,
  callersQuery,
  insightsBin,
  reachedRoutes,
  recordIps,
  resolveModule,
  seriesWindow,
  validateOptions
} from '../../skills/api-endpoint-monitoring/scripts/api-data.mjs';

const helper = fileURLToPath(
  new URL(
    '../../skills/api-endpoint-monitoring/scripts/api-data.mjs',
    import.meta.url
  )
);
const checkout = fileURLToPath(new URL('../../..', import.meta.url));
const GENERATED =
  'src/api-serverless/src/generated/routes/openapi-generated.routes.ts';

function runHelper(...args) {
  return spawnSync(process.execPath, [helper, ...args], { encoding: 'utf8' });
}

function routes(...args) {
  const result = runHelper('routes', '--json', ...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// A stand-in for the AWS CLI. It records each call's arguments and the
// content of every file:// value, and answers just enough for the helper.
const FAKE_AWS = String.raw`
const { appendFileSync, readFileSync } = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const files = Object.fromEntries(
  args
    .filter((arg) => arg.startsWith('file://'))
    .map((arg) => [arg, readFileSync(arg.slice('file://'.length), 'utf8')])
);
appendFileSync(
  path.join(__dirname, 'calls.jsonl'),
  JSON.stringify({ args, files }) + '\n'
);
const input = (option) => files[args[args.indexOf(option) + 1]];
const route = (index) => 'GET /api/fixture/' + index + '/:id/with/a/long/route/template';
const alarmNames = ['seize-monitoring-staging-api-fixture', '-starts-with-a-dash'];
const answers = {
  'sts get-caller-identity': () => ({ Account: '000000000000' }),
  'cloudformation describe-stacks': () => 'seize-monitoring-staging-source',
  // 700 routes, or the labels in FAKE_ROUTES (a JSON array).
  'cloudwatch list-metrics': () => ({
    Metrics: (process.env.FAKE_ROUTES
      ? JSON.parse(process.env.FAKE_ROUTES)
      : Array.from({ length: 700 }, (_, index) => route(index))
    ).map((Value) => ({
      Dimensions: [
        { Name: 'Environment', Value: 'staging' },
        { Name: 'Route', Value }
      ]
    }))
  }),
  // One point per period for every query: SampleCount 5, any other
  // statistic 100 plus the period's index. FAKE_METRIC_MODE "pages" answers
  // like the CLI after fetching two pages (each query in two results),
  // "partial" marks the first query PartialData, "missing" leaves out the
  // last query's result. A request inside FAKE_METRIC_EMPTY ("<start>/<end>")
  // gets no points.
  'cloudwatch get-metric-data': () => {
    const mode = process.env.FAKE_METRIC_MODE;
    const queries = JSON.parse(input('--metric-data-queries'));
    const start = Date.parse(args[args.indexOf('--start-time') + 1]);
    const end = Date.parse(args[args.indexOf('--end-time') + 1]);
    const [emptyFrom, emptyTo] = (process.env.FAKE_METRIC_EMPTY ?? '/')
      .split('/')
      .map(Date.parse);
    const empty = start >= emptyFrom && end <= emptyTo;
    const pages = [[], []];
    queries.forEach(({ Id, MetricStat: { Period, Stat } }, index) => {
      const points = [];
      for (let time = start; !empty && time < end; time += Period * 1000)
        points.push([
          new Date(time).toISOString(),
          Stat === 'SampleCount' ? 5 : 100 + points.length
        ]);
      const result = (slice, StatusCode) => ({
        Id,
        Timestamps: slice.map(([time]) => time),
        Values: slice.map(([, value]) => value),
        StatusCode
      });
      if (mode === 'missing' && index === queries.length - 1) return;
      if (mode === 'pages') {
        const half = Math.ceil(points.length / 2);
        pages[0].push(result(points.slice(0, half), 'PartialData'));
        pages[1].push(result(points.slice(half), 'Complete'));
      } else
        pages[0].push(
          result(
            points,
            mode === 'partial' && index === 0 ? 'PartialData' : 'Complete'
          )
        );
    });
    return { MetricDataResults: pages.flat(), Messages: [] };
  },
  'cloudwatch describe-alarm-history': () => ({
    AlarmHistoryItems: alarmNames.map((AlarmName) => ({
      AlarmName,
      Timestamp: '2026-12-07T10:00:00.000Z',
      HistoryData: JSON.stringify({
        oldState: { stateValue: 'OK' },
        newState: { stateValue: 'ALARM', stateReason: 'fixture' }
      })
    }))
  }),
  'cloudwatch describe-alarms': () => ({
    MetricAlarms: JSON.parse(input('--cli-input-json')).AlarmNames.map(
      (AlarmName) => ({
        AlarmName,
        Dimensions: [{ Name: 'Route', Value: route(0) }]
      })
    )
  }),
  'logs start-query': () => ({ queryId: 'fixture' }),
  // The rows and statistics in FAKE_LOGS_RESULTS and FAKE_LOGS_STATISTICS.
  'logs get-query-results': () => ({
    status: 'Complete',
    results: JSON.parse(process.env.FAKE_LOGS_RESULTS ?? '[]'),
    statistics: JSON.parse(process.env.FAKE_LOGS_STATISTICS ?? '{}')
  })
};
process.stdout.write(JSON.stringify(answers[args.slice(0, 2).join(' ')]()));
`;

/** Puts the stand-in `aws` first on PATH for this test's helper runs. */
function fakeAws(t, extraEnv = {}) {
  const bin = mkdtempSync(path.join(tmpdir(), 'fake-aws-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(path.join(bin, 'aws'), `#!${process.execPath}\n${FAKE_AWS}`, {
    mode: 0o755
  });
  const env = {
    ...process.env,
    ...extraEnv,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`
  };
  return { bin, env };
}

test('long, free-text and AWS-supplied values reach the AWS CLI in files', (t) => {
  const { bin, env } = fakeAws(t);
  const query =
    'filter Route = "GET /api/waves/:id" | stats count(*) as requests';
  const outputs = [
    ['rank', '--since', '1h', '--stat', 'TM(10%:90%)'],
    ['logs', '--since', '1h', '--query', query],
    ['alarms', '--since', '1h', '--all']
  ].map((args) => {
    const result = spawnSync(
      process.execPath,
      [helper, ...args, '--env', 'staging', '--profile', 'fixture', '--json'],
      { encoding: 'utf8', env }
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  });
  const calls = readFileSync(path.join(bin, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const named = (operation) =>
    calls.filter(({ args }) => args[1] === operation);
  // Linux refuses a single argument over 128 KiB (E2BIG).
  const longest = Math.max(
    ...calls.flatMap(({ args }) => args.map((arg) => Buffer.byteLength(arg)))
  );
  assert.ok(longest < 1024, `an argument of ${longest} bytes`);
  assert.deepEqual(
    named('get-metric-data').map(
      ({ files }) => JSON.parse(Object.values(files)[0]).length
    ),
    [500, 500, 400]
  );
  const [start] = named('start-query');
  assert.deepEqual(Object.values(start.files), [query]);
  assert.ok(!start.args.some((arg) => arg.includes('stats count')));
  const [describe] = named('describe-alarms');
  assert.ok(!describe.args.some((arg) => arg.startsWith('-starts')));
  assert.deepEqual(
    outputs[2].map(({ alarm, route }) => [alarm, route]),
    [
      [
        'seize-monitoring-staging-api-fixture',
        'GET /api/fixture/0/:id/with/a/long/route/template'
      ],
      [
        '-starts-with-a-dash',
        'GET /api/fixture/0/:id/with/a/long/route/template'
      ]
    ]
  );
});

test('metric pages are joined, and a result short of Complete prints nothing', (t) => {
  const route = 'GET /api/fixture/0/:id/with/a/long/route/template';
  const run = (mode, ...args) =>
    spawnSync(
      process.execPath,
      [helper, ...args, '--env', 'staging', '--profile', 'fixture', '--json'],
      { encoding: 'utf8', env: fakeAws(t, { FAKE_METRIC_MODE: mode }).env }
    );
  // Twelve 5-minute periods, the first six in one page and the rest in the
  // next: every period comes back, in order.
  const series = run(
    'pages',
    'series',
    '--route',
    route,
    '--since',
    '1h',
    '--period',
    '300'
  );
  assert.equal(series.status, 0, series.stderr);
  assert.deepEqual(
    JSON.parse(series.stdout).map(({ requests, p95 }) => [requests, p95]),
    Array.from({ length: 12 }, (_, index) => [5, 100 + index])
  );
  for (const [mode, reason] of [
    ['partial', /returned PartialData for /],
    ['missing', /returned no result for /]
  ]) {
    const rank = run(mode, 'rank', '--since', '1h');
    assert.equal(rank.status, 1, `${mode}: ${rank.stderr}`);
    assert.equal(rank.stdout, '', mode);
    assert.match(rank.stderr, reason);
    assert.match(rank.stderr, /nothing is printed/);
  }
});

test('compare stops on a window without requests, and a ranking by requests gives the buckets their share', (t) => {
  const run = (extraEnv, ...args) =>
    spawnSync(
      process.execPath,
      [helper, ...args, '--env', 'staging', '--profile', 'fixture', '--json'],
      { encoding: 'utf8', env: fakeAws(t, extraEnv).env }
    );
  const ago = (minutes) => new Date(Date.now() - minutes * 60e3).toISOString();
  // --route adds a route to the ones the metric lists; it does not filter them.
  const older = ['--route', 'GET /api/older/:id'];
  for (const [name, empty, extra] of [
    ['before', `${ago(240)}/${ago(90)}`, []],
    ['after', `${ago(70)}/${ago(-5)}`, older]
  ]) {
    const compare = run(
      { FAKE_METRIC_EMPTY: empty },
      'compare',
      '--before',
      '3h/2h',
      '--after',
      '1h/now',
      ...extra
    );
    assert.equal(compare.status, 1, `${name}: ${compare.stderr}`);
    assert.equal(compare.stdout, '', name);
    assert.match(
      compare.stderr,
      new RegExp(
        `No requests in the ${name} window \\(\\S+Z to \\S+Z\\), so there is nothing to compare\\.`
      )
    );
  }
  assert.deepEqual(BUCKET_LABELS, FALLBACK_LABELS);
  const routes = JSON.stringify([
    'GET /api/fixture/0/:id/with/a/long/route/template',
    ...BUCKET_LABELS
  ]);
  // Every route answers 5 requests, so each label has a quarter.
  const byRequests = run(
    { FAKE_ROUTES: routes },
    'rank',
    '--since',
    '1h',
    '--sort',
    'requests'
  );
  assert.equal(byRequests.status, 0, byRequests.stderr);
  assert.match(
    byRequests.stderr,
    /# buckets, not endpoints: OPTIONS \(preflight\) 25\.0%, \(rate limited\) 25\.0%, \(unmatched\) 25\.0% of 20 requests\n/
  );
  assert.equal(JSON.parse(byRequests.stdout).length, 4);
  // With an older route added, the buckets still rank among the endpoints.
  const withOlder = run(
    { FAKE_ROUTES: routes },
    'rank',
    '--since',
    '1h',
    '--sort',
    'requests',
    ...older
  );
  assert.equal(withOlder.status, 0, withOlder.stderr);
  assert.match(
    withOlder.stderr,
    /# buckets, not endpoints: OPTIONS \(preflight\) 20\.0%, \(rate limited\) 20\.0%, \(unmatched\) 20\.0% of 25 requests\n/
  );
  assert.equal(JSON.parse(withOlder.stdout).length, 5);
  const byLatency = run({ FAKE_ROUTES: routes }, 'rank', '--since', '1h');
  assert.equal(byLatency.status, 0, byLatency.stderr);
  assert.doesNotMatch(byLatency.stderr, /buckets/);
});

test('the helper lists the scanned routes and a handler module for each generated one', () => {
  const rows = routes();
  assert.deepEqual(
    rows.map(({ label }) => label),
    scanApiRoutes().routes.map(({ label }) => label)
  );
  const generated = rows.filter(({ file }) => file === GENERATED);
  assert.ok(generated.length > 0, 'no generated routes found');
  for (const { label, handler } of generated) {
    assert.ok(handler, `${label}: no handler module found`);
    assert.ok(existsSync(path.join(checkout, handler)), `${label}: ${handler}`);
  }
});

test('a changed handler module reaches its generated route at depth 0', () => {
  const { label, handler } = routes().find((row) => row.handler);
  const rows = routes('--file', handler);
  assert.ok(
    rows.some(
      (row) => row.label === label && row.depth === 0 && row.via === handler
    ),
    `${handler} does not reach ${label}`
  );
});

test('a --route filter does not let the walk climb through other routers', () => {
  const entryPoints = [
    'src/api-serverless/src/app.ts',
    'src/api-serverless/src/handler.ts'
  ];
  const all = routes();
  const { file: router } = all.find(
    ({ file }) => file !== GENERATED && !entryPoints.includes(file)
  );
  const { label: elsewhere } = all.find(({ file }) => file !== router);
  for (const filter of [[], ['--route', elsewhere]]) {
    const result = runHelper('routes', '--json', '--file', router, ...filter);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /entry point loads/, filter.join(' '));
  }
});

test('resolveModule follows the API path aliases and relative imports', () => {
  const files = new Set([
    'src/api-serverless/src/waves/waves.routes.ts',
    'src/api-serverless/src/waves/waves.api.service.ts',
    'src/helpers/index.ts'
  ]);
  const exists = (file) => files.has(file);
  assert.equal(
    resolveModule('src/a.ts', '@/api/waves/waves.routes', exists),
    'src/api-serverless/src/waves/waves.routes.ts'
  );
  assert.equal(
    resolveModule('src/a.ts', '@/helpers', exists),
    'src/helpers/index.ts'
  );
  assert.equal(
    resolveModule(
      'src/api-serverless/src/waves/waves.routes.ts',
      './waves.api.service.js',
      exists
    ),
    'src/api-serverless/src/waves/waves.api.service.ts'
  );
  assert.equal(resolveModule('src/a.ts', 'express', exists), undefined);
  assert.equal(resolveModule('src/a.ts', './missing', exists), undefined);
});

test('reachedRoutes stops at router files and reports what the entry point loads', () => {
  const app = 'src/api-serverless/src/app.ts';
  const router = 'src/api-serverless/src/a.routes.ts';
  const handlers = 'src/api-serverless/src/g.handlers.ts';
  const routeList = [
    { label: 'GET /api/a', file: router, line: 1 },
    { label: 'GET /api/g', file: GENERATED, line: 2, handler: handlers }
  ];
  const importers = new Map([
    ['src/shared.ts', new Set([router, handlers])],
    [router, new Set([app])],
    [handlers, new Set([GENERATED])],
    [GENERATED, new Set([app])],
    ['src/startup.ts', new Set([app])]
  ]);
  const { rows, entry, reaching, total } = reachedRoutes(
    routeList,
    ['src/shared.ts', 'src/startup.ts'],
    importers
  );
  assert.deepEqual(
    rows.map(({ label, depth, via }) => [label, depth, via]),
    [
      ['GET /api/a', 1, 'src/shared.ts'],
      ['GET /api/g', 1, 'src/shared.ts']
    ]
  );
  assert.deepEqual(entry, ['src/startup.ts']);
  assert.deepEqual(reaching, ['src/shared.ts']);
  assert.equal(total, 2);
});

test('a --route filter narrows the rows but every router still ends the walk', () => {
  const app = 'src/api-serverless/src/app.ts';
  const routerA = 'src/api-serverless/src/a.routes.ts';
  const routerB = 'src/api-serverless/src/b.routes.ts';
  const routeList = [
    { label: 'GET /api/a', file: routerA, line: 1 },
    { label: 'GET /api/b', file: routerB, line: 1 }
  ];
  // helper.ts is loaded by router B only; util.ts reaches B through it.
  const importers = new Map([
    ['src/util.ts', new Set(['src/helper.ts'])],
    ['src/helper.ts', new Set([routerB])],
    [routerA, new Set([app])],
    [routerB, new Set([app])]
  ]);
  const changed = ['src/helper.ts', 'src/util.ts'];
  const all = reachedRoutes(routeList, changed, importers);
  assert.deepEqual(
    all.rows.map(({ label, depth, via }) => [label, depth, via]),
    [['GET /api/b', 1, 'src/helper.ts']]
  );
  const filtered = reachedRoutes(routeList, changed, importers, ['GET /api/a']);
  assert.deepEqual(filtered.rows, []);
  for (const result of [all, filtered]) {
    assert.deepEqual(result.entry, []);
    assert.deepEqual(result.reaching, changed);
    assert.equal(result.total, 1);
  }
});

test('series windows: 1 to 30 s periods inside three hours, whole minutes beyond', () => {
  const now = Date.parse('2026-12-07T14:48:20Z');
  const since = (hours) => ({ start: now - hours * 3600e3, end: now });
  const recent = seriesWindow(since(3), 30, now);
  assert.ok(recent.start >= now - 3 * 3600e3, 'starts inside three hours');
  assert.equal(recent.start % 30e3, 0);
  assert.equal(recent.end, Date.parse('2026-12-07T14:48:00Z'));
  assert.throws(() => seriesWindow(since(4), 30, now), /multiple of 60/);
  assert.deepEqual(seriesWindow(since(4), 300, now), {
    start: Date.parse('2026-12-07T10:48:00Z'),
    end: Date.parse('2026-12-07T14:48:00Z')
  });
  assert.throws(() => seriesWindow(since(24 * 20), 60, now), /multiple of 300/);
});

test('every route label passes the helper value check', () => {
  assert.doesNotThrow(() =>
    validateOptions({
      route: [...scanApiRoutes().labels, ...FALLBACK_LABELS]
    })
  );
});

test('the helper refuses values that could add an option or name a file', () => {
  for (const [name, value] of [
    ['env', 'constructor'],
    ['profile', '--debug'],
    ['profile', 'a b'],
    ['pr', '1 --web'],
    ['pr', '-1'],
    ['commit', '--all'],
    ['rev', '--output=x'],
    ['rev', 'main..HEAD'],
    ['file', '../src/a.ts'],
    ['file', 'src/../../a.ts'],
    ['route', '--debug'],
    ['route', 'GET /api/a" | fields @message'],
    ['route', "GET /api/a'"],
    ['route', 'GET /api/a\\'],
    ['ip', '300.1.1.1'],
    ['ip', '192.0.2.10 --debug'],
    ['ip', '-1'],
    ['ip', 'fe80::1%en0'],
    ['by', 'wallet'],
    ['stat', 'p99 --debug'],
    ['period', '-60'],
    ['top', '0'],
    ['sort', 'latency']
  ])
    assert.throws(
      () => validateOptions({ [name]: value }),
      /Not a valid/,
      `--${name} ${value}`
    );
  for (const stat of ['p99', 'p99.9', 'SampleCount', 'tm90', 'PR(:500)'])
    assert.doesNotThrow(() => validateOptions({ stat }), stat);
  assert.doesNotThrow(() =>
    validateOptions({
      env: 'prod',
      profile: 'staging-sso',
      pr: '2786',
      commit: '88e6cf6cf',
      rev: 'origin/1a-staging',
      file: ['src/api-serverless/src/app.ts'],
      route: ['GET /api/waves/:id', '(unmatched)'],
      ip: ['192.0.2.10', '2001:DB8::10', '::ffff:192.0.2.10'],
      by: 'user-agent',
      stat: 'TM(10%:90%)',
      period: '300',
      top: '20',
      'min-requests': '0',
      sort: 'product'
    })
  );
  const result = runHelper('deployed', '--env', 'prod', '--pr', '1 --web');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Not a valid --pr/);
});

test('callers queries hold only checked values, and the addresses a record can hold', () => {
  assert.deepEqual(recordIps('192.0.2.10'), ['192.0.2.10']);
  assert.deepEqual(recordIps('2001:db8::10'), ['2001:db8::10']);
  assert.deepEqual(recordIps('2001:DB8:0:0:0:0:0:10'), [
    '2001:db8::10',
    '2001:DB8:0:0:0:0:0:10'
  ]);
  assert.deepEqual(recordIps('::ffff:192.0.2.10'), [
    '192.0.2.10',
    '::ffff:192.0.2.10'
  ]);
  for (const text of ['300.1.1.1', 'fe80::1%en0', '192.0.2.10" or Ip != "'])
    assert.throws(() => recordIps(text), /Not a valid --ip/, text);
  assert.deepEqual(
    [1, 60, 300, 1800, 7200, 86400].map(insightsBin),
    ['1s', '60s', '5m', '30m', '2h', '24h']
  );
  for (const period of [45, 5400, 172800])
    assert.throws(() => insightsBin(period), /must divide/, String(period));
  const counts =
    'sum(Authenticated = "true") as authenticated, sum(Status = 429) as rate_limited, sum(StatusClass = "4xx") as status_4xx, sum(StatusClass = "5xx") as status_5xx';
  assert.deepEqual(
    callersQuery({
      routes: ['GET /api/waves/:id'],
      by: 'user-agent',
      top: 5,
      period: 300
    }),
    {
      query: [
        'filter _type = "6529.api.request.v1" and Route = "GET /api/waves/:id"',
        `fields coalesce(UserAgent, "${NO_VALUE}") as user_agent`,
        `stats count(*) as requests, count_distinct(Ip) as ips, ${counts}, min(@timestamp) as first, max(@timestamp) as last by user_agent`,
        'sort requests desc',
        'limit 5'
      ].join('\n| '),
      key: 'user_agent',
      columns: [
        'user_agent',
        'requests',
        'per_min',
        'share_pct',
        'ips',
        'authenticated',
        'rate_limited',
        'status_4xx',
        'status_5xx',
        'first',
        'last'
      ]
    }
  );
  const byRoute = callersQuery({
    ips: recordIps('2001:DB8::10'),
    by: 'route',
    top: 20,
    period: 300
  });
  assert.equal(
    byRoute.query.split('\n')[0],
    'filter _type = "6529.api.request.v1" and Ip in ["2001:db8::10", "2001:DB8::10"]'
  );
  assert.doesNotMatch(byRoute.query, /count_distinct\((Ip|Route)\)/);
  const byIp = callersQuery({ by: 'ip', top: 20, period: 300 });
  assert.match(
    byIp.query,
    /latest\(UserAgent\) as last_user_agent, latest\(Country\) as country/
  );
  assert.deepEqual(
    callersQuery({
      routes: ['GET /api/a', '(rate limited)'],
      by: 'time',
      top: 20,
      period: 300
    }).query,
    [
      'filter _type = "6529.api.request.v1" and Route in ["GET /api/a", "(rate limited)"]',
      `stats count(*) as requests, count_distinct(Ip) as ips, count_distinct(UserAgent) as user_agents, count_distinct(Route) as routes, ${counts} by bin(5m) as time`,
      'sort time asc',
      'limit 10000'
    ].join('\n| ')
  );
});

test('callers sends its query in a file and reads the counts back as numbers', (t) => {
  const row = (key, requests) => [
    { field: 'user_agent', value: key },
    { field: 'requests', value: String(requests) },
    { field: 'ips', value: '2' },
    { field: 'authenticated', value: '1' },
    { field: 'rate_limited', value: '0' },
    { field: 'status_4xx', value: '1' },
    { field: 'status_5xx', value: '0' },
    { field: 'first', value: '2026-12-08 10:00:00.000' },
    { field: 'last', value: '2026-12-08 10:30:00.250' },
    { field: '@ptr', value: 'fixture' }
  ];
  const { bin, env } = fakeAws(t, {
    FAKE_LOGS_RESULTS: JSON.stringify([
      row('ExampleAgent/1.0', 6),
      row(NO_VALUE, 4)
    ]),
    FAKE_LOGS_STATISTICS: JSON.stringify({
      recordsMatched: 10.0,
      bytesScanned: 1e6
    })
  });
  const callers = (...args) =>
    spawnSync(
      process.execPath,
      [
        helper,
        'callers',
        '--since',
        '1h',
        ...args,
        '--env',
        'staging',
        '--profile',
        'fixture',
        '--json'
      ],
      { encoding: 'utf8', env }
    );
  const calls = () =>
    existsSync(path.join(bin, 'calls.jsonl'))
      ? readFileSync(path.join(bin, 'calls.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  // A value that is not an address is refused before any AWS call.
  const refused = callers('--ip', '192.0.2.300');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /Not a valid --ip/);
  assert.deepEqual(calls(), []);
  const result = callers(
    '--route',
    'GET /api/waves/:id',
    '--by',
    'user-agent',
    '--top',
    '5'
  );
  assert.equal(result.status, 0, result.stderr);
  const [start] = calls().filter(({ args }) => args[1] === 'start-query');
  assert.deepEqual(Object.values(start.files), [
    callersQuery({
      routes: ['GET /api/waves/:id'],
      by: 'user-agent',
      top: 5,
      period: 300
    }).query
  ]);
  assert.ok(!start.args.some((arg) => arg.includes('Route')));
  assert.deepEqual(JSON.parse(result.stdout), [
    {
      user_agent: 'ExampleAgent/1.0',
      requests: 6,
      ips: 2,
      authenticated: 1,
      rate_limited: 0,
      status_4xx: 1,
      status_5xx: 0,
      first: '2026-12-08T10:00:00Z',
      last: '2026-12-08T10:30:00.250Z',
      per_min: 0.1,
      share_pct: 60
    },
    {
      user_agent: NO_VALUE,
      requests: 4,
      ips: 2,
      authenticated: 1,
      rate_limited: 0,
      status_4xx: 1,
      status_5xx: 0,
      first: '2026-12-08T10:00:00Z',
      last: '2026-12-08T10:30:00.250Z',
      per_min: 4 / 60,
      share_pct: 40
    }
  ]);
  assert.match(result.stderr, /# 2 rows; 10 matching requests/);
  assert.match(result.stderr, /# \(none\): records without UserAgent/);
});
