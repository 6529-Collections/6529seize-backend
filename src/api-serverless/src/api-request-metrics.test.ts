import * as fc from 'fast-check';
import {
  API_REQUEST_METRICS_NAMESPACE,
  API_REQUEST_RECORD_TYPE,
  ApiRequestObservation,
  apiRequestRecordLine,
  apiRouteLabel,
  recordApiRequest,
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
  'Wallet',
  'Level',
  'SqlOps',
  'SqlAcquireMs',
  'SqlAcquireMaxMs',
  'SqlMs',
  'RequestId',
  'Timings'
];

const WALLET = '0x00000000000000000000000000000000000000aa';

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
    wallet: WALLET,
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
      Wallet: WALLET,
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
      { wallet: undefined, authenticated: false },
      { requestId: undefined }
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

  it('writes the wallet only when the request has a JWT subject', () => {
    expect(parsedRecord({ wallet: undefined })).not.toHaveProperty('Wallet');
    expect(parsedRecord({ wallet: '' })).not.toHaveProperty('Wallet');
    expect(parsedRecord({ authenticated: false })).toEqual(
      expect.objectContaining({ Authenticated: 'false', Wallet: WALLET })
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
