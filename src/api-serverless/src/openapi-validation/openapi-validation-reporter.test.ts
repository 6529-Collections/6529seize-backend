import fc from 'fast-check';
import * as Sentry from '@sentry/serverless';
import { Logger } from '@/logging';
import {
  classifyRequest,
  DEDUPE_WINDOW_MS,
  defaultReportSink,
  isDocumentedStatus,
  normalizeInstancePath,
  type OpenApiReportSink,
  OpenApiValidationReporter,
  toMismatches
} from '@/api/openapi-validation/openapi-validation-reporter';

jest.mock('@sentry/serverless', () => ({
  withScope: jest.fn(),
  captureMessage: jest.fn()
}));
jest.mock('@/sentry.context', () => ({ isConfigured: () => true }));

const known = new Set(['items', 'name', 'labels', 'id']);

function sink(clock = { now: 0 }) {
  const calls = {
    log: [] as unknown[][],
    info: [] as unknown[][],
    emf: [] as string[],
    sentry: [] as unknown[][]
  };
  const value: OpenApiReportSink = {
    log: (...args) => calls.log.push(args),
    info: (...args) => calls.info.push(args),
    emf: (line) => calls.emf.push(line),
    sentry: (...args) => calls.sentry.push(args),
    now: () => clock.now
  };
  return { value, calls, clock };
}

const context = {
  operationId: 'getThing',
  method: 'GET',
  route: '/things/{id}',
  statusCode: 200
};

describe('classifyRequest', () => {
  const joi = (type: string) => ({ type, path: 'a' });
  it.each([
    // [valid, status, joi rejection, outcome]
    [false, 200, undefined, 'request_invalid_accepted'],
    [false, 204, undefined, 'request_invalid_accepted'],
    [false, 304, undefined, 'request_invalid_accepted'],
    [false, 500, undefined, 'request_invalid_server_error'],
    [false, 503, undefined, 'request_invalid_server_error'],
    [false, 400, joi('string.max'), 'request_invalid_rejected'],
    [false, 404, undefined, 'request_invalid_rejected'],
    [true, 400, joi('string.max'), 'request_valid_rejected'],
    [true, 400, joi('any.required'), 'request_valid_rejected'],
    [true, 400, joi('object.xor'), 'request_valid_rejected_permanent'],
    [true, 400, joi('custom'), 'request_valid_rejected_permanent'],
    [true, 400, joi('any.custom'), 'request_valid_rejected_permanent'],
    [true, 400, undefined, 'request_valid_rejected_business'],
    [true, 400, joi('object.unknown'), 'request_valid_rejected'],
    [
      true,
      400,
      { type: 'object.unknown', path: '<key>', bodyless: true },
      'request_valid_rejected_permanent'
    ],
    [
      true,
      400,
      { type: 'string.max', path: 'a', bodyless: true },
      'request_valid_rejected'
    ],
    [true, 200, undefined, undefined],
    [true, 401, undefined, undefined],
    [true, 404, joi('string.max'), undefined],
    [true, 500, undefined, undefined]
  ])(
    'valid=%s status=%s joi=%j is %s',
    (requestValid, statusCode, joiRejection, outcome) => {
      expect(
        classifyRequest({
          operationId: 'op',
          requestValid,
          statusCode,
          joiRejection
        })
      ).toBe(outcome);
    }
  );
});

describe('classifyRequest with a reviewed leniency', () => {
  it.each([
    [200, 'request_invalid_accepted_reviewed'],
    [304, 'request_invalid_accepted_reviewed'],
    [400, 'request_invalid_rejected'],
    [500, 'request_invalid_server_error']
  ])('status %s is %s', (statusCode, outcome) => {
    expect(
      classifyRequest({
        operationId: 'op',
        requestValid: false,
        reviewedLeniency: true,
        statusCode
      })
    ).toBe(outcome);
  });
});

