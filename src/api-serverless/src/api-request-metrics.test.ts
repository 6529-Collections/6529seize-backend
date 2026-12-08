import * as fc from 'fast-check';
import {
  API_REQUEST_METRICS_NAMESPACE,
  API_REQUEST_RECORD_TYPE,
  ApiRequestCaller,
  ApiRequestObservation,
  apiRequestRecordLine,
  apiRouteLabel,
  CALLER_FIELD_MAX_LENGTHS,
  recordApiRequest,
  recordedCallerText,
  refererOriginAndPath,
  writesApiRequestRecords
} from '@/api/api-request-metrics';
import { asyncRouter } from '@/api/async.router';
import { metricEnvironment } from '@/api/waves/wave-cache-metrics';
import { formatRequestSqlTotals } from '@/db/sql-operation-timing';
import {
  redactProviderSecrets,
  reloadProviderSecrets
} from '@/provider-secret-redaction';

const CONTRACT_FIELDS = [
  '_aws',
  '_type',
  'Environment',
  'Route',
  'Latency',
  'Method',
  'Path',
  'Status',
  'StatusClass',
  'Authenticated',
  'Level',
  'SqlOps',
  'SqlAcquireMs',
  'SqlAcquireMaxMs',
  'SqlMs',
  'RequestId',
  'Ip',
  'UserAgent',
  'Origin',
  'Referer',
  'Country',
  'Timings'
];
const CALLER_FIELDS = ['Ip', 'UserAgent', 'Origin', 'Referer', 'Country'];

const EMF_DIRECTIVE = {
  Timestamp: 1765100000000,
  CloudWatchMetrics: [
    {
      Namespace: '6529/Api',
      Dimensions: [['Environment', 'Route']],
      Metrics: [{ Name: 'Latency', Unit: 'Milliseconds', StorageResolution: 1 }]
    }
  ]
};

const CALLER: ApiRequestCaller = {
  ip: '192.0.2.10',
  userAgent: 'ExampleAgent/1.0 (+https://example.com/agent)',
  origin: 'https://6529.io',
  referer: 'https://6529.io/waves/123?code=private-probe#token=private-probe',
  country: 'EE'
};

function observation(
  overrides: Partial<ApiRequestObservation> = {}
): ApiRequestObservation {
  return {
    route: 'GET /api/identities/:identity',
    latencyMs: 87,
    method: 'GET',
    path: '/api/identities/gelato?foo=1',
    status: 200,
    authenticated: true,
    slow: false,
    sql: {
      operations: 3,
      acquisitionMs: 10.6,
      maxAcquisitionMs: 4.4,
      sqlMs: 41.2
    },
    requestId: 'c0ffee00-1111-2222-3333-444455556666',
    timings: '{"key":"GET /api/identities/gelato?foo=1"}',
    ...overrides
  };
}

function parsedRecord(
  overrides: Partial<ApiRequestObservation> = {}
): Record<string, unknown> {
  return JSON.parse(
    apiRequestRecordLine(observation(overrides), 1765100000000)
  );
}

function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const before = Object.keys(values).map((key) => [key, process.env[key]]);
  const assign = (entries: (string | undefined)[][]) =>
    entries.forEach(([key, value]) => {
      if (value === undefined) delete process.env[key as string];
      else process.env[key as string] = value;
    });
  assign(Object.entries(values));
  reloadProviderSecrets();
  try {
    run();
  } finally {
    assign(before);
    reloadProviderSecrets();
  }
}

