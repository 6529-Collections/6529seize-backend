// For tests only. Route tests that run through the generated router with
// OPENAPI_REQUEST_VALIDATION=log and a response sample rate of 1 call
// `failOnResponseMismatches()` once at the top of the file: a test whose
// response does not match openapi.yaml then fails, unless it calls
// `allowResponseMismatches()` because it sends a wrong body on purpose.
//
// It counts what the reporter is handed, one record per mismatch, as the EMF
// counter does; the detailed log line is written once per 10 minutes per
// mismatch. It reads no output, so it also works in a suite that captures
// stdout itself.
//
// A test also fails when the checks themselves fail (an internal validation
// error, or validators that cannot load): a guard that cannot validate is
// blind. `allowInternalErrors()` is for a test that breaks them on purpose.
// It fails, too, on response keys the spec does not list: the spec follows
// the code, so a key the route sends belongs in the spec, and a key the
// route never sends does not belong in the fixture. `allowUnlistedKeys()` is
// for a test that sends one on purpose.
//
// Request verdicts are recorded (`requestVerdicts()`), not failed on: many
// tests send a request the spec refuses on purpose. So is every response the
// checks validated (`responsesChecked()`), so a test can show that they ran.

import {
  classifyRequest,
  type OpenApiMismatch,
  type OpenApiOutcome,
  OpenApiValidationReporter
} from '@/api/openapi-validation/openapi-validation-reporter';

const MAX_ERROR_MESSAGE_LENGTH = 200;

export interface ResponseMismatch {
  readonly operationId: string;
  readonly path: string;
  readonly keyword: string;
  readonly status: number;
}

export interface InternalValidationError {
  readonly stage: string;
  readonly error: string;
  readonly message: string;
}

export interface UnlistedResponseKeys {
  readonly operationId: string;
  readonly status: number;
  readonly paths: string[];
}

/** A response the checks validated against the spec. */
export interface CheckedResponse {
  readonly operationId: string;
  readonly status: number;
}

/** A finished request as the reporter classifies it. */
export interface RequestVerdict {
  readonly operationId: string;
  readonly status: number;
  /** `undefined` when the request is fine and nothing is reported. */
  readonly outcome: OpenApiOutcome | undefined;
  readonly mismatch?: OpenApiMismatch;
}

function internalErrorOf(
  stage: string,
  error: unknown
): InternalValidationError {
  return error instanceof Error
    ? {
        stage,
        error: error.name,
        message: error.message.slice(0, MAX_ERROR_MESSAGE_LENGTH)
      }
    : { stage, error: typeof error, message: '' };
}

/** Why the current test fails, or `undefined` when it passes. */
export function responseGuardFailure(state: {
  readonly mismatches: ReadonlyArray<ResponseMismatch>;
  readonly mismatchesAllowed: boolean;
  readonly internalErrors: ReadonlyArray<InternalValidationError>;
  readonly internalErrorsAllowed: boolean;
  readonly unlistedKeys: ReadonlyArray<UnlistedResponseKeys>;
  readonly unlistedKeysAllowed: boolean;
}): string | undefined {
  const reasons: string[] = [];
  if (!state.mismatchesAllowed && state.mismatches.length) {
    reasons.push(
      `The response does not match openapi.yaml: ${JSON.stringify(state.mismatches)}. Fix the handler or the spec, or call allowResponseMismatches() in a test that sends a wrong body on purpose.`
    );
  }
  if (!state.internalErrorsAllowed && state.internalErrors.length) {
    reasons.push(
      `OpenAPI validation could not check this test: ${JSON.stringify(state.internalErrors)}. Fix what stops it, or call allowInternalErrors() in a test that breaks the checks on purpose.`
    );
  }
  if (!state.unlistedKeysAllowed && state.unlistedKeys.length) {
    reasons.push(
      `The response has keys openapi.yaml does not list: ${JSON.stringify(state.unlistedKeys)}. List a key the route sends in the spec, drop a key it never sends from the fixture, or call allowUnlistedKeys() in a test that sends one on purpose.`
    );
  }
  return reasons.length ? reasons.join('\n') : undefined;
}

export interface ResponseMismatchWatch {
  /** The mismatches the current test produced so far. */
  seen(): ResponseMismatch[];
  /** The current test sends a body that breaks the spec on purpose. */
  allowResponseMismatches(): void;
  /** The checks' own failures in the current test so far. */
  internalErrors(): InternalValidationError[];
  /** The current test breaks the checks on purpose. */
  allowInternalErrors(): void;
  /** Response keys the spec does not list, in the current test so far. */
  unlistedKeys(): UnlistedResponseKeys[];
  /** The current test sends a response key the spec does not list on purpose. */
  allowUnlistedKeys(): void;
  /** Every finished request's verdict in the current test so far. */
  requestVerdicts(): RequestVerdict[];
  /** Every response validated against the spec in the current test so far. */
  responsesChecked(): CheckedResponse[];
}