describe('isDocumentedStatus', () => {
  it.each([
    [['200', '400'], 400, true],
    [['200', '400'], 401, false],
    [['200', '4XX'], 404, true],
    [['200', '4xx'], 404, true],
    [['200', 'default'], 503, true],
    [['200'], 500, false]
  ])('%j documents %s: %s', (codes, status, expected) => {
    expect(isDocumentedStatus(codes, status)).toBe(expected);
  });
});

describe('normalizeInstancePath', () => {
  it('keeps spec names and hides indices and other keys', () => {
    expect(normalizeInstancePath('/items/3/name', known)).toBe('/items/*/name');
    expect(normalizeInstancePath('/labels/0xabc', known)).toBe('/labels/<key>');
    expect(normalizeInstancePath('/labels/a~1b', known)).toBe('/labels/<key>');
    expect(normalizeInstancePath('', known)).toBe('');
  });

  it('never returns a segment that is not a spec name, * or <key>', () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 4 }), (segments) => {
        const path = segments.map((s) => `/${s}`).join('');
        for (const segment of normalizeInstancePath(path, known)
          .split('/')
          .slice(1)) {
          expect(
            segment === '*' || segment === '<key>' || known.has(segment)
          ).toBe(true);
        }
      })
    );
  });
});

describe('toMismatches', () => {
  it('describes errors from spec values only, one per path and keyword', () => {
    const mismatches = toMismatches(
      [
        {
          instancePath: '/items/0/name',
          schemaPath: '#/properties/items/items/properties/name/type',
          keyword: 'type',
          params: { type: 'string' }
        },
        {
          instancePath: '/items/1/name',
          schemaPath: '#/properties/items/items/properties/name/type',
          keyword: 'type',
          params: { type: 'string' }
        },
        {
          instancePath: '/labels',
          schemaPath: '#/additionalProperties',
          keyword: 'additionalProperties',
          params: { additionalProperty: 'secret-key' }
        },
        {
          instancePath: '',
          schemaPath: '#/required',
          keyword: 'required',
          params: { missingProperty: 'id' }
        },
        {
          instancePath: '/name',
          schemaPath: '#/anyOf/1/enum',
          keyword: 'enum',
          params: { allowedValues: ['x'] }
        }
      ],
      'response',
      known,
      10
    );
    expect(mismatches).toEqual([
      {
        location: 'response',
        path: '/items/*/name',
        keyword: 'type',
        schemaPath: '#/properties/items/items/properties/name/type',
        message: 'must be string'
      },
      {
        location: 'response',
        path: '/labels',
        keyword: 'additionalProperties',
        schemaPath: '#/additionalProperties',
        message: 'must not have additional properties'
      },
      {
        location: 'response',
        path: '/id',
        keyword: 'required',
        schemaPath: '#/required',
        message: 'is missing a required property'
      },
      {
        location: 'response',
        path: '/name',
        keyword: 'enum',
        schemaPath: '#/anyOf/*/enum',
        message: 'must be one of the allowed values'
      }
    ]);
    expect(JSON.stringify(mismatches)).not.toContain('secret-key');
  });

  it('stops at the limit', () => {
    const errors = ['/id', '/name', '/items'].map((instancePath) => ({
      instancePath,
      schemaPath: '#/type',
      keyword: 'type'
    }));
    expect(toMismatches(errors, 'body', known, 2)).toHaveLength(2);
  });
});

