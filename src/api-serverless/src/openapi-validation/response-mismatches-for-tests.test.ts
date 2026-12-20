import {
  failOnResponseMismatches,
  responseGuardFailure
} from '@/api/openapi-validation/response-mismatches-for-tests';
import {
  type OpenApiReportSink,
  OpenApiValidationReporter
} from '@/api/openapi-validation/openapi-validation-reporter';

const watch = failOnResponseMismatches();

function emf(fields: Record<string, unknown>): string {
  return `${JSON.stringify({
    _type: '6529.openapi_contract_drift.v1',
    Direction: 'response',
    OperationId: 'getThing',
    Status: 200,
    Path: '/id',
    Keyword: 'type',
    ...fields
  })}\n`;
}

describe('failOnResponseMismatches', () => {
  it('records the response mismatches a test writes', () => {
    process.stdout.write(emf({ Outcome: 'response_mismatch' }));
    expect(watch.seen()).toEqual([
      { operationId: 'getThing', path: '/id', keyword: 'type', status: 200 }
    ]);
    watch.allowResponseMismatches();
  });

  it('ignores request outcomes and other output', () => {
    process.stdout.write(emf({ Outcome: 'request_invalid_accepted' }));
    process.stdout.write(
      'openapi_contract_mismatch {"direction":"response"}\n'
    );
    expect(watch.seen()).toEqual([]);
  });

  it('skips a line that names the EMF type but does not parse', () => {
    // Cut mid-line, after the whole type marker, so the parser sees it.
    const line = emf({ Outcome: 'response_mismatch' });
    const cut = line.slice(0, line.indexOf('"Outcome"') + 15);
    expect(cut).toContain('"_type":"6529.openapi_contract_drift.v1"');
    expect(() => process.stdout.write(`prefix ${cut}\n`)).not.toThrow();
    expect(watch.seen()).toEqual([]);
  });

  it('records an internal validation error, and the reporter still logs it', () => {
    const logs: string[] = [];
    reporter((event) => logs.push(event)).reportInternalError(
      'unlisted_keys',
      new Error("Cannot find module './runtime'")
    );
    expect(watch.internalErrors()).toEqual([
      {
        stage: 'unlisted_keys',
        error: 'Error',
        message: "Cannot find module './runtime'"
      }
    ]);
    expect(logs).toEqual(['openapi_validation_internal_error']);
    watch.allowInternalErrors();
  });

  it('records validators that cannot load as an internal error', () => {
    reporter().reportValidatorsUnavailable(new TypeError('no manifest'));
    expect(watch.internalErrors()).toEqual([
      {
        stage: 'validators_unavailable',
        error: 'TypeError',
        message: 'no manifest'
      }
    ]);
    watch.allowInternalErrors();
  });

  it('records every internal error, also those the reporter does not log again', () => {
    const logs: string[] = [];
    const sameReporter = reporter((event) => logs.push(event));
    sameReporter.reportInternalError('response', new Error('a'));
    sameReporter.reportInternalError('response', new Error('a'));
    expect(watch.internalErrors()).toHaveLength(2);
    expect(logs).toHaveLength(1);
    watch.allowInternalErrors();
  });

  it('records unlisted response keys without failing the test', () => {
    const context = {
      operationId: 'getThing',
      method: 'GET',
      route: '/things/{id}',
      statusCode: 200
    };
    reporter().reportUnlistedResponseKeys(context, []);
    reporter().reportUnlistedResponseKeys(context, ['/data/*/extra']);
    expect(watch.unlistedKeys()).toEqual([
      { operationId: 'getThing', status: 200, paths: ['/data/*/extra'] }
    ]);
  });

  it('starts each test with nothing seen', () => {
    expect(watch.seen()).toEqual([]);
    expect(watch.internalErrors()).toEqual([]);
    expect(watch.unlistedKeys()).toEqual([]);
  });
});

describe('responseGuardFailure', () => {
  const mismatch = {
    operationId: 'getThing',
    path: '/id',
    keyword: 'type',
    status: 200
  };
  const internal = { stage: 'response', error: 'Error', message: 'x' };
  const clean = {
    mismatches: [],
    mismatchesAllowed: false,
    internalErrors: [],
    internalErrorsAllowed: false
  };

  it('passes a test with nothing seen', () => {
    expect(responseGuardFailure(clean)).toBeUndefined();
  });

  it('fails a test on a response mismatch unless it allows them', () => {
    expect(
      responseGuardFailure({ ...clean, mismatches: [mismatch] })
    ).toContain('The response does not match openapi.yaml');
    expect(
      responseGuardFailure({
        ...clean,
        mismatches: [mismatch],
        mismatchesAllowed: true
      })
    ).toBeUndefined();
  });

  it('fails a test on an internal validation error unless it allows them', () => {
    expect(
      responseGuardFailure({ ...clean, internalErrors: [internal] })
    ).toContain('OpenAPI validation could not check this test');
    expect(
      responseGuardFailure({
        ...clean,
        internalErrors: [internal],
        internalErrorsAllowed: true
      })
    ).toBeUndefined();
  });

  it('allowing one kind does not allow the other', () => {
    expect(
      responseGuardFailure({
        ...clean,
        mismatches: [mismatch],
        internalErrors: [internal],
        mismatchesAllowed: true
      })
    ).toContain('OpenAPI validation could not check this test');
  });
});

function reporter(
  log: (event: string) => void = () => undefined
): OpenApiValidationReporter {
  const sink: OpenApiReportSink = {
    log,
    info: () => undefined,
    emf: () => undefined,
    sentry: () => undefined,
    now: () => 0
  };
  return new OpenApiValidationReporter(sink);
}
