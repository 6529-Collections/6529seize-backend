import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
        etag: 'W/"2"'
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

  it('refuses request sets with anything but GET', () => {
    const set = writeTemp('set.json', {
      requests: [{ method: 'POST', path: '/api/drops' }]
    });
    const result = run([
      'diff',
      recording([response()]),
      recording([response()]),
      '--requests',
      set
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('only GETs are replayed');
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

  it('prints usage', () => {
    expect(run(['help']).status).toBe(0);
    expect(run(['nonsense']).status).toBe(2);
  });
});