describe('OpenApiValidationReporter', () => {
  const mismatch = {
    location: 'query' as const,
    path: '/id',
    keyword: 'type',
    schemaPath: '#/properties/query/properties/id/type',
    message: 'must be integer'
  };

  it('counts every drift occurrence but logs and captures it once per window', () => {
    const { value, calls, clock } = sink();
    const reporter = new OpenApiValidationReporter(value);
    for (let i = 0; i < 3; i++) {
      reporter.reportRequest(context, { valid: false, mismatch }, undefined);
    }
    expect(calls.emf).toHaveLength(3);
    expect(calls.log).toHaveLength(1);
    expect(calls.sentry).toHaveLength(1);
    clock.now += DEDUPE_WINDOW_MS;
    reporter.reportRequest(context, { valid: false, mismatch }, undefined);
    expect(calls.emf).toHaveLength(4);
    expect(calls.log).toHaveLength(2);
    expect(calls.sentry).toHaveLength(2);
  });

  it('writes EMF lines with only Direction and Outcome as dimensions', () => {
    const { value, calls } = sink();
    new OpenApiValidationReporter(value).reportRequest(
      context,
      { valid: false, mismatch },
      undefined
    );
    const line = JSON.parse(calls.emf[0]);
    expect(line._aws.CloudWatchMetrics).toEqual([
      {
        Namespace: '6529/Api',
        Dimensions: [['Direction', 'Outcome']],
        Metrics: [{ Name: 'OpenApiContractDrift', Unit: 'Count' }]
      }
    ]);
    expect(line).toMatchObject({
      Direction: 'request',
      Outcome: 'request_invalid_accepted',
      OperationId: 'getThing',
      Route: '/things/{id}',
      Location: 'query',
      Path: '/id',
      Keyword: 'type',
      OpenApiContractDrift: 1
    });
  });

  it('never sends log-only Joi types, business rules or junk to Sentry', () => {
    const { value, calls } = sink();
    const reporter = new OpenApiValidationReporter(value);
    const rejected = { ...context, statusCode: 400 };
    for (const type of [
      'custom',
      'any.custom',
      'object.xor',
      'object.missing'
    ]) {
      reporter.reportRequest(rejected, { valid: true }, { type, path: 'a' });
    }
    reporter.reportRequest(rejected, { valid: true }, undefined);
    reporter.reportRequest(rejected, { valid: false, mismatch }, undefined);
    expect(calls.sentry).toEqual([]);
    expect(calls.emf).toEqual([]);
    expect(calls.log).toHaveLength(6);
  });

  it('fingerprints each distinct mismatch', () => {
    const { value, calls } = sink();
    new OpenApiValidationReporter(value).reportRequest(
      { ...context, statusCode: 400 },
      { valid: true },
      { type: 'string.max', path: 'items.*.code' }
    );
    expect(calls.sentry).toEqual([
      [
        'OpenAPI request request_valid_rejected: getThing Joi string.max items.*.code',
        [
          'getThing',
          'request',
          'request_valid_rejected',
          'string.max',
          'items.*.code'
        ],
        {
          openapi_operation: 'getThing',
          openapi_direction: 'request',
          openapi_outcome: 'request_valid_rejected',
          route: 'GET /things/{id}'
        },
        expect.objectContaining({
          joiType: 'string.max',
          joiPath: 'items.*.code'
        })
      ]
    ]);
  });

  it('reports internal errors by name only', () => {
    const { value, calls } = sink();
    const reporter = new OpenApiValidationReporter(value);
    reporter.reportInternalError(
      'response',
      new RangeError('value-not-for-logs')
    );
    reporter.reportInternalError('response', 'value-not-for-logs');
    expect(calls.log).toEqual([
      [
        'openapi_validation_internal_error',
        { stage: 'response', error: 'RangeError' }
      ],
      [
        'openapi_validation_internal_error',
        { stage: 'response', error: 'unknown' }
      ]
    ]);
  });

  it('reports unavailable validators by error name and code only', () => {
    const { value, calls } = sink();
    const reporter = new OpenApiValidationReporter(value);
    const missing = Object.assign(new Error('/var/task/value-not-for-logs'), {
      code: 'MODULE_NOT_FOUND'
    });
    reporter.reportValidatorsUnavailable(missing);
    reporter.reportValidatorsUnavailable(
      Object.assign(new Error('x'), { code: 'value-not-for-logs' })
    );
    expect(calls.log).toEqual([
      [
        'openapi_validators_unavailable',
        { error: 'Error', code: 'MODULE_NOT_FOUND' }
      ],
      ['openapi_validators_unavailable', { error: 'Error' }]
    ]);
  });

  describe('unlisted response keys', () => {
    it('logs the operation and paths, without EMF or Sentry', () => {
      const { value, calls } = sink();
      new OpenApiValidationReporter(value).reportUnlistedResponseKeys(context, [
        '/data/*/new_field',
        '/extra'
      ]);
      expect(calls.log).toEqual([
        [
          'openapi_unlisted_response_keys',
          {
            operationId: 'getThing',
            method: 'GET',
            route: '/things/{id}',
            status: 200,
            paths: ['/data/*/new_field', '/extra']
          }
        ]
      ]);
      expect(calls.emf).toEqual([]);
      expect(calls.sentry).toEqual([]);
      expect(calls.info).toEqual([]);
    });

    it('logs nothing without paths', () => {
      const { value, calls } = sink();
      new OpenApiValidationReporter(value).reportUnlistedResponseKeys(
        context,
        []
      );
      expect(calls).toEqual({ log: [], info: [], emf: [], sentry: [] });
    });

    it('logs once per window per operation and status, whatever the paths', () => {
      const { value, calls, clock } = sink();
      const reporter = new OpenApiValidationReporter(value);
      reporter.reportUnlistedResponseKeys(context, ['/a', '/b']);
      reporter.reportUnlistedResponseKeys(context, ['/b', '/a', '/a']);
      reporter.reportUnlistedResponseKeys(context, ['/c']);
      expect(calls.log).toHaveLength(1);
      expect(calls.log[0][1]).toMatchObject({ paths: ['/a', '/b'] });
      reporter.reportUnlistedResponseKeys({ ...context, statusCode: 201 }, [
        '/a',
        '/b'
      ]);
      reporter.reportUnlistedResponseKeys(
        { ...context, operationId: 'listThings' },
        ['/a', '/b']
      );
      expect(calls.log).toHaveLength(3);
      clock.now += DEDUPE_WINDOW_MS - 1;
      reporter.reportUnlistedResponseKeys(context, ['/c']);
      expect(calls.log).toHaveLength(3);
      clock.now += 1;
      reporter.reportUnlistedResponseKeys(context, ['/c']);
      expect(calls.log).toHaveLength(4);
      expect(calls.log[3][1]).toMatchObject({ paths: ['/c'] });
      expect(calls.emf).toEqual([]);
      expect(calls.sentry).toEqual([]);
    });

    it('writes at most one record per operation and status in a window', () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              operationId: fc.constantFrom('getThing', 'listThings', 'other'),
              statusCode: fc.constantFrom(200, 201, 404),
              paths: fc.array(
                fc.oneof(
                  fc.constantFrom('/a', '/b/*/c', '/<key>'),
                  fc.string()
                ),
                { maxLength: 20 }
              ),
              elapsed: fc.nat({ max: DEDUPE_WINDOW_MS / 4 })
            }),
            { maxLength: 60 }
          ),
          (reports) => {
            const { value, calls, clock } = sink();
            const reporter = new OpenApiValidationReporter(value);
            const written: { at: number; key: string }[] = [];
            for (const report of reports) {
              clock.now += report.elapsed;
              const before = calls.log.length;
              reporter.reportUnlistedResponseKeys(
                { ...context, ...report },
                report.paths
              );
              if (calls.log.length > before) {
                written.push({
                  at: clock.now,
                  key: `${report.operationId} ${report.statusCode}`
                });
              }
            }
            written.forEach((one, index) => {
              const again = written
                .slice(index + 1)
                .find((other) => other.key === one.key);
              if (again) {
                expect(again.at - one.at).toBeGreaterThanOrEqual(
                  DEDUPE_WINDOW_MS
                );
              }
            });
            for (const [, fields] of calls.log) {
              expect(
                (fields as { paths: string[] }).paths.length
              ).toBeLessThanOrEqual(10);
            }
          }
        )
      );
    });

    it('is not reopened when other reports fill the shared dedupe map', () => {
      const { value, calls } = sink();
      const reporter = new OpenApiValidationReporter(value);
      reporter.reportUnlistedResponseKeys(context, ['/a']);
      for (let index = 0; index <= 10_000; index++) {
        reporter.reportInternalError(`stage_${index}`, new Error('x'));
      }
      reporter.reportUnlistedResponseKeys(context, ['/a']);
      expect(
        calls.log.filter(
          ([event]) => event === 'openapi_unlisted_response_keys'
        )
      ).toHaveLength(1);
    });

    it('logs only well-formed key paths, sorted, at most ten', () => {
      const { value, calls } = sink();
      const many = Array.from({ length: 15 }, (_, index) => `/k${index + 10}`);
      new OpenApiValidationReporter(value).reportUnlistedResponseKeys(context, [
        '/value-not-for-logs',
        '/a/value not for logs',
        'no-leading-slash',
        '/a//b',
        '/',
        '',
        42,
        null,
        '/b/*/<key>',
        ...many
      ]);
      const paths = (calls.log[0][1] as { paths: string[] }).paths;
      expect(paths).toHaveLength(10);
      expect(paths[0]).toBe('/b/*/<key>');
      expect(JSON.stringify(calls.log)).not.toContain('value');
    });

    it('never logs a path that is not identifiers, * or <key>', () => {
      fc.assert(
        fc.property(fc.array(fc.string()), (paths) => {
          const { value, calls } = sink();
          new OpenApiValidationReporter(value).reportUnlistedResponseKeys(
            context,
            paths
          );
          for (const [, fields] of calls.log) {
            for (const path of (fields as { paths: string[] }).paths) {
              expect(path).toMatch(
                /^(\/([A-Za-z_][A-Za-z0-9_]{0,63}|\*|<key>))+$/
              );
            }
          }
        })
      );
    });
  });

  it('reports loaded validators at info level', () => {
    const { value, calls } = sink();
    new OpenApiValidationReporter(value).reportValidatorsLoaded({
      operations: 2,
      requestValidators: 3,
      responseValidators: 2
    });
    expect(calls.info).toEqual([
      [
        'openapi_validators_loaded',
        { operations: 2, requestValidators: 3, responseValidators: 2 }
      ]
    ]);
    expect(calls.log).toEqual([]);
  });

  it('never throws when the sink fails', () => {
    const failing: OpenApiReportSink = {
      log: () => {
        throw new Error('log');
      },
      info: () => {
        throw new Error('info');
      },
      emf: () => undefined,
      sentry: () => undefined,
      now: () => 0
    };
    expect(() =>
      new OpenApiValidationReporter(failing).reportInternalError(
        'x',
        new Error()
      )
    ).not.toThrow();
  });
});

