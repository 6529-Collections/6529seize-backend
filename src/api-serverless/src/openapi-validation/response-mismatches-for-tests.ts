// For tests only. Route tests that run through the generated router with
// OPENAPI_REQUEST_VALIDATION=log and a response sample rate of 1 call
// `failOnResponseMismatches()` once at the top of the file: a test whose
// response does not match openapi.yaml then fails, unless it calls
// `allowResponseMismatches()` because it sends a wrong body on purpose.
//
// It counts the EMF lines the reporter writes for every mismatch, not the
// detailed log line, which is written once per 10 minutes per mismatch.
//
// A test also fails when the checks themselves fail (an internal validation
// error, or validators that cannot load): a guard that cannot validate is
// blind. `allowInternalErrors()` is for a test that breaks them on purpose.
// Response keys the spec does not list are recorded (`unlistedKeys()`), not
// failed on.

import { OpenApiValidationReporter } from '@/api/openapi-validation/openapi-validation-reporter';

const EMF_TYPE = '"_type":"6529.openapi_contract_drift.v1"';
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

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parsed(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    // Not a whole EMF line (a prefix, or split across writes): not ours.
    return undefined;
  }
}

function responseMismatchOf(line: string): ResponseMismatch | undefined {
  if (!line.includes(EMF_TYPE)) return undefined;
  const fields = parsed(line);
  if (fields?.Outcome !== 'response_mismatch') return undefined;
  return {
    operationId: text(fields.OperationId),
    path: text(fields.Path),
    keyword: text(fields.Keyword),
    status: Number(fields.Status)
  };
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
}

function watchReporter(record: {
  internalError(error: InternalValidationError): void;
  unlistedKeys(keys: UnlistedResponseKeys): void;
}): jest.SpyInstance[] {
  const reporter = OpenApiValidationReporter.prototype;
  const reportInternalError = reporter.reportInternalError;
  const reportValidatorsUnavailable = reporter.reportValidatorsUnavailable;
  const reportUnlistedResponseKeys = reporter.reportUnlistedResponseKeys;
  return [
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
  let allowed = false;
  let internalErrorsAllowed = false;
  let spies: jest.SpyInstance[] = [];

  beforeEach(() => {
    seen = [];
    internalErrors = [];
    unlistedKeys = [];
    allowed = false;
    internalErrorsAllowed = false;
    const original = process.stdout.write.bind(process.stdout);
    spies = [
      jest.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: unknown,
        ...rest: unknown[]
      ) => {
        if (typeof chunk === 'string') {
          for (const line of chunk.split('\n')) {
            const mismatch = responseMismatchOf(line);
            if (mismatch) seen.push(mismatch);
          }
        }
        return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stdout.write),
      ...watchReporter({
        internalError: (error) => internalErrors.push(error),
        unlistedKeys: (keys) => unlistedKeys.push(keys)
      })
    ];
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
      internalErrorsAllowed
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
    unlistedKeys: () => [...unlistedKeys]
  };
}
