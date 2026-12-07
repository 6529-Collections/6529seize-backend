import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_SOURCE,
  FALLBACK_LABELS,
  compareCodeUnits,
  formatFinding,
  scanApiRoutes
} from './api-routes.mjs';

const script = fileURLToPath(new URL('./api-routes.mjs', import.meta.url));
const ASYNC_ROUTER = 'export function asyncRouter(): any { return {}; }\n';

function fixture(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), 'api-routes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries({
    'async.router.ts': ASYNC_ROUTER,
    ...files
  })) {
    const file = path.join(root, API_SOURCE, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return root;
}

const reasons = (findings) =>
  findings.map(({ file, reason }) => `${path.posix.basename(file)}: ${reason}`);

test('labels join every mount path as written from the root router down', (t) => {
  const root = fixture(t, {
    'app.ts': `
      import express from 'express';
      import { asyncRouter } from './async.router';
      import identities from './identities/identities.routes';
      import { delegationsRouter } from '@/api/delegations/delegations.routes';
      import oracle from './oracle';

      const BASE_PATH = '/api';
      const app = express();
      const rootRouter = asyncRouter();
      const apiRouter = asyncRouter();

      app.disable('x-powered-by');
      app.get('env');
      rootRouter.get('', handler);
      apiRouter.get('', handler);
      apiRouter.get('//double//slashes//', handler).post('/chained', handler);
      apiRouter.param('id', handler);
      apiRouter.use('/identities', identities);
      apiRouter.use(\`/delegations\`, delegationsRouter);
      rootRouter.use('/oracle', oracle);
      app.use(BASE_PATH, apiRouter);
      app.use(rootRouter);

      function scoped(apiRouter: { get(path: string): void }) {
        apiRouter.get('/shadowed');
      }
      function handler() {}
    `,
    'identities/identities.routes.ts': `
      import { asyncRouter } from '@/api/async.router';
      const router = asyncRouter();
      const ID = '/:id';
      router.get('/:identity_key', handler);
      router.put(ID + '/mute/', handler);
      router.delete(\`\${ID}/mute\`, handler);
      router.patch((ID), handler);
      export default router;
      function handler() {}
    `,
    'identities/identities.routes.test.ts': `
      import { asyncRouter } from '../async.router';
      const testOnly = asyncRouter();
      testOnly.get('/test-only', () => {});
    `,
    'delegations/delegations.routes.ts': `
      import * as routing from '../async.router';
      export const delegationsRouter = routing.asyncRouter();
      delegationsRouter.get('/', handler);
      delegationsRouter.get('/:wallet?', handler);
      function handler() {}
    `,
    'oracle/index.ts': `export { default } from './oracle.routes';\n`,
    'oracle/oracle.routes.ts': `
      import { asyncRouter } from '../async.router';
      const oracleRouter = asyncRouter();
      oracleRouter.get('/nfts/:contract?/:id?', () => {});
      export { oracleRouter as default };
    `,
    'route-templates.ts': `
      import { asyncRouter } from './async.router';
      export const ignored = [asyncRouter()];
    `
  });

  const scan = scanApiRoutes({ root });

  assert.deepEqual(scan.labels, [
    'DELETE /api/identities/:id/mute',
    'GET /',
    'GET /api',
    'GET /api/delegations',
    'GET /api/delegations/:wallet?',
    'GET /api/double/slashes',
    'GET /api/identities/:identity_key',
    'GET /oracle/nfts/:contract?/:id?',
    'PATCH /api/identities/:id',
    'POST /api/chained',
    'PUT /api/identities/:id/mute'
  ]);
  assert.deepEqual(scan.unresolved, []);
  assert.deepEqual(scan.excluded, []);
  assert.deepEqual(
    scan.routes.find(
      (route) => route.label === 'GET /api/identities/:identity_key'
    ),
    {
      label: 'GET /api/identities/:identity_key',
      file: `${API_SOURCE}/identities/identities.routes.ts`,
      line: 5
    }
  );
});

test('non-string paths, app routes and routers mounted twice get no template label', (t) => {
  const root = fixture(t, {
    'app.ts': `
      import express from 'express';
      import { asyncRouter } from './async.router';
      import shared from './shared.routes';
      const app = express();
      const apiRouter = asyncRouter();
      app.all('/api*', requireLogin);
      apiRouter.get(['/notifications', '/v2/notifications'], handler);
      apiRouter.get(/^\\/regex$/, handler);
      apiRouter.get('/kept', handler);
      apiRouter.use('/a', shared);
      apiRouter.use('/b', shared);
      app.use('/api', apiRouter);
      function requireLogin() {}
      function handler() {}
    `,
    'shared.routes.ts': `
      import { asyncRouter } from './async.router';
      const shared = asyncRouter();
      const inner = asyncRouter();
      shared.get('/ping', () => {});
      inner.get('/deep', () => {});
      shared.use('/inner', inner);
      export default shared;
    `
  });

  const scan = scanApiRoutes({ root });

  assert.deepEqual(scan.labels, ['GET /api/kept']);
  assert.deepEqual(reasons(scan.excluded), [
    'app.ts: registered on the Express app: no template label',
    'app.ts: route path is not a string (array or RegExp): no template label',
    'app.ts: route path is not a string (array or RegExp): no template label',
    'shared.routes.ts: router shared is mounted in more than one place: no template label'
  ]);
  assert.equal(scan.unresolved.length, 1);
  assert.match(
    scan.unresolved[0].reason,
    /^ancestor router shared \(.*shared\.routes\.ts:3\) is mounted in more than one place; the contract does not define this case$/
  );
});

test('registrations the scan cannot resolve exactly are reported, never guessed', (t) => {
  const root = fixture(t, {
    'app.ts': `
      import express from 'express';
      import { asyncRouter } from './async.router';
      import * as things from './things.routes';
      import lonely from './lonely.routes';
      const app = express();
      const apiRouter = asyncRouter();
      app.use('/api', apiRouter);
      apiRouter.use('/things', things.default);
      function register(path: string) {
        apiRouter.get(path, handler);
      }
      let dynamic = '/dynamic';
      apiRouter.get(dynamic, handler);
      apiRouter.all('/everything', handler);
      apiRouter.route('/chain');
      apiRouter.use(prefix(), lonely);
      configure(apiRouter);
      apiRouter.get('relative', handler);
      export const made = [asyncRouter()];
      function prefix() { return '/lonely'; }
      function configure(router: unknown) {}
      function handler() {}
    `,
    'things.routes.ts': `
      import { asyncRouter } from './async.router';
      const things = asyncRouter();
      things.get('/thing', () => {});
      export default things;
    `,
    'lonely.routes.ts': `
      import { asyncRouter } from './async.router';
      const lonely = asyncRouter();
      lonely.get('/one', () => {});
      export default lonely;
    `,
    'orphan.routes.ts': `
      import { asyncRouter } from './async.router';
      const orphan = asyncRouter();
      orphan.post('/nowhere', () => {});
    `
  });

  const scan = scanApiRoutes({ root });

  assert.deepEqual(scan.labels, []);
  assert.deepEqual(scan.excluded, []);
  const found = scan.unresolved.map(formatFinding);
  const expected = [
    /^src\/api-serverless\/src\/app\.ts:9: namespace import of router module src\/api-serverless\/src\/things\.routes\.ts$/,
    /^src\/api-serverless\/src\/app\.ts:11: route path is not a string constant the scan can resolve$/,
    /^src\/api-serverless\/src\/app\.ts:14: route path is not a string constant the scan can resolve$/,
    /^src\/api-serverless\/src\/app\.ts:15: all\(\) registration: the label contract covers only GET, POST, PUT, PATCH and DELETE$/,
    /^src\/api-serverless\/src\/app\.ts:16: route\(\) registration: the label contract covers only GET, POST, PUT, PATCH and DELETE$/,
    /^src\/api-serverless\/src\/app\.ts:18: router apiRouter \(src\/api-serverless\/src\/app\.ts:7\) is passed or assigned where the scan cannot follow it$/,
    /^src\/api-serverless\/src\/app\.ts:19: path segment "relative" has no leading slash, so joining it is ambiguous$/,
    /^src\/api-serverless\/src\/app\.ts:20: asyncRouter\(\) result is not bound to a const name$/,
    /^src\/api-serverless\/src\/lonely\.routes\.ts:4: mount path is not a string constant the scan can resolve \(src\/api-serverless\/src\/app\.ts:17\)$/,
    /^src\/api-serverless\/src\/orphan\.routes\.ts:4: router orphan \(src\/api-serverless\/src\/orphan\.routes\.ts:3\) is not mounted anywhere the scan can see$/,
    /^src\/api-serverless\/src\/things\.routes\.ts:4: router things \(src\/api-serverless\/src\/things\.routes\.ts:3\) is not mounted anywhere the scan can see$/
  ];
  assert.equal(found.length, expected.length, found.join('\n'));
  expected.forEach((pattern, index) => assert.match(found[index], pattern));
});

test('the API tree yields a well-formed, sorted inventory', () => {
  const scan = scanApiRoutes();

  assert.ok(scan.labels.length > 100, `only ${scan.labels.length} labels`);
  assert.deepEqual(scan.labels, [...scan.labels].sort(compareCodeUnits));
  assert.equal(new Set(scan.labels).size, scan.labels.length);
  for (const label of ['GET /', 'GET /api'])
    assert.ok(scan.labels.includes(label), label);
  for (const label of scan.labels) {
    assert.match(label, /^(GET|POST|PUT|PATCH|DELETE) \/[\x21-\x7e]*$/);
    const template = label.slice(label.indexOf(' ') + 1);
    assert.ok(!template.includes('//'), label);
    assert.ok(template === '/' || !template.endsWith('/'), label);
  }
  for (const label of FALLBACK_LABELS)
    assert.ok(!scan.labels.includes(label), label);
});

test('--list prints every label sorted, one per line', () => {
  const output = execFileSync(process.execPath, [script, '--list'], {
    encoding: 'utf8'
  });

  assert.equal(
    output,
    scanApiRoutes()
      .labels.map((label) => `${label}\n`)
      .join('')
  );
  const usage = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.notEqual(usage.status, 0);
  assert.match(usage.stderr, /Usage: api-routes\.mjs --list/);
});