interface Recorder {
  mismatch(mismatch: ResponseMismatch): void;
  internalError(error: InternalValidationError): void;
  unlistedKeys(keys: UnlistedResponseKeys): void;
  requestVerdict(verdict: RequestVerdict): void;
  checkedResponse(response: CheckedResponse): void;
}

/** Spies that record what the reporter is handed and still let it report. */
function watchReporter(record: Recorder): jest.SpyInstance[] {
  const reporter = OpenApiValidationReporter.prototype;
  const reportRequest = reporter.reportRequest;
  const reportResponseMismatches = reporter.reportResponseMismatches;
  const reportInternalError = reporter.reportInternalError;
  const reportValidatorsUnavailable = reporter.reportValidatorsUnavailable;
  const reportUnlistedResponseKeys = reporter.reportUnlistedResponseKeys;
  return [
    jest.spyOn(reporter, 'reportRequest').mockImplementation(function (
      this: OpenApiValidationReporter,
      context,
      request,
      joiRejection
    ) {
      reportRequest.call(this, context, request, joiRejection);
      record.requestVerdict({
        operationId: context.operationId,
        status: context.statusCode,
        outcome: classifyRequest({
          operationId: context.operationId,
          requestValid: request.valid,
          reviewedLeniency: request.reviewedLeniency,
          statusCode: context.statusCode,
          joiRejection
        }),
        ...(request.mismatch ? { mismatch: request.mismatch } : {})
      });
    }),
    jest
      .spyOn(reporter, 'reportResponseMismatches')
      .mockImplementation(function (
        this: OpenApiValidationReporter,
        context,
        mismatches
      ) {
        // Called for every validated response, with no mismatches too.
        record.checkedResponse({
          operationId: context.operationId,
          status: context.statusCode
        });
        for (const mismatch of mismatches) {
          record.mismatch({
            operationId: context.operationId,
            path: mismatch.path,
            keyword: mismatch.keyword,
            status: context.statusCode
          });
        }
        reportResponseMismatches.call(this, context, mismatches);
      }),
    jest.spyOn(reporter, 'reportInternalError').mockImplementation(function (
      this: OpenApiValidationReporter,
      stage,
      error
    ) {
      record.internalError(internalErrorOf(stage, error));
      reportInternalError.call(this, stage, error);
    }),
    jest
      .spyOn(reporter, 'reportValidatorsUnavailable')
      .mockImplementation(function (this: OpenApiValidationReporter, error) {
        record.internalError(internalErrorOf('validators_unavailable', error));
        reportValidatorsUnavailable.call(this, error);
      }),
    jest
      .spyOn(reporter, 'reportUnlistedResponseKeys')
      .mockImplementation(function (
        this: OpenApiValidationReporter,
        context,
        paths
      ) {
        if (paths.length) {
          record.unlistedKeys({
            operationId: context.operationId,
            status: context.statusCode,
            paths: paths.map(String)
          });
        }
        reportUnlistedResponseKeys.call(this, context, paths);
      })
  ];
}

export function failOnResponseMismatches(): ResponseMismatchWatch {
  let seen: ResponseMismatch[] = [];
  let internalErrors: InternalValidationError[] = [];
  let unlistedKeys: UnlistedResponseKeys[] = [];
  let requestVerdicts: RequestVerdict[] = [];
  let responsesChecked: CheckedResponse[] = [];
  let allowed = false;
  let internalErrorsAllowed = false;
  let unlistedKeysAllowed = false;
  let spies: jest.SpyInstance[] = [];

  beforeEach(() => {
    seen = [];
    internalErrors = [];
    unlistedKeys = [];
    requestVerdicts = [];
    responsesChecked = [];
    allowed = false;
    internalErrorsAllowed = false;
    unlistedKeysAllowed = false;
    spies = watchReporter({
      mismatch: (mismatch) => seen.push(mismatch),
      internalError: (error) => internalErrors.push(error),
      unlistedKeys: (keys) => unlistedKeys.push(keys),
      requestVerdict: (verdict) => requestVerdicts.push(verdict),
      checkedResponse: (response) => responsesChecked.push(response)
    });
  });

  // No wait here: the reporter runs in the response's `finish` listener,
  // before the client has read the body, and an extra tick lets a pooled
  // connection from a test that left a body unread reset the next request.
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies = [];
    const failure = responseGuardFailure({
      mismatches: seen,
      mismatchesAllowed: allowed,
      internalErrors,
      internalErrorsAllowed,
      unlistedKeys,
      unlistedKeysAllowed
    });
    if (failure) throw new Error(failure);
  });

  return {
    seen: () => [...seen],
    allowResponseMismatches: () => {
      allowed = true;
    },
    internalErrors: () => [...internalErrors],
    allowInternalErrors: () => {
      internalErrorsAllowed = true;
    },
    unlistedKeys: () => [...unlistedKeys],
    allowUnlistedKeys: () => {
      unlistedKeysAllowed = true;
    },
    requestVerdicts: () => [...requestVerdicts],
    responsesChecked: () => [...responsesChecked]
  };
}
