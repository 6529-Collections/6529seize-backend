import express, { ErrorRequestHandler, Request, Response } from 'express';
import { AddressInfo } from 'node:net';
import { loggerContext } from '@/logger-context';
import { IDENTITY_SOURCE_HEADER } from '@/api/api-constants';
import { asyncRouter } from '@/api/async.router';
import {
  identitySourceHeaderMiddleware,
  requestLogMiddleware
} from '@/api/request-log.middleware';
import { DbPoolName } from '@/db-query.options';
import { SqlOperationTiming } from '@/db/sql-operation-timing';
import { reloadProviderSecrets } from '@/provider-secret-redaction';

const mockLogLines: { line: string; requestId: string | undefined }[] = [];

jest.mock('@/logging', () => {
  const record = (line: string) => {
    // Mirrors the real formatter, which prints the context request id.
    const { loggerContext: context } = jest.requireActual('@/logger-context');
    mockLogLines.push({ line, requestId: context.get()?.requestId });
  };
  return {
    Logger: {
      get: () => ({ info: record, warn: record, error: record, debug: record })
    }
  };
});

describe('requestLogMiddleware', () => {
  let baseUrl = '';
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  const seenInHandler: (string | undefined)[] = [];

  beforeAll(async () => {
    const app = express();
    app.use(requestLogMiddleware({ isAuthenticated: () => false }));
    app.get('/api/things', (_req, res) => {
      seenInHandler.push(loggerContext.get()?.requestId);
      res.json({ ok: true });
    });
    app.get('/api/with-sql', async (_req, res) => {
      await Promise.resolve();
      for (const pool of [DbPoolName.READ, 'supplied' as const]) {
        const timing = new SqlOperationTiming(pool, () => 'SELECT 1');
        if (pool !== 'supplied') timing.acquired();
        timing.queryStarted();
        timing.queryFinished(false);
        timing.finish('completed');
      }
      res.json({ ok: true });
    });
    app.post('/api/e', (_req, res) => {
      res.status(204).end();
    });
    app.use((_req, res) => {
      res.status(404).end();
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    mockLogLines.length = 0;
    seenInHandler.length = 0;
  });

  async function waitForLogLine() {
    for (
      let attempt = 0;
      attempt < 50 && mockLogLines.length === 0;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('returns X-Request-Id on every response and logs it with the request', async () => {
    const response = await fetch(`${baseUrl}/api/things?page=2`);
    const requestId = response.headers.get('x-request-id');

    expect(response.status).toBe(200);
    expect(requestId).toMatch(/^\S{6,}$/);
    expect(seenInHandler).toEqual([requestId]);
    await waitForLogLine();
    expect(mockLogLines).toEqual([
      expect.objectContaining({
        requestId,
        line: expect.stringContaining('[PATH /api/things?page=2]')
      })
    ]);
  });

  it("logs the request's SQL operation count and time split", async () => {
    await fetch(`${baseUrl}/api/with-sql`);
    await waitForLogLine();
    expect(mockLogLines).toEqual([
      expect.objectContaining({
        line: expect.stringMatching(
          /\[TOOK_MS \d+\] \[SQL_OPS 2\] \[SQL_ACQUIRE_MS \d+\] \[SQL_ACQUIRE_MAX_MS \d+\] \[SQL_MS \d+\]$/
        )
      })
    ]);
  });

  it('keeps SQL totals of concurrent requests apart', async () => {
    await Promise.all([
      fetch(`${baseUrl}/api/with-sql`),
      fetch(`${baseUrl}/api/things`)
    ]);
    for (let attempt = 0; attempt < 50 && mockLogLines.length < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const lines = mockLogLines.map(({ line }) => line);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/\[PATH \/api\/with-sql\].*\[SQL_OPS 2\]/),
        expect.stringMatching(/\[PATH \/api\/things\].*\[SQL_OPS 0\]/)
      ])
    );
  });

  it('sets the header on error and not-found responses too', async () => {
    const response = await fetch(`${baseUrl}/missing`);
    expect(response.status).toBe(404);
    expect(response.headers.get('x-request-id')).toBeTruthy();
  });

  it('gives each request its own id', async () => {
    const first = await fetch(`${baseUrl}/api/things`);
    const second = await fetch(`${baseUrl}/api/things`);
    expect(first.headers.get('x-request-id')).not.toBe(
      second.headers.get('x-request-id')
    );
  });

  it('never logs the query string of telemetry requests', async () => {
    const response = await fetch(`${baseUrl}/api/e?note=private-probe`, {
      method: 'POST'
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('x-request-id')).toBeTruthy();
    await waitForLogLine();
    expect(mockLogLines.map(({ line }) => line).join('\n')).not.toContain(
      'private-probe'
    );
  });

  it('keeps the text line and writes no request record outside Lambda', async () => {
    const stdoutWrite = jest.spyOn(process.stdout, 'write');
    try {
      await fetch(`${baseUrl}/api/things`);
      await waitForLogLine();
      expect(mockLogLines).toEqual([
        expect.objectContaining({
          line: expect.stringMatching(
            /^\[METHOD GET\] \[PATH \/api\/things\] \[RESPONSE_STATUS 200\] \[TOOK_MS \d+\] \[SQL_OPS 0\] \[SQL_ACQUIRE_MS 0\] \[SQL_ACQUIRE_MAX_MS 0\] \[SQL_MS 0\]$/
          )
        })
      ]);
      expect(
        stdoutWrite.mock.calls.filter(([chunk]) =>
          String(chunk).includes('6529.api.request.v1')
        )
      ).toEqual([]);
    } finally {
      stdoutWrite.mockRestore();
    }
  });

  it('adds no user identifiers to the log line', async () => {
    await fetch(`${baseUrl}/api/things`, {
      headers: {
        authorization: 'Bearer probe-token',
        'user-agent': 'ProbeAgent/1.0'
      }
    });
    await waitForLogLine();
    const logged = mockLogLines.map(({ line }) => line).join('\n');
    expect(logged).not.toContain('probe-token');
    expect(logged).not.toContain('ProbeAgent');
    expect(logged).not.toContain('127.0.0.1');
  });
});

describe('identitySourceHeaderMiddleware', () => {
  const voteStamp = '0x' + '17'.repeat(32) + ':42:0x' + '32'.repeat(32);
  let baseUrl = '';
  let server: ReturnType<ReturnType<typeof express>['listen']>;

  beforeAll(async () => {
    const app = express();
    app.use(requestLogMiddleware({ isAuthenticated: () => false }));
    app.use(identitySourceHeaderMiddleware());
    app.get('/api/from-mirror', async (_req, res) => {
      // Marked after an await, as a lookup marks it.
      await new Promise((resolve) => setTimeout(resolve, 1));
      loggerContext.setIdentitySource('mirror');
      res.json({ ok: true });
    });
    app.get('/api/wave-display/:source', async (req, res) => {
      await Promise.resolve();
      if (req.params.source === 'existing') {
        res.setHeader('X-6529-Display', 'finalized');
      }
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
      res.setHeader('X-6529-Leaderboard-Order', 'finalized');
      loggerContext.setVoteStamp(voteStamp);
      if (req.params.source === 'conflict')
        loggerContext.setVoteStamp(voteStamp.replace(':42:', ':43:'));
      if (req.params.source === 'mixed')
        loggerContext.setWaveDisplay('finalized');
      if (req.params.source === 'error') res.status(500);
      loggerContext.setWaveDisplay(
        req.params.source === 'fallback' ? 'finalized' : 'completed'
      );
      res.json({ ok: true });
    });
    app.get('/api/from-chain', async (_req, res) => {
      await Promise.resolve();
      res.json({ ok: true });
    });
    app.get('/api/from-mirror-then-error', async (_req, res) => {
      loggerContext.setIdentitySource('mirror');
      res.status(500).end();
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('exposes the Wave display source per request without replacing a prior header', async () => {
    const results = await Promise.all(
      ['ok', 'fallback', 'existing'].map((path) =>
        fetch(`${baseUrl}/api/wave-display/${path}`)
      )
    );
    expect(results.map((r) => r.headers.get('X-6529-Display'))).toEqual([
      'completed',
      'finalized',
      'finalized'
    ]);
    const exposed = results[0].headers.get('Access-Control-Expose-Headers');
    expect(exposed).toContain('X-Request-Id');
    expect(exposed).toContain('X-6529-Display');
    expect(exposed).toContain('X-6529-Leaderboard-Order');
    expect(exposed).toContain('X-6529-Vote-Stamp');
    expect(results.map((r) => r.headers.get('X-6529-Vote-Stamp'))).toEqual([
      voteStamp,
      null,
      null
    ]);
    for (const source of ['mixed', 'conflict', 'error']) {
      const r = await fetch(`${baseUrl}/api/wave-display/${source}`);
      expect(r.headers.has('X-6529-Vote-Stamp')).toBe(false);
      expect(r.headers.get('Access-Control-Expose-Headers')).not.toContain(
        'X-6529-Vote-Stamp'
      );
    }
    const plain = await fetch(`${baseUrl}/api/from-chain`);
    expect(plain.headers.has('X-6529-Display')).toBe(false);
  });

  it('marks a response that used an identity answered from the mirror', async () => {
    const response = await fetch(`${baseUrl}/api/from-mirror`);
    expect(response.status).toBe(200);
    expect(response.headers.get(IDENTITY_SOURCE_HEADER)).toBe('mirror');
    expect(response.headers.get('x-request-id')).toBeTruthy();
    const failed = await fetch(`${baseUrl}/api/from-mirror-then-error`);
    expect(failed.headers.get(IDENTITY_SOURCE_HEADER)).toBe('mirror');
  });

  it('leaves every other response unmarked, also one at the same time', async () => {
    const [plain, marked] = await Promise.all([
      fetch(`${baseUrl}/api/from-chain`),
      fetch(`${baseUrl}/api/from-mirror`)
    ]);
    expect(plain.headers.get(IDENTITY_SOURCE_HEADER)).toBeNull();
    expect(marked.headers.get(IDENTITY_SOURCE_HEADER)).toBe('mirror');
  });
});

describe('requestLogMiddleware on Lambda', () => {
  const WALLET = '0x00000000000000000000000000000000000000bb';
  const PROVIDER_KEY = 'probe-alchemy-key-0123456789';
  let baseUrl = '';
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  let stdoutWrite: jest.SpyInstance;
  let records: Record<string, unknown>[] = [];
  // The JWT subject each /signed-in request's logger context held.
  const contextSubjects: (string | undefined)[] = [];
  const isAuthenticated = jest.fn(
    (request: Request) => request.headers.authorization === 'Bearer valid'
  );

  beforeAll(async () => {
    const app = express();
    // Stands in for API Gateway, as serverless-http hands its event over: the
    // Lambda request id and the source IP, when the test sends them.
    app.use((req, _res, next) => {
      const awsRequestId = req.headers['x-test-aws-request-id'];
      if (typeof awsRequestId === 'string') {
        Object.assign(req, { apiGateway: { context: { awsRequestId } } });
      }
      const sourceIp = req.headers['x-test-source-ip'];
      if (typeof sourceIp === 'string') {
        Object.assign(req, { requestContext: { identity: { sourceIp } } });
      }
      next();
    });
    app.use(
      requestLogMiddleware({ isAuthenticated: (req) => isAuthenticated(req) })
    );
    // CORS answers preflights and the rate limiter answers 429, both before
    // routing, as in the API.
    app.use((req, res, next) => {
      if (req.method === 'OPTIONS') res.status(204).end();
      else if (req.headers['x-test-rate-limit']) res.status(429).json({});
      else next();
    });
    const root = asyncRouter();
    const api = asyncRouter();
    const profiles = asyncRouter();
    const cic = asyncRouter();
    const shared = asyncRouter();
    const ok = (_req: Request, res: Response) => {
      res.json({ ok: true });
    };
    api.get('/things', ok);
    api.get('/with-sql', async (_req, res) => {
      await Promise.resolve();
      const timing = new SqlOperationTiming(DbPoolName.READ, () => 'SELECT 1');
      timing.acquired();
      timing.queryStarted();
      timing.queryFinished(false);
      timing.finish('completed');
      res.json({ ok: true });
    });
    api.get('/slow', async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      res.json({ ok: true });
    });
    // Sets the subject as route authentication does.
    api.get('/signed-in', (_req, res) => {
      loggerContext.setJwtSub(WALLET);
      contextSubjects.push(loggerContext.get()?.jwtSub);
      res.json({ ok: true });
    });
    api.post('/boom', async () => {
      await Promise.resolve();
      throw new Error('boom');
    });
    api.get(['/notifications', '/v2/notifications'], ok);
    api.post('/e', (_req, res) => {
      res.status(204).end();
    });
    api.get('/artwork-documentation/contexts/:id', ok);
    cic.get('/overview', ok);
    profiles.use('/:identity/cic', cic);
    api.use('/profiles', profiles);
    shared.get('/thing', ok);
    api.use('/one', shared);
    api.use('/two', shared);
    root.use('/api', api);
    app.use(root);
    app.use((_req, res) => {
      res.status(404).end();
    });
    const fail: ErrorRequestHandler = (_error, _req, res, _next) => {
      res.status(500).json({ error: 'failed' });
    };
    app.use(fail);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'seizeAPI';
    mockLogLines.length = 0;
    records = [];
    isAuthenticated.mockClear();
    stdoutWrite = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        const text = String(chunk);
        if (text.includes('"_type":"6529.api.request.v1"')) {
          records.push(JSON.parse(text));
        }
        return true;
      });
  });

  afterEach(() => {
    stdoutWrite.mockRestore();
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    delete process.env.SLOW_API_REQUEST_THRESHOLD;
  });

  async function send(path: string, init?: RequestInit) {
    const before = records.length;
    const response = await fetch(`${baseUrl}${path}`, init);
    await response.arrayBuffer();
    for (
      let attempt = 0;
      attempt < 200 && records.length === before;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { response, record: records[before] };
  }

  it('writes one request record and no text line', async () => {
    const { response, record } = await send('/api/things?page=2', {
      headers: { 'user-agent': 'ExampleAgent/1.0' }
    });
    expect(records).toHaveLength(1);
    expect(mockLogLines).toEqual([]);
    expect(record).toEqual({
      _aws: {
        Timestamp: expect.any(Number),
        CloudWatchMetrics: [
          {
            Namespace: '6529/Api',
            Dimensions: [['Environment', 'Route']],
            Metrics: [
              { Name: 'Latency', Unit: 'Milliseconds', StorageResolution: 1 }
            ]
          }
        ]
      },
      _type: '6529.api.request.v1',
      Environment: expect.any(String),
      Route: 'GET /api/things',
      Latency: expect.any(Number),
      Method: 'GET',
      Path: '/api/things?page=2',
      Status: 200,
      StatusClass: '2xx',
      Authenticated: 'false',
      Level: 'info',
      SqlOps: 0,
      SqlAcquireMs: 0,
      SqlAcquireMaxMs: 0,
      SqlMs: 0,
      RequestId: response.headers.get('x-request-id'),
      // Without an API Gateway source IP, getIp falls back to the socket peer.
      Ip: '127.0.0.1',
      UserAgent: 'ExampleAgent/1.0'
    });
    expect(record).not.toHaveProperty('message');
  });

  it("records the caller's network data from API Gateway and the headers", async () => {
    const { record } = await send('/api/things', {
      headers: {
        'x-test-source-ip': '192.0.2.10',
        'user-agent': 'ExampleAgent/1.0',
        origin: 'https://6529.io',
        referer: 'https://6529.io/waves/123?code=private-probe#private-probe',
        'x-amzn-waf-country': 'EE',
        // Never read: the source IP comes from API Gateway, as for the rate limiter.
        'x-forwarded-for': '198.51.100.7'
      }
    });
    expect(record).toEqual(
      expect.objectContaining({
        Route: 'GET /api/things',
        Ip: '192.0.2.10',
        UserAgent: 'ExampleAgent/1.0',
        Origin: 'https://6529.io',
        Referer: 'https://6529.io/waves/123',
        Country: 'EE'
      })
    );
    const written = JSON.stringify(record);
    expect(written).not.toContain('198.51.100.7');
    expect(written).not.toContain('private-probe');
  });

  it('takes the country only behind API Gateway, as the country check does', async () => {
    const { record } = await send('/api/things', {
      headers: { 'x-amzn-waf-country': 'EE' }
    });
    expect(record).toEqual(expect.objectContaining({ Ip: '127.0.0.1' }));
    expect(record).not.toHaveProperty('Country');
  });

  it('writes the caller fields on fallback records too', async () => {
    const headers = {
      'x-test-source-ip': '2001:db8::10',
      'user-agent': 'ExampleAgent/1.0',
      origin: 'https://6529.io',
      'x-amzn-waf-country': 'EE'
    };
    for (const [path, init, route] of [
      ['/api/missing', {}, '(unmatched)'],
      [
        '/api/things',
        { headers: { 'x-test-rate-limit': '1' } },
        '(rate limited)'
      ],
      ['/api/things', { method: 'OPTIONS' }, 'OPTIONS (preflight)']
    ] as const) {
      const { record } = await send(path, {
        ...init,
        headers: { ...headers, ...('headers' in init ? init.headers : {}) }
      });
      expect(record).toEqual(
        expect.objectContaining({
          Route: route,
          Ip: '2001:db8::10',
          UserAgent: 'ExampleAgent/1.0',
          Origin: 'https://6529.io',
          Country: 'EE'
        })
      );
    }
  });

  it('labels a route under parameter mounts by its template', async () => {
    const { record } = await send('/api/profiles/gelato/cic/overview');
    expect(record).toEqual(
      expect.objectContaining({
        Route: 'GET /api/profiles/:identity/cic/overview',
        Path: '/api/profiles/gelato/cic/overview'
      })
    );
  });

  it('keeps the route label when the handler throws', async () => {
    const { response, record } = await send('/api/boom', { method: 'POST' });
    expect(response.status).toBe(500);
    expect(record).toEqual(
      expect.objectContaining({
        Route: 'POST /api/boom',
        Status: 500,
        StatusClass: '5xx'
      })
    );
  });

  it('uses the fallback labels where no route template applies', async () => {
    const cases: [string, RequestInit, string, number][] = [
      ['/api/missing', {}, '(unmatched)', 404],
      [
        '/api/things',
        { headers: { 'x-test-rate-limit': '1' } },
        '(rate limited)',
        429
      ],
      ['/api/things', { method: 'OPTIONS' }, 'OPTIONS (preflight)', 204],
      ['/api/notifications', {}, '(unmatched)', 200],
      ['/api/one/thing', {}, '(unmatched)', 200],
      ['/api/two/thing', {}, '(unmatched)', 200]
    ];
    for (const [path, init, route, status] of cases) {
      const { record } = await send(path, init);
      expect(record).toEqual(
        expect.objectContaining({ Route: route, Status: status })
      );
    }
  });

  it('labels a HEAD request by the GET route that served it', async () => {
    const { record } = await send('/api/things', { method: 'HEAD' });
    expect(record).toEqual(
      expect.objectContaining({ Route: 'GET /api/things', Method: 'HEAD' })
    );
  });

  it("carries the request's SQL totals", async () => {
    const { record } = await send('/api/with-sql');
    expect(record).toEqual(
      expect.objectContaining({
        SqlOps: 1,
        SqlAcquireMs: expect.any(Number),
        SqlAcquireMaxMs: expect.any(Number),
        SqlMs: expect.any(Number)
      })
    );
  });

  it('marks a slow request as warn with its step timings', async () => {
    process.env.SLOW_API_REQUEST_THRESHOLD = '10';
    const { record } = await send('/api/slow');
    expect(record).toEqual(
      expect.objectContaining({
        Route: 'GET /api/slow',
        Level: 'warn',
        Timings: expect.stringContaining('"key":"GET /api/slow"')
      })
    );
    expect((record.Latency as number) >= 10).toBe(true);
  });

  it('says whether the request carried a valid access token', async () => {
    const anonymous = await send('/api/things');
    const signedIn = await send('/api/things', {
      headers: { authorization: 'Bearer valid' }
    });
    expect(anonymous.record).toEqual(
      expect.objectContaining({ Authenticated: 'false' })
    );
    expect(signedIn.record).toEqual(
      expect.objectContaining({ Authenticated: 'true' })
    );
    expect(isAuthenticated).toHaveBeenCalledTimes(2);
  });

  it('never writes the JWT subject, also for a signed-in request', async () => {
    contextSubjects.length = 0;
    const signedIn = await send('/api/signed-in', {
      headers: { authorization: 'Bearer valid' }
    });
    const anonymous = await send('/api/signed-in');
    // Both requests' logger contexts held the subject.
    expect(contextSubjects).toEqual([WALLET, WALLET]);
    expect(signedIn.record).toEqual(
      expect.objectContaining({
        Route: 'GET /api/signed-in',
        Authenticated: 'true'
      })
    );
    for (const { record } of [signedIn, anonymous]) {
      expect(record).not.toHaveProperty('Wallet');
      expect(JSON.stringify(record).toLowerCase()).not.toContain(WALLET);
    }
  });

  it('logs private routes without their query string', async () => {
    const telemetry = await send('/api/e?note=private-probe', {
      method: 'POST'
    });
    const archive = await send(
      '/api/artwork-documentation/contexts/7?answer=private-probe'
    );
    expect(telemetry.record.Path).toBe('/api/e');
    expect(archive.record.Path).toBe('/api/artwork-documentation/contexts/7');
    expect(JSON.stringify(records)).not.toContain('private-probe');
  });

  it('redacts a provider key in the URL and keeps the record valid', async () => {
    process.env.ALCHEMY_API_KEY = PROVIDER_KEY;
    reloadProviderSecrets();
    try {
      const { record } = await send(
        `/api/things?apikey=${PROVIDER_KEY}&q=%22%0A`
      );
      expect(record.Path).toBe('/api/things?apikey=[redacted]&q=%22%0A');
      expect(JSON.stringify(records)).not.toContain(PROVIDER_KEY);
    } finally {
      delete process.env.ALCHEMY_API_KEY;
      reloadProviderSecrets();
    }
  });

  it('adds no account identifier or credential, only the network data', async () => {
    const { record } = await send('/api/things', {
      headers: {
        authorization: 'Bearer probe-token',
        cookie: 'session=probe-cookie',
        'x-6529-auth': 'probe-password',
        'user-agent': 'ProbeAgent/1.0'
      }
    });
    const written = JSON.stringify(records);
    expect(written).not.toContain('probe-token');
    expect(written).not.toContain('probe-cookie');
    expect(written).not.toContain('probe-password');
    expect(record).toEqual(
      expect.objectContaining({ Ip: '127.0.0.1', UserAgent: 'ProbeAgent/1.0' })
    );
  });

  it('writes the Lambda request id, the one the response returns', async () => {
    const { response, record } = await send('/api/things', {
      headers: { 'x-test-aws-request-id': 'aws-request-id-probe' }
    });
    expect(response.headers.get('x-request-id')).toBe('aws-request-id-probe');
    expect(record.RequestId).toBe('aws-request-id-probe');
  });

  it('never lets a failing record reach the response', async () => {
    isAuthenticated.mockImplementationOnce(() => {
      throw new Error('check failed');
    });
    const failedCheck = await fetch(`${baseUrl}/api/things`);
    expect(failedCheck.status).toBe(200);
    stdoutWrite.mockImplementation(() => {
      throw new Error('EPIPE');
    });
    const failedWrite = await fetch(`${baseUrl}/api/things`);
    expect(failedWrite.status).toBe(200);
    expect(await failedWrite.json()).toEqual({ ok: true });
    // Both close handlers have run (each asks the check once) and threw nothing.
    for (
      let attempt = 0;
      attempt < 200 && isAuthenticated.mock.calls.length < 2;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(isAuthenticated).toHaveBeenCalledTimes(2);
    expect(records).toEqual([]);
    expect((await fetch(`${baseUrl}/api/things`)).status).toBe(200);
  });
});
