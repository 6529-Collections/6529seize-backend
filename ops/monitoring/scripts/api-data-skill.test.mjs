// The API endpoint monitoring skill's helper
// (ops/skills/api-endpoint-monitoring/scripts/api-data.mjs) reads this
// package's route scan and the generated API router. These tests fail when
// either changes in a way the helper no longer reads, and pin the helper's
// refusal of option values that could add a command option or name a file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FALLBACK_LABELS, scanApiRoutes } from './api-routes.mjs';
import {
  reachedRoutes,
  resolveModule,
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
  const { rows, entry } = reachedRoutes(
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
});

test('every route label passes the helper value check', () => {
  validateOptions({
    route: [...scanApiRoutes().labels, ...FALLBACK_LABELS]
  });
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
  validateOptions({
    env: 'prod',
    profile: 'staging-sso',
    pr: '2786',
    commit: '88e6cf6cf',
    rev: 'origin/1a-staging',
    file: ['src/api-serverless/src/app.ts'],
    route: ['GET /api/waves/:id', '(unmatched)'],
    stat: 'TM(10%:90%)',
    period: '300',
    top: '20',
    'min-requests': '0',
    sort: 'product'
  });
  const result = runHelper('deployed', '--env', 'prod', '--pr', '1 --web');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Not a valid --pr/);
});
