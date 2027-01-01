import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
      rootRouter.use(BASE_PATH, apiRouter);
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
      const rootRouter = asyncRouter();
      const apiRouter = asyncRouter();
      app.all('/api*', requireLogin);
      apiRouter.get(['/notifications', '/v2/notifications'], handler);
      apiRouter.get(/^\\/regex$/, handler);
      apiRouter.get('/kept', handler);
      apiRouter.use('/a', shared);
      apiRouter.use('/b', shared);
      rootRouter.use('/api', apiRouter);
      app.use(rootRouter);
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

test('functions before a router are middleware, and routers passed to functions the scan can read keep their routes', (t) => {
  const root = fixture(t, {
    'app.ts': `
      import express from 'express';
      import { asyncRouter } from './async.router';
      import { requireAuth } from './auth';
      import registerSpecRoutes from './spec-routes';
      import { registerHealth } from './health';
      import { wire } from './wiring';
      const app = express();
      const rootRouter = asyncRouter();
      const secure = asyncRouter();
      const limited = asyncRouter();
      const audited = asyncRouter();
      const limit = (req: unknown, res: unknown, next: () => void) => next();
      secure.get('/me', handler);
      limited.get('/slow', handler);
      audited.get('/log', handler);
      rootRouter.use(requireAuth, secure);
      rootRouter.use(limit, limited);
      rootRouter.use(function audit(req: unknown, res: unknown, next: () => void) {
        next();
      }, audited);
      registerSpecRoutes(rootRouter, 'spec');
      registerHealth(rootRouter);
      wire(rootRouter);
      app.use('/', rootRouter);
      function handler() {}
    `,
    'auth.ts': `
      export function requireAuth(req: unknown, res: unknown, next: () => void) {
        next();
      }
    `,
    'spec-routes.ts': `
      export default function registerSpecRoutes(
        router: { get(path: string, handler: () => unknown): typeof router },
        spec: string
      ) {
        router.get('/spec.yaml', () => spec);
        router.get('/spec.json', () => spec).get('/spec.txt', () => spec);
      }
    `,
    'health.ts': `
      export const registerHealth = (router: {
        get(path: string, handler: () => void): unknown;
      }) => router.get('/health', () => undefined);
    `,
    // The helper mounts a router of its own on the router it is given.
    'wiring.ts': `
      import { asyncRouter } from './async.router';
      const leaves = asyncRouter();
      leaves.get('/leaf', () => undefined);
      export function wire(router: { use(path: string, sub: unknown): unknown }) {
        router.use('/wired', leaves);
      }
    `
  });

  const scan = scanApiRoutes({ root });

  assert.deepEqual(scan.labels, [
    'GET /health',
    'GET /log',
    'GET /me',
    'GET /slow',
    'GET /spec.json',
    'GET /spec.txt',
    'GET /spec.yaml',
    'GET /wired/leaf'
  ]);
  assert.deepEqual(scan.unresolved, []);
  assert.deepEqual(scan.excluded, []);
  assert.deepEqual(
    scan.routes.find((route) => route.label === 'GET /spec.yaml'),
    {
      label: 'GET /spec.yaml',
      file: `${API_SOURCE}/spec-routes.ts`,
      line: 6
    }
  );
});

test('registrations the scan cannot resolve exactly are reported, never guessed', (t) => {
  const root = fixture(t, {
    'app.ts': `
      import express from 'express';
      import { asyncRouter } from './async.router';
      import * as things from './things.routes';
      import lonely from './lonely.routes';
      import { wire } from 'router-wiring';
      const app = express();
      const rootRouter = asyncRouter();
      const apiRouter = asyncRouter();
      const mounted = asyncRouter();
      app.use(rootRouter);
      app.use('/mounted', mounted);
      rootRouter.use('/api', apiRouter);
      apiRouter.use('/things', things.default);
      function register(path: string) {
        apiRouter.get(path, handler);
      }
      let dynamic = '/dynamic';
      apiRouter.get(dynamic, handler);
      apiRouter.all('/everything', handler);
      apiRouter.route('/chain');
      apiRouter.use(prefix(), lonely);
      wire(apiRouter);
      keep(apiRouter);
      nest(apiRouter);
      apiRouter.get('relative', handler);
      mounted.get('/under-app', handler);
      export const made = [asyncRouter()];
      let saved: unknown;
      function prefix() { return '/lonely'; }
      function keep(router: unknown) { saved = router; }
      function nest(router: unknown) { nest(router); }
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
  const passed = (line) =>
    new RegExp(
      `^src/api-serverless/src/app\\.ts:${line}: router apiRouter \\(src/api-serverless/src/app\\.ts:9\\) is passed or assigned where the scan cannot follow it$`
    );
  const expected = [
    /^src\/api-serverless\/src\/app\.ts:14: namespace import of router module src\/api-serverless\/src\/things\.routes\.ts$/,
    /^src\/api-serverless\/src\/app\.ts:16: route path is not a string constant the scan can resolve$/,
    /^src\/api-serverless\/src\/app\.ts:19: route path is not a string constant the scan can resolve$/,
    /^src\/api-serverless\/src\/app\.ts:20: all\(\) registration: the label contract covers only GET, POST, PUT, PATCH and DELETE$/,
    /^src\/api-serverless\/src\/app\.ts:21: route\(\) registration: the label contract covers only GET, POST, PUT, PATCH and DELETE$/,
    // wire() is a package function the scan cannot read.
    passed(23),
    /^src\/api-serverless\/src\/app\.ts:26: path segment "relative" has no leading slash, so joining it is ambiguous$/,
    /^src\/api-serverless\/src\/app\.ts:27: router mounted \(src\/api-serverless\/src\/app\.ts:10\) is mounted on the Express app under "\/mounted" \(src\/api-serverless\/src\/app\.ts:12\); labels start at the root router, so the template is ambiguous$/,
    /^src\/api-serverless\/src\/app\.ts:28: asyncRouter\(\) result is not bound to a const name$/,
    // keep() stores the router; nest() passes it on to itself.
    passed(31),
    passed(32),
    /^src\/api-serverless\/src\/lonely\.routes\.ts:4: first argument of use\(\) is neither a string constant nor a function the scan can identify \(src\/api-serverless\/src\/app\.ts:22\)$/,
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

test('--list prints every label sorted, one per line, and the rest on stderr', () => {
  const list = spawnSync(process.execPath, [script, '--list'], {
    encoding: 'utf8'
  });
  const scan = scanApiRoutes();

  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout, scan.labels.map((label) => `${label}\n`).join(''));
  assert.equal(
    list.stderr,
    [
      ...scan.unresolved.map((f) => `unresolved: ${formatFinding(f)}\n`),
      ...scan.excluded.map((f) => `excluded: ${formatFinding(f)}\n`)
    ].join('')
  );
  const usage = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.notEqual(usage.status, 0);
  assert.match(usage.stderr, /Usage: api-routes\.mjs --list/);
});