describe('defaultReportSink', () => {
  const logger = Logger.get('OPENAPI_VALIDATION');
  const previousSwitch = process.env.OPENAPI_DRIFT_SENTRY;

  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(Sentry.withScope).mockClear();
    jest.mocked(Sentry.captureMessage).mockClear();
    if (previousSwitch === undefined) {
      delete process.env.OPENAPI_DRIFT_SENTRY;
    } else {
      process.env.OPENAPI_DRIFT_SENTRY = previousSwitch;
    }
  });

  it('keeps the event name first when the fields carry a message', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    const fields = { operationId: 'getThing', message: 'must be integer' };
    defaultReportSink().log('openapi_contract_mismatch', fields);
    defaultReportSink().info('openapi_validators_loaded', { operations: 1 });
    expect(warn).toHaveBeenCalledWith(
      `openapi_contract_mismatch ${JSON.stringify(fields)}`
    );
    expect(info).toHaveBeenCalledWith(
      'openapi_validators_loaded {"operations":1}'
    );
  });

  it.each([undefined, '', 'off', 'ON', 'yes'])(
    'sends nothing to Sentry with a DSN configured and the switch %j',
    async (value) => {
      if (value === undefined) {
        delete process.env.OPENAPI_DRIFT_SENTRY;
      } else {
        process.env.OPENAPI_DRIFT_SENTRY = value;
      }
      defaultReportSink().sentry('message', ['getThing'], {}, {});
      await new Promise((resolve) => setImmediate(resolve));
      expect(Sentry.withScope).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    }
  );

  it('sends nothing with the switch on and no Redis client', async () => {
    process.env.OPENAPI_DRIFT_SENTRY = 'on';
    expect(() =>
      defaultReportSink().sentry('message', ['getThing'], {}, {})
    ).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(Sentry.withScope).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });
});