describe('apiRouteLabel', () => {
  const router = asyncRouter();
  const route = router.route('/api/things/:id');
  route.get(() => undefined);

  it('labels a request that ended in a route by the route template', () => {
    expect(apiRouteLabel({ route, method: 'GET', status: 200 })).toBe(
      'GET /api/things/:id'
    );
    expect(apiRouteLabel({ route, method: 'HEAD', status: 200 })).toBe(
      'GET /api/things/:id'
    );
    // A route answering 429 itself keeps its own label.
    expect(apiRouteLabel({ route, method: 'GET', status: 429 })).toBe(
      'GET /api/things/:id'
    );
  });

  it('falls back to preflight, rate limited and unmatched, in that order', () => {
    expect(
      apiRouteLabel({ route: undefined, method: 'OPTIONS', status: 429 })
    ).toBe('OPTIONS (preflight)');
    expect(apiRouteLabel({ route, method: 'options', status: 204 })).toBe(
      'OPTIONS (preflight)'
    );
    expect(
      apiRouteLabel({ route: undefined, method: 'GET', status: 429 })
    ).toBe('(rate limited)');
    expect(
      apiRouteLabel({ route: undefined, method: 'POST', status: 404 })
    ).toBe('(unmatched)');
    expect(apiRouteLabel({ route, method: 'POST', status: 404 })).toBe(
      '(unmatched)'
    );
    expect(apiRouteLabel({ route: {}, method: 'GET', status: 401 })).toBe(
      '(unmatched)'
    );
  });
});

describe('apiRequestRecordLine', () => {
  it('writes the EMF document and every field of the old request line', () => {
    const record = parsedRecord();
    expect(record).toEqual({
      _aws: {
        Timestamp: 1765100000000,
        CloudWatchMetrics: [
          {
            Namespace: API_REQUEST_METRICS_NAMESPACE,
            Dimensions: [['Environment', 'Route']],
            Metrics: [
              { Name: 'Latency', Unit: 'Milliseconds', StorageResolution: 1 }
            ]
          }
        ]
      },
      _type: API_REQUEST_RECORD_TYPE,
      Environment: metricEnvironment(),
      Route: 'GET /api/identities/:identity',
      Latency: 87,
      Method: 'GET',
      Path: '/api/identities/gelato?foo=1',
      Status: 200,
      StatusClass: '2xx',
      Authenticated: 'true',
      Level: 'info',
      SqlOps: 3,
      SqlAcquireMs: 11,
      SqlAcquireMaxMs: 4,
      SqlMs: 41,
      RequestId: 'c0ffee00-1111-2222-3333-444455556666'
    });
    expect(API_REQUEST_METRICS_NAMESPACE).toBe('6529/Api');
    expect(API_REQUEST_RECORD_TYPE).toBe('6529.api.request.v1');
  });

  it('has no message field and nothing outside the contract', () => {
    for (const overrides of [
      {},
      { slow: true },
      { authenticated: false },
      { requestId: undefined },
      { caller: CALLER },
      { caller: {} }
    ]) {
      const fields = Object.keys(parsedRecord(overrides));
      expect(fields).not.toContain('message');
      expect(
        fields.filter((field) => !CONTRACT_FIELDS.includes(field))
      ).toEqual([]);
      expect(fields).toEqual(
        CONTRACT_FIELDS.filter((field) => fields.includes(field))
      );
    }
  });

  it('says whether the request was authenticated, never which account sent it', () => {
    expect(parsedRecord().Authenticated).toBe('true');
    expect(parsedRecord({ authenticated: false }).Authenticated).toBe('false');
    // Every contract field: the caller's network data, and no wallet or
    // other account identifier.
    expect(Object.keys(parsedRecord({ slow: true, caller: CALLER }))).toEqual(
      CONTRACT_FIELDS
    );
  });

  it('marks a slow request as warn with its step timings', () => {
    expect(parsedRecord()).not.toHaveProperty('Timings');
    expect(parsedRecord({ slow: true })).toEqual(
      expect.objectContaining({
        Level: 'warn',
        Timings: '{"key":"GET /api/identities/gelato?foo=1"}'
      })
    );
  });

  it('keeps the request method as received and the first status digit', () => {
    expect(parsedRecord({ method: 'HEAD' }).Method).toBe('HEAD');
    for (const [status, statusClass] of [
      [101, '1xx'],
      [204, '2xx'],
      [304, '3xx'],
      [429, '4xx'],
      [503, '5xx']
    ] as const) {
      expect(parsedRecord({ status })).toEqual(
        expect.objectContaining({ Status: status, StatusClass: statusClass })
      );
    }
  });

  it('rounds the SQL totals exactly as the text line did', () => {
    fc.assert(
      fc.property(
        fc.nat(1000),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        (operations, acquisitionMs, maxAcquisitionMs, sqlMs) => {
          const sql = { operations, acquisitionMs, maxAcquisitionMs, sqlMs };
          const record = parsedRecord({ sql });
          expect(
            `[SQL_OPS ${record.SqlOps}] [SQL_ACQUIRE_MS ${record.SqlAcquireMs}] [SQL_ACQUIRE_MAX_MS ${record.SqlAcquireMaxMs}] [SQL_MS ${record.SqlMs}]`
          ).toBe(formatRequestSqlTotals(sql));
        }
      )
    );
  });

  it('stays one valid JSON line whatever the path and timings hold', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: 'binary' }),
        fc.string(),
        (path, timings) => {
          const line = apiRequestRecordLine(
            observation({ path, timings, slow: true }),
            1
          );
          expect(line).not.toMatch(/[\n\r\u2028\u2029]/);
          const record = JSON.parse(line);
          expect(record.Path).toBe(redactProviderSecrets(path));
          expect(record.Timings).toBe(redactProviderSecrets(timings));
        }
      )
    );
    const awkward = '/api/x?q="quoted"\n"line"\u2028\u2029\\';
    expect(
      JSON.parse(apiRequestRecordLine(observation({ path: awkward }))).Path
    ).toBe(awkward);
  });

  it('redacts provider secrets before serializing, so the JSON stays valid', () => {
    const key = 'quote"key\\with-json-escapes';
    withEnv({ ALCHEMY_API_KEY: key }, () => {
      const line = apiRequestRecordLine(
        observation({
          path: `/api/proxy?token="${key}"`,
          slow: true,
          timings: `fetch https://eth-mainnet.g.alchemy.com/v2/${key} failed`
        })
      );
      const record = JSON.parse(line);
      expect(line).not.toContain('with-json-escapes');
      expect(record.Path).toBe('/api/proxy?token="[redacted]"');
      expect(record.Timings).toBe(
        'fetch https://eth-mainnet.g.alchemy.com/v2/[redacted] failed'
      );
    });
  });

  it('names the environment as the other API metrics do', () => {
    withEnv({ SENTRY_ENVIRONMENT: 'staging', AWS_REGION: 'eu-west-1' }, () => {
      expect(parsedRecord().Environment).toBe('staging');
    });
    withEnv({ SENTRY_ENVIRONMENT: undefined, AWS_REGION: 'us-east-1' }, () => {
      expect(parsedRecord().Environment).toBe('prod');
    });
  });
});

