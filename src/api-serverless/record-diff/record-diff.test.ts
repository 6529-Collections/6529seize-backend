import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const scriptPath = path.join(__dirname, 'record-diff.mjs');

type Recorded = {
  name: string;
  path: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
  bodyText: string | null;
};

function run(args: string[]) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8'
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr
  };
}

// For commands that talk to the test server: spawnSync would block it.
function runAsync(
  args: string[],
  env: Record<string, string> = {}
): Promise<ReturnType<typeof run>> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function writeTemp(name: string, value: unknown): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'record-diff-test-'));
  const file = path.join(directory, name);
  writeFileSync(
    file,
    typeof value === 'string' ? value : JSON.stringify(value)
  );
  return file;
}

function recording(responses: Recorded[]): string {
  return writeTemp('recording.json', { tool: 'record-diff', responses });
}

function response(overrides: Partial<Recorded> = {}): Recorded {
  return {
    name: 'list',
    path: '/api/owners-balances?page_size=2',
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-cache': 'MISS',
      date: 'Tue, 08 Dec 2026 10:00:00 GMT',
      etag: 'W/"1"'
    },
    body: { count: 2, data: [{ id: 1, updated_at: 'a' }], next: null },
    bodyText: null,
    ...overrides
  };
}

describe('record-diff', () => {
  it('reports no differences between identical recordings', () => {
    const result = run([
      'diff',
      recording([response()]),
      recording([response()])
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('1 request(s), 0 with differences');
  });

  it('ignores headers that change on every response', () => {
    const head = response({
      headers: {
        ...response().headers,
        date: 'Wed, 09 Dec 2026 10:00:00 GMT',
        etag: 'W/"2"',
        'x-amz-apigw-id': 'another-gateway-id',
        'x-amzn-remapped-content-length': '99',
        'x-amzn-requestid': 'another-request',
        'x-amzn-trace-id': 'Root=another-trace',
        'x-ratelimit-remaining': '41',
        'x-ratelimit-reset': '1796736038'
      }
    });
    const result = run(['diff', recording([response()]), recording([head])]);
    expect(result.status).toBe(0);
  });

  it('reports status, header and body differences', () => {
    const head = response({
      status: 201,
      headers: { ...response().headers, 'cache-control': 'no-store' },
      body: { count: 2, data: [{ id: 2, updated_at: 'a' }], next: null }
    });
    const result = run(['diff', recording([response()]), recording([head])]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('status 200 -> 201');
    expect(result.stdout).toContain(
      'header cache-control: (missing) -> "no-store"'
    );
    expect(result.stdout).toContain('body /data/0/id: 1 -> 2');
  });

  it('reports a body whose keys come in another order', () => {
    const head = response({
      body: { data: [{ id: 1, updated_at: 'a' }], count: 2, next: null }
    });
    const result = run(['diff', recording([response()]), recording([head])]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('body /: same keys in another order');
  });

  it('skips ignored body pointers, with * matching any index', () => {
    const head = response({
      body: { count: 2, data: [{ id: 1, updated_at: 'b' }], next: null }
    });
    const result = run([
      'diff',
      recording([response()]),
      recording([head]),
      '--ignore',
      '/data/*/updated_at'
    ]);
    expect(result.status).toBe(0);
  });

  it('reports requests missing from either recording', () => {
    const result = run([
      'diff',
      recording([response(), response({ name: 'other' })]),
      recording([response(), response({ name: 'new' })])
    ]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('missing from the head recording');
    expect(result.stdout).toContain('missing from the base recording');
  });

  it('refuses a method other than GET, POST, PUT, PATCH and DELETE', () => {
    const set = writeTemp('set.json', {
      requests: [{ method: 'TRACE', path: '/api/drops' }]
    });
    const result = run([
      'diff',
      recording([response()]),
      recording([response()]),
      '--requests',
      set
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('has method TRACE');
  });

  it('refuses a GET with a body', () => {
    const set = writeTemp('set.json', {
      requests: [{ path: '/api/drops', body: { a: 1 } }]
    });
    const result = run(['record', '--requests', set]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('is a GET with a body');
  });

  it('compares GET-only sets: writes would land in the shared local database', () => {
    const set = writeTemp('set.json', {
      requests: [{ method: 'POST', path: '/api/drops', body: {} }]
    });
    const result = run([
      'compare',
      '--requests',
      set,
      '--base',
      '/nowhere/base',
      '--head',
      '/nowhere/head'
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('compare replays GETs only');
  });

  it('sends writes only with --allow-writes, and never to production', () => {
    const set = writeTemp('set.json', {
      requests: [{ method: 'DELETE', path: '/api/drops/1' }]
    });
    const withoutFlag = run([
      'record',
      '--requests',
      set,
      '--base-url',
      'https://api.staging.6529.io'
    ]);
    expect(withoutFlag.status).toBe(2);
    expect(withoutFlag.stderr).toContain('pass --allow-writes');
    const production = run([
      'record',
      '--requests',
      set,
      '--base-url',
      'https://api.6529.io',
      '--allow-writes'
    ]);
    expect(production.status).toBe(2);
    expect(production.stderr).toContain('writes never go to production');
    for (const url of ['https://API.6529.io./', 'https://6529.io..']) {
      const spelled = run([
        'record',
        '--requests',
        set,
        '--base-url',
        url,
        '--allow-writes'
      ]);
      expect(spelled.status).toBe(2);
      expect(spelled.stderr).toContain('writes never go to production');
    }
    for (const url of [
      'https://api.example.com',
      'https://staging-api.example.com',
      'http://203.0.113.7'
    ]) {
      const elsewhere = run([
        'record',
        '--requests',
        set,
        '--base-url',
        url,
        '--allow-writes'
      ]);
      expect(elsewhere.status).toBe(2);
      expect(elsewhere.stderr).toContain(
        'writes go only to a local API or a staging host'
      );
    }
  });

  it('re-asks cached reads only in GET-only sets', () => {
    const set = writeTemp('set.json', {
      requests: [{ method: 'POST', path: '/api/drops', body: {} }]
    });
    const result = run([
      'record',
      '--requests',
      set,
      '--base-url',
      'https://api.staging.6529.io',
      '--allow-writes',
      '--fresh'
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--fresh is for GET-only sets');
  });

  it.each([
    [{ path: '/api/a', auth: 'b' }, [], 'uses identity "b"'],
    [{ path: '/api/a', auth: true }, [], 'needs --auth-wallet']
  ])(
    'compare refuses %p before building anything',
    (request, extra: string[], message) => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'one', ...request }]
      });
      const result = run([
        'compare',
        '--requests',
        set,
        '--base',
        '/nowhere/base',
        '--head',
        '/nowhere/head',
        ...extra
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(message);
    }
  );

  it('fills a write set from this run, never from --replay', () => {
    const set = writeTemp('set.json', {
      requests: [{ method: 'POST', path: '/api/drops', body: {} }]
    });
    const result = run([
      'record',
      '--requests',
      set,
      '--allow-writes',
      '--replay',
      recording([response()])
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--replay is for GET-only sets');
  });

  it('sends a bearer token from the environment only locally or over https', async () => {
    const set = writeTemp('set.json', {
      requests: [{ path: '/api/a', auth: true }]
    });
    const result = await runAsync(
      ['record', '--requests', set, '--base-url', 'http://api.example.com'],
      { RECORD_DIFF_BEARER_TOKEN: 'test-token' }
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('only goes to a local API or over https');
  });

  it('refuses to start an API against a database that is not local', () => {
    const set = writeTemp('set.json', {
      requests: [{ path: '/api/owners-balances' }]
    });
    const envFile = writeTemp(
      '.env.local',
      'DB_HOST=db.example.com\nDB_HOST_READ=127.0.0.1\n'
    );
    const result = run([
      'compare',
      '--base',
      tmpdir(),
      '--head',
      tmpdir(),
      '--requests',
      set,
      '--env-file',
      envFile
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('DB_HOST must point at a local database');
  });

  it('diffs array elements that only the head has', () => {
    const head = response({
      body: {
        count: 2,
        data: [
          { id: 1, updated_at: 'a' },
          { id: 2, updated_at: 'a' }
        ],
        next: null
      }
    });
    const result = run(['diff', recording([response()]), recording([head])]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('body /data: array length 1 -> 2');
    expect(result.stdout).toContain('body /data/1: (missing) -> {"id":2');
  });

  it('fails a request that did not run, even when both sides match', () => {
    const notRun = {
      name: 'one',
      path: '/api/owners-balances/wallet/{wallet}',
      error: 'no captured value for {wallet}'
    } as unknown as Recorded;
    const result = run([
      'diff',
      recording([response(), notRun]),
      recording([response(), notRun])
    ]);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain(
      'NOT RUN one (/api/owners-balances/wallet/{wallet}): base: no captured value for {wallet}'
    );
    expect(result.stdout).toContain(
      '2 request(s), 0 with differences, 1 not run'
    );
  });

  it.each(['//example.com/steal', '/api\\x'])(
    'refuses the request path %s',
    (requestPath) => {
      const set = writeTemp('set.json', {
        requests: [{ path: requestPath, auth: true }]
      });
      const result = run([
        'record',
        '--requests',
        set,
        '--base-url',
        'http://127.0.0.1:1'
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('starts with a single /');
    }
  );

  it('refuses a capture without a JSON pointer', () => {
    const set = writeTemp('set.json', {
      requests: [{ path: '/api/a', capture: { id: { match: '(x)' } } }]
    });
    const result = run(['record', '--requests', set]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('capture "id" needs a JSON pointer');
  });

  it('only sends authenticated requests to a local API', () => {
    const set = writeTemp('set.json', {
      requests: [{ path: '/api/a', auth: true }]
    });
    const envFile = writeTemp('.env', 'JWT_SECRET=test-secret\n');
    const result = run([
      'record',
      '--requests',
      set,
      '--base-url',
      'https://api.example.com',
      '--env-file',
      envFile,
      '--auth-wallet',
      '0x0000000000000000000000000000000000000001'
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('only signs for a local API');
  });

  describe('record against a local server', () => {
    let server: Server;
    let baseUrl: string;
    const seen: IncomingMessage[] = [];

    beforeAll(async () => {
      server = createServer((req, res) => {
        seen.push(req);
        res.setHeader('content-type', 'application/json; charset=utf-8');
        const asked = seen.filter((r) => r.url === req.url).length;
        if (req.url === '/api/cached-once') {
          res.setHeader('x-cache', asked === 1 ? 'HIT' : 'MISS');
          res.end(JSON.stringify({ asked }));
        } else if (req.url === '/api/always-cached') {
          res.setHeader('x-cache', 'HIT');
          res.end(JSON.stringify({ asked }));
        } else if (req.url === '/api/list') {
          res.end(
            JSON.stringify({
              data: [{ key: 'a-0x00000000000000000000000000000000000000aa' }]
            })
          );
        } else if (req.url === '/api/empty') {
          res.end(JSON.stringify({ data: [] }));
        } else {
          res.end(JSON.stringify({ url: req.url }));
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      );
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    beforeEach(() => {
      seen.length = 0;
    });

    it('captures values, fills placeholders and replays the base paths', async () => {
      const set = writeTemp('set.json', {
        requests: [
          {
            name: 'list',
            path: '/api/list',
            capture: {
              key: '/data/0/key',
              wallet: { pointer: '/data/0/key', match: '(0x[0-9a-f]{40})$' }
            }
          },
          { name: 'by key', path: '/api/items/{key}' },
          { name: 'by wallet', path: '/api/wallets/{wallet}', auth: true }
        ]
      });
      const envFile = writeTemp('.env', 'JWT_SECRET=test-secret\n');
      const auth = [
        '--env-file',
        envFile,
        '--auth-wallet',
        '0x0000000000000000000000000000000000000001'
      ];
      const baseFile = path.join(path.dirname(set), 'base.json');
      const base = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--out',
        baseFile,
        ...auth
      ]);
      expect(base.status).toBe(0);
      const recorded = JSON.parse(readFileSync(baseFile, 'utf8'));
      expect(recorded.responses.map((r: Recorded) => r.path)).toEqual([
        '/api/list',
        '/api/items/a-0x00000000000000000000000000000000000000aa',
        '/api/wallets/0x00000000000000000000000000000000000000aa'
      ]);
      expect(seen[1].headers.authorization).toBeUndefined();
      expect(seen[2].headers.authorization).toMatch(/^Bearer /);

      seen.length = 0;
      const headFile = path.join(path.dirname(set), 'head.json');
      const head = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--out',
        headFile,
        '--replay',
        baseFile,
        ...auth
      ]);
      expect(head.status).toBe(0);
      expect(seen.map((req) => req.url)).toEqual(
        recorded.responses.map((r: Recorded) => r.path)
      );
      expect(run(['diff', baseFile, headFile]).status).toBe(0);
    });

    it('records a capture that found nothing as not run', async () => {
      const set = writeTemp('set.json', {
        requests: [
          { name: 'list', path: '/api/empty', capture: { key: '/data/0/key' } },
          { name: 'one', path: '/api/items/{key}' }
        ]
      });
      const file = path.join(path.dirname(set), 'base.json');
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--out',
        file
      ]);
      expect(result.status).toBe(2);
      expect(seen.map((req) => req.url)).toEqual(['/api/empty']);
      expect(result.stderr).toContain(
        'NOT RUN one (/api/items/{key}): no captured value for {key}'
      );
      const diff = run(['diff', file, file]);
      expect(diff.status).toBe(2);
      expect(diff.stdout).toContain(
        'NOT RUN one (/api/items/{key}): base: no captured value for {key}'
      );
    });

    it('sends the access code as x-6529-auth, keeps it out of the recording and skips signed-in requests', async () => {
      const set = writeTemp('set.json', {
        requests: [
          { name: 'one', path: '/api/items/1' },
          { name: 'mine', path: '/api/mine', auth: true }
        ]
      });
      const file = path.join(path.dirname(set), 'rec.json');
      const result = await runAsync(
        [
          'record',
          '--requests',
          set,
          '--base-url',
          baseUrl,
          '--out',
          file,
          '--skip-auth'
        ],
        { RECORD_DIFF_ACCESS_CODE: 'test-access-code' }
      );
      expect(result.status).toBe(0);
      expect(seen.map((req) => req.url)).toEqual(['/api/items/1']);
      expect(seen[0].headers['x-6529-auth']).toBe('test-access-code');
      expect(readFileSync(file, 'utf8')).not.toContain('test-access-code');
    });

    it('refuses to send the access code to a non-local http URL', async () => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'one', path: '/api/items/1' }]
      });
      const result = await runAsync(
        ['record', '--requests', set, '--base-url', 'http://example.invalid'],
        { RECORD_DIFF_ACCESS_CODE: 'test-access-code' }
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        'RECORD_DIFF_ACCESS_CODE only goes to a local API or over https'
      );
    });

    it.each([
      [
        ['--fresh', '--fresh-wait', '65', '--fresh-timeout', '30'],
        '--fresh-wait must not be longer than --fresh-timeout'
      ],
      [['--fresh', '--fresh-wait', 'abc'], '--fresh-wait must be a positive'],
      [['--fresh-timeout', '30'], '--fresh-timeout needs --fresh']
    ])('checks %j before recording anything', async (freshArgs, message) => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'one', path: '/api/items/1' }]
      });
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        ...freshArgs
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(message);
      expect(seen).toEqual([]);
    });

    it('with --fresh, asks a cached response again until the API answers itself', async () => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'cached', path: '/api/cached-once' }]
      });
      const file = path.join(path.dirname(set), 'rec.json');
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--out',
        file,
        '--fresh',
        '--fresh-wait',
        '0.05'
      ]);
      expect(result.status).toBe(0);
      const recorded = JSON.parse(readFileSync(file, 'utf8'));
      expect(recorded.responses[0].headers['x-cache']).toBe('MISS');
      expect(recorded.responses[0].body).toEqual({ asked: 2 });
    });

    it('with --fresh, asks again once when the wait equals the timeout', async () => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'cached', path: '/api/cached-once' }]
      });
      const file = path.join(path.dirname(set), 'rec.json');
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--out',
        file,
        '--fresh',
        '--fresh-wait',
        '0.05',
        '--fresh-timeout',
        '0.05'
      ]);
      expect(result.status).toBe(0);
      const recorded = JSON.parse(readFileSync(file, 'utf8'));
      expect(recorded.responses[0].headers['x-cache']).toBe('MISS');
    });

    it('with --fresh, records a response still cached at the timeout as not run', async () => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'cached', path: '/api/always-cached' }]
      });
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--out',
        path.join(path.dirname(set), 'rec.json'),
        '--fresh',
        '--fresh-wait',
        '0.05',
        '--fresh-timeout',
        '0.2'
      ]);
      expect(result.status).toBe(2);
      expect(seen.length).toBeGreaterThan(1);
      expect(result.stderr).toContain(
        'NOT RUN cached (/api/always-cached): still answered from the request cache after 0.2s'
      );
    });
  });

  it('refuses a start timeout that is not a positive number', () => {
    const set = writeTemp('set.json', { requests: [{ path: '/api/a' }] });
    const envFile = writeTemp(
      '.env.local',
      'DB_HOST=127.0.0.1\nDB_HOST_READ=127.0.0.1\n'
    );
    const result = run([
      'compare',
      '--base',
      tmpdir(),
      '--head',
      tmpdir(),
      '--requests',
      set,
      '--env-file',
      envFile,
      '--start-timeout',
      'abc'
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      '--start-timeout must be a positive number'
    );
  });

  it.each([
    ['docker', 'RECORD_DIFF_DOCKER must be the absolute path'],
    ['/nonexistent/docker', 'RECORD_DIFF_DOCKER must be the absolute path'],
    [process.execPath, 'could not start Redis']
  ])('runs docker from RECORD_DIFF_DOCKER=%s', async (docker, message) => {
    const set = writeTemp('set.json', { requests: [{ path: '/api/a' }] });
    const envFile = writeTemp(
      '.env.local',
      'DB_HOST=127.0.0.1\nDB_HOST_READ=127.0.0.1\n'
    );
    const result = await runAsync(
      [
        'compare',
        '--base',
        tmpdir(),
        '--head',
        tmpdir(),
        '--requests',
        set,
        '--env-file',
        envFile
      ],
      { RECORD_DIFF_DOCKER: docker }
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(message);
  });

  describe('record writes against a local server', () => {
    let server: Server;
    let baseUrl: string;
    const seen: {
      method?: string;
      url?: string;
      authorization?: string;
      body: string;
    }[] = [];

    beforeAll(async () => {
      server = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          seen.push({
            method: req.method,
            url: req.url,
            authorization: req.headers.authorization,
            body
          });
          res.setHeader('content-type', 'application/json; charset=utf-8');
          if (req.url === '/api/hang') {
            return; // never answers, until the client goes away
          }
          if (req.method === 'POST' && req.url === '/api/items') {
            res.statusCode = 201;
            res.end(JSON.stringify({ id: 'item-7', count: 3 }));
          } else if (req.url?.startsWith('/api/broken')) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: 'broken' }));
          } else {
            res.end(JSON.stringify({ method: req.method, url: req.url }));
          }
        });
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      );
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    beforeEach(() => {
      seen.length = 0;
    });

    it('sends methods and bodies, fills captured values and runs the cleanup last', async () => {
      const set = writeTemp('set.json', {
        requests: [
          {
            name: 'create',
            method: 'POST',
            path: '/api/items',
            auth: true,
            body: {
              title: 'test',
              parent: null,
              tags: ['art', 'not {a} placeholder']
            },
            capture: { id: '/id', count: '/count' }
          },
          {
            name: 'link',
            method: 'PUT',
            path: '/api/items/{id}/links',
            auth: 'b',
            body: { item: '{id}', count: '{count}', note: 'x {id}' }
          },
          { name: 'missing capture', path: '/api/items/{nothing}' },
          { name: 'read back', path: '/api/items/{id}' }
        ],
        cleanup: [
          {
            name: 'delete',
            method: 'DELETE',
            path: '/api/items/{id}',
            auth: true
          }
        ]
      });
      const out = writeTemp('out.json', '');
      const result = await runAsync(
        [
          'record',
          '--requests',
          set,
          '--base-url',
          baseUrl,
          '--allow-writes',
          '--out',
          out
        ],
        {
          RECORD_DIFF_BEARER_TOKEN: 'token-a',
          RECORD_DIFF_BEARER_TOKEN_B: 'token-b'
        }
      );
      // The capture that found nothing fails the run, and the cleanup still ran.
      expect(result.status).toBe(2);
      expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
        'POST /api/items',
        'PUT /api/items/item-7/links',
        'GET /api/items/item-7',
        'DELETE /api/items/item-7'
      ]);
      expect(seen.map((r) => r.authorization)).toEqual([
        'Bearer token-a',
        'Bearer token-b',
        undefined,
        'Bearer token-a'
      ]);
      expect(JSON.parse(seen[0].body)).toEqual({
        title: 'test',
        parent: null,
        tags: ['art', 'not {a} placeholder']
      });
      expect(JSON.parse(seen[1].body)).toEqual({
        item: 'item-7',
        count: 3,
        note: 'x {id}'
      });
      expect(seen[2].body).toBe('');
      const recorded = readFileSync(out, 'utf8');
      expect(recorded).not.toContain('token-a');
      expect(recorded).not.toContain('token-b');
      const responses = JSON.parse(recorded).responses;
      expect(
        responses.map((r: { name: string; method: string; auth: unknown }) => [
          r.name,
          r.method,
          r.auth
        ])
      ).toEqual([
        ['create', 'POST', true],
        ['link', 'PUT', 'b'],
        ['missing capture', 'GET', undefined],
        ['read back', 'GET', false],
        ['delete', 'DELETE', true]
      ]);
    });

    it('names the writes left behind when the cleanup fails', async () => {
      const set = writeTemp('set.json', {
        requests: [
          {
            name: 'create',
            method: 'POST',
            path: '/api/items',
            capture: { id: '/id' }
          }
        ],
        cleanup: [
          { name: 'delete', method: 'DELETE', path: '/api/broken/{id}' }
        ]
      });
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--allow-writes',
        '--out',
        writeTemp('out.json', '')
      ]);
      expect(result.stderr).toContain(
        'the cleanup did not finish; these writes succeeded and may need undoing:\n  POST /api/items (create): 201'
      );
    });

    it('on Ctrl-C names what was written and keeps a partial recording', async () => {
      const set = writeTemp('set.json', {
        requests: [
          {
            name: 'create',
            method: 'POST',
            path: '/api/items',
            capture: { id: '/id' }
          },
          { name: 'slow', path: '/api/hang' }
        ],
        cleanup: [{ name: 'delete', method: 'DELETE', path: '/api/items/{id}' }]
      });
      const out = writeTemp('out.json', '');
      const child = spawn(process.execPath, [
        scriptPath,
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--allow-writes',
        '--out',
        out
      ]);
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      const closed = new Promise<number | null>((resolve) =>
        child.on('close', resolve)
      );
      while (!seen.some((r) => r.url === '/api/hang')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      child.kill('SIGINT');
      expect(await closed).toBe(130);
      expect(stderr).toContain(
        'interrupted before the cleanup finished; these writes succeeded and may need undoing:\n  POST /api/items (create): 201'
      );
      const partial = JSON.parse(readFileSync(out, 'utf8'));
      expect(partial.interrupted).toBe('SIGINT');
      // The read in flight is kept as not answered.
      expect(
        partial.responses.map((r: { name: string; error?: string }) => [
          r.name,
          r.error
        ])
      ).toEqual([
        ['create', undefined],
        ['slow', 'interrupted before an answer']
      ]);
      expect(seen.map((r) => `${r.method} ${r.url}`)).not.toContain(
        'DELETE /api/items/item-7'
      );
    });

    it('on Ctrl-C during a write names it as unanswered', async () => {
      const set = writeTemp('set.json', {
        requests: [
          { name: 'create', method: 'POST', path: '/api/items' },
          { name: 'slow write', method: 'POST', path: '/api/hang', body: {} }
        ]
      });
      const out = writeTemp('out.json', '');
      const child = spawn(process.execPath, [
        scriptPath,
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--allow-writes',
        '--out',
        out
      ]);
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      const closed = new Promise<number | null>((resolve) =>
        child.on('close', resolve)
      );
      while (!seen.some((r) => r.url === '/api/hang')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      child.kill('SIGINT');
      expect(await closed).toBe(130);
      expect(stderr).toContain(
        'these writes got no answer and may still have been applied:\n  POST /api/hang (slow write): interrupted before an answer'
      );
      const partial = JSON.parse(readFileSync(out, 'utf8'));
      expect(partial.responses.map((r: { name: string }) => r.name)).toEqual([
        'create',
        'slow write'
      ]);
    });

    it('names the writes a set without cleanup leaves', async () => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'create', method: 'POST', path: '/api/items' }]
      });
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--allow-writes',
        '--out',
        writeTemp('out.json', '')
      ]);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain(
        'the set has no cleanup; these writes succeeded and may need undoing:\n  POST /api/items (create): 201'
      );
    });

    it('warns when --skip-auth leaves out a cleanup request', async () => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'create', method: 'POST', path: '/api/items' }],
        cleanup: [
          {
            name: 'delete',
            method: 'DELETE',
            path: '/api/items/1',
            auth: true
          }
        ]
      });
      const result = await runAsync([
        'record',
        '--requests',
        set,
        '--base-url',
        baseUrl,
        '--allow-writes',
        '--skip-auth',
        '--out',
        writeTemp('out.json', '')
      ]);
      expect(result.stderr).toContain(
        '--skip-auth leaves out cleanup request(s) delete'
      );
      expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
        'POST /api/items'
      ]);
    });

    it('checks every token before the first request', async () => {
      const set = writeTemp('set.json', {
        requests: [{ name: 'create', method: 'POST', path: '/api/items' }],
        cleanup: [
          {
            name: 'delete',
            method: 'DELETE',
            path: '/api/items/1',
            auth: 'c'
          }
        ]
      });
      const result = await runAsync(
        ['record', '--requests', set, '--base-url', baseUrl, '--allow-writes'],
        { RECORD_DIFF_BEARER_TOKEN_B: 'token-b' }
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('needs RECORD_DIFF_BEARER_TOKEN_C');
      expect(seen).toEqual([]);
    });
  });

  it('prints usage', () => {
    expect(run(['help']).status).toBe(0);
    expect(run(['nonsense']).status).toBe(2);
  });
});
