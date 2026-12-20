import {
  failOnResponseMismatches,
  responseGuardFailure
} from '@/api/openapi-validation/response-mismatches-for-tests';
import {
  type OpenApiMismatch,
  type OpenApiReportSink,
  OpenApiValidationReporter
} from '@/api/openapi-validation/openapi-validation-reporter';

const watch = failOnResponseMismatches();

const context = {
  operationId: 'getThing',
  method: 'GET',
  route: '/things/{id}',
  statusCode: 200
};

function mismatchAt(path: string): OpenApiMismatch {
  return {
    location: 'response',
    path,
    keyword: 'type',
    schemaPath: '#/type',
    message: 'must be string'
  };
}

describe('failOnResponseMismatches', () => {
  it('records every response mismatch, also those the reporter does not log again', () => {
    const logs: string[] = [];
    const emf: string[] = [];
    const sameReporter = reporter((event) => logs.push(event), emf);
    sameReporter.reportResponseMismatches(context, [
      mismatchAt('/id'),
      mismatchAt('/name')
    ]);
    sameReporter.reportResponseMismatches(context, [mismatchAt('/id')]);
    expect(watch.seen()).toEqual([
      { operationId: 'getThing', path: '/id', keyword: 'type', status: 200 },
      { operationId: 'getThing', path: '/name', keyword: 'type', status: 200 },
      { operationId: 'getThing', path: '/id', keyword: 'type', status: 200 }
    ]);
    // As many as the EMF counter; the detailed line once per mismatch.
    expect(emf).toHaveLength(3);
    expect(watch.responsesChecked()).toEqual([
      { operationId: 'getThing', status: 200 },
      { operationId: 'getThing', status: 200 }
    ]);
    expect(logs).toEqual([
      'openapi_contract_mismatch',
      'openapi_contract_mismatch'
    ]);
    watch.allowResponseMismatches();
  });

  it('records mismatches while the test captures stdout itself', () => {
    const write = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      new OpenApiValidationReporter().reportResponseMismatches(context, [
        mismatchAt('/id')
      ]);
    } finally {
      write.mockRestore();
    }
    expect(watch.seen()).toEqual([
      { operationId: 'getThing', path: '/id', keyword: 'type', status: 200 }
    ]);
    watch.allowResponseMismatches();
  });

  it('records a validated response with no mismatches as checked', () => {
    reporter().reportResponseMismatches(context, []);
    expect(watch.responsesChecked()).toEqual([
      { operationId: 'getThing', status: 200 }
    ]);
    expect(watch.seen()).toEqual([]);
  });

  it('records request verdicts without failing the test', () => {
    const query = { ...mismatchAt('/limit'), location: 'query' as const };
    reporter().reportRequest(context, { valid: true }, undefined);
    reporter().reportRequest(
      context,
      { valid: false, mismatch: query },
      undefined
    );
    reporter().reportRequest(
      { ...context, statusCode: 400 },
      { valid: false, mismatch: query },
      { type: 'number.base', path: 'limit' }
    );
    expect(watch.requestVerdicts()).toEqual([
      { operationId: 'getThing', status: 200, outcome: undefined },
      {
        operationId: 'getThing',
        status: 200,
        outcome: 'request_invalid_accepted',
        mismatch: query
      },
      {
        operationId: 'getThing',
        status: 400,
        outcome: 'request_invalid_rejected',
        mismatch: query
      }
    ]);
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

  it('records unlisted response keys', () => {
    reporter().reportUnlistedResponseKeys(context, []);
    reporter().reportUnlistedResponseKeys(context, ['/data/*/extra']);
    expect(watch.unlistedKeys()).toEqual([
      { operationId: 'getThing', status: 200, paths: ['/data/*/extra'] }
    ]);
    watch.allowUnlistedKeys();
  });

  it('starts each test with nothing seen', () => {
    expect(watch.seen()).toEqual([]);
    expect(watch.internalErrors()).toEqual([]);
    expect(watch.unlistedKeys()).toEqual([]);
    expect(watch.requestVerdicts()).toEqual([]);
    expect(watch.responsesChecked()).toEqual([]);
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
  const unlisted = {
    operationId: 'getThing',
    status: 200,
    paths: ['/data/*/extra']
  };
  const clean = {
    mismatches: [],
    mismatchesAllowed: false,
    internalErrors: [],
    internalErrorsAllowed: false,
    unlistedKeys: [],
    unlistedKeysAllowed: false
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

  it('fails a test on unlisted response keys unless it allows them', () => {
    expect(
      responseGuardFailure({ ...clean, unlistedKeys: [unlisted] })
    ).toContain('The response has keys openapi.yaml does not list');
    expect(
      responseGuardFailure({
        ...clean,
        unlistedKeys: [unlisted],
        unlistedKeysAllowed: true
      })
    ).toBeUndefined();
  });

  it('allowing one kind does not allow the others', () => {
    expect(
      responseGuardFailure({
        ...clean,
        mismatches: [mismatch],
        internalErrors: [internal],
        mismatchesAllowed: true
      })
    ).toContain('OpenAPI validation could not check this test');
    expect(
      responseGuardFailure({
        ...clean,
        mismatches: [mismatch],
        unlistedKeys: [unlisted],
        mismatchesAllowed: true
      })
    ).toContain('The response has keys openapi.yaml does not list');
  });
});

function reporter(
  log: (event: string) => void = () => undefined,
  emf: string[] = []
): OpenApiValidationReporter {
  const sink: OpenApiReportSink = {
    log,
    info: () => undefined,
    emf: (line) => emf.push(line),
    sentry: () => undefined,
    now: () => 0
  };
  return new OpenApiValidationReporter(sink);
}