describe('caller fields', () => {
  const PROVIDER_KEY = 'probe-alchemy-key-0123456789';
  const anyText = () =>
    fc.oneof(fc.string({ unit: 'binary' }), fc.string({ maxLength: 600 }));
  const callers = fc.record(
    {
      ip: anyText(),
      userAgent: anyText(),
      origin: anyText(),
      referer: fc.oneof(
        fc.webUrl({ withQueryParameters: true, withFragments: true }),
        anyText()
      ),
      country: fc.oneof(fc.constantFrom('EE', 'US', 'ee', 'EST'), anyText())
    },
    { requiredKeys: [] }
  );

  it('writes the caller network data beside the request fields', () => {
    const line = apiRequestRecordLine(
      observation({ caller: CALLER }),
      1765100000000
    );
    expect(JSON.parse(line)).toEqual(
      expect.objectContaining({
        Ip: '192.0.2.10',
        UserAgent: 'ExampleAgent/1.0 (+https://example.com/agent)',
        Origin: 'https://6529.io',
        Referer: 'https://6529.io/waves/123',
        Country: 'EE'
      })
    );
    expect(line).not.toContain('private-probe');
  });

  it('keeps the metric dimensions to Environment and Route, whatever the caller sends', () => {
    fc.assert(
      fc.property(callers, (caller) => {
        expect(parsedRecord({ caller })._aws).toEqual(EMF_DIRECTIVE);
      })
    );
    // A caller field as a dimension would make one metric series per caller.
    const directive = JSON.stringify(parsedRecord({ caller: CALLER })._aws);
    for (const field of CALLER_FIELDS) {
      expect(directive).not.toContain(field);
    }
  });

  it('leaves out a caller field that has no value', () => {
    for (const record of [
      parsedRecord(),
      parsedRecord({ caller: {} }),
      parsedRecord({
        caller: {
          ip: '',
          userAgent: ' \t ',
          origin: '\u0000\r\n\u2028\u2029\u0085',
          referer: '/waves/123?code=private-probe',
          country: ''
        }
      })
    ]) {
      for (const field of CALLER_FIELDS) {
        expect(record).not.toHaveProperty(field);
      }
    }
  });

  it.each([
    ['https://6529.io/waves/123?code=abc#token', 'https://6529.io/waves/123'],
    ['https://6529.io', 'https://6529.io/'],
    ['https://user:secret@6529.io:8443/a/b/', 'https://6529.io:8443/a/b/'],
    ['HTTPS://6529.IO/Waves', 'https://6529.io/Waves'],
    ['capacitor://localhost/waves?x=1', 'capacitor://localhost/waves'],
    [' https://6529.io/a b?c=d ', 'https://6529.io/a%20b']
  ])('reduces the Referer %p to %p', (referer, recorded) => {
    expect(refererOriginAndPath(referer)).toBe(recorded);
    expect(parsedRecord({ caller: { referer } }).Referer).toBe(recorded);
  });

  it.each([
    undefined,
    '',
    '/waves/123?code=abc',
    'about:blank',
    'data:text/html,<p>private-probe</p>',
    'file:///Users/someone/page.html',
    'blob:https://6529.io/0f0f0f0f',
    'javascript:alert(1)',
    'https://',
    'not a url'
  ])('leaves out the Referer %p, which has no host', (referer) => {
    expect(refererOriginAndPath(referer)).toBeUndefined();
    expect(parsedRecord({ caller: { referer } })).not.toHaveProperty('Referer');
  });

  it('keeps a country only as two capital letters', () => {
    expect(parsedRecord({ caller: { country: 'EE' } }).Country).toBe('EE');
    for (const country of ['ee', 'EST', 'E1', ' EE', 'E\u0000E', '']) {
      expect(parsedRecord({ caller: { country } })).not.toHaveProperty(
        'Country'
      );
    }
  });

  it('removes control characters and line separators, then trims', () => {
    const record = parsedRecord({
      caller: {
        userAgent: ' Agent\u0000/1.0\r\nX-Injected: yes\u2028\u0085\u007f ',
        origin: 'https://6529.io\n',
        referer: 'https://6529.io/a\tb\u2029?c=d'
      }
    });
    expect(record.UserAgent).toBe('Agent/1.0X-Injected: yes');
    expect(record.Origin).toBe('https://6529.io');
    expect(record.Referer).toBe('https://6529.io/ab%E2%80%A9');
  });

  it('caps each field, never inside a surrogate pair', () => {
    expect(CALLER_FIELD_MAX_LENGTHS).toEqual({
      Ip: 45,
      UserAgent: 256,
      Origin: 200,
      Referer: 300
    });
    const record = parsedRecord({
      caller: {
        userAgent: `${'a'.repeat(255)}\u{1F600}tail`,
        origin: `https://${'o'.repeat(500)}.example`,
        referer: `https://6529.io/${'r'.repeat(500)}`
      }
    });
    expect(record.UserAgent).toBe('a'.repeat(255));
    expect(record.Origin).toBe(`https://${'o'.repeat(192)}`);
    expect(record.Referer).toBe(`https://6529.io/${'r'.repeat(284)}`);
    expect(recordedCallerText('1'.repeat(60), 45)).toBe('1'.repeat(45));
  });

  it('stays one valid JSON line with clean, capped caller fields, whatever the caller sends', () => {
    fc.assert(
      fc.property(callers, (caller) => {
        const line = apiRequestRecordLine(observation({ caller }), 1);
        expect(line).not.toMatch(/[\n\r\u2028\u2029]/);
        const record = JSON.parse(line);
        for (const [field, maxLength] of Object.entries({
          ...CALLER_FIELD_MAX_LENGTHS,
          Country: 2
        })) {
          const value = record[field];
          if (value === undefined) continue;
          expect(typeof value).toBe('string');
          expect(value.length).toBeGreaterThan(0);
          expect(value.length).toBeLessThanOrEqual(maxLength);
          expect(value).toBe(value.trim());
          for (let index = 0; index < value.length; index++) {
            const code = value.charCodeAt(index);
            expect(
              code < 0x20 ||
                (code >= 0x7f && code <= 0x9f) ||
                code === 0x2028 ||
                code === 0x2029
            ).toBe(false);
          }
        }
        if (record.Referer !== undefined) {
          expect(record.Referer).not.toMatch(/[?#]/);
        }
      })
    );
  });

  it('redacts provider secrets before the cut, also when a control character splits one', () => {
    withEnv({ ALCHEMY_API_KEY: PROVIDER_KEY }, () => {
      const line = apiRequestRecordLine(
        observation({
          caller: {
            userAgent: `${'x'.repeat(250)}${PROVIDER_KEY}`,
            origin: `probe-alchemy\u0000-key-0123456789`,
            referer: `https://eth-mainnet.g.alchemy.com/v2/${PROVIDER_KEY}/page?apikey=${PROVIDER_KEY}`
          }
        })
      );
      const record = JSON.parse(line);
      expect(line).not.toContain('probe-al');
      expect(record.UserAgent).toBe(
        `${'x'.repeat(250)}[redacted]`.slice(0, 256)
      );
      expect(record.Origin).toBe('[redacted]');
      expect(record.Referer).toBe(
        'https://eth-mainnet.g.alchemy.com/v2/[redacted]/page'
      );
    });
  });
});

describe('recordApiRequest', () => {
  let stdoutWrite: jest.SpyInstance;

  beforeEach(() => {
    stdoutWrite = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWrite.mockRestore();
  });

  it('writes one line per request on Lambda, whatever the log level', () => {
    withEnv(
      { AWS_LAMBDA_FUNCTION_NAME: 'seizeAPI', LOG_LEVEL_API_REQUEST: 'ERROR' },
      () => {
        expect(writesApiRequestRecords()).toBe(true);
        recordApiRequest(observation());
      }
    );
    expect(stdoutWrite).toHaveBeenCalledTimes(1);
    const [line] = stdoutWrite.mock.calls[0];
    expect(String(line).endsWith('}\n')).toBe(true);
    expect(String(line).split('\n')).toHaveLength(2);
    expect(JSON.parse(String(line))._type).toBe(API_REQUEST_RECORD_TYPE);
  });

  it('writes nothing outside Lambda', () => {
    withEnv({ AWS_LAMBDA_FUNCTION_NAME: undefined }, () => {
      expect(writesApiRequestRecords()).toBe(false);
      recordApiRequest(observation());
    });
    expect(stdoutWrite).not.toHaveBeenCalled();
  });

  it('never throws when the record cannot be written', () => {
    stdoutWrite.mockImplementation(() => {
      throw new Error('EPIPE');
    });
    withEnv({ AWS_LAMBDA_FUNCTION_NAME: 'seizeAPI' }, () => {
      expect(() => recordApiRequest(observation())).not.toThrow();
    });
  });
});
