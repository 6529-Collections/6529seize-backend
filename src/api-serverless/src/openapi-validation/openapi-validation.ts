import type { Request, RequestHandler, Response } from 'express';
import { RequestValidationException } from '@/api/validation';
import {
  getOpenApiValidationSettings,
  isOpenApiUnlistedResponseKeysEnabled,
  type OpenApiValidationSettings
} from '@/api/openapi-validation/openapi-validation-config';
import { coerceRequestParameters } from '@/api/openapi-validation/openapi-request-coercion';
import {
  isReviewedLeniency,
  MAX_REVIEWED_LENIENCIES
} from '@/api/openapi-validation/openapi-reviewed-leniencies';
import {
  isDocumentedStatus,
  type OpenApiJoiRejection,
  type OpenApiLocation,
  type OpenApiMismatch,
  type OpenApiReportContext,
  OpenApiValidationReporter,
  toMismatches
} from '@/api/openapi-validation/openapi-validation-reporter';
import type {
  OpenApiOperationContract,
  OpenApiOperationValidators,
  OpenApiUnlistedKeysFunction,
  OpenApiValidateFunction,
  OpenApiValidationError,
  OpenApiValidatorKind,
  OpenApiValidatorName,
  OpenApiValidatorSet
} from '@/api/openapi-validation/openapi-validation.types';

// Runtime contract checks for x-6529-router operations, log-only.
//
// With OPENAPI_REQUEST_VALIDATION=off (the default) nothing here runs: the
// first middleware only calls next(), and the wrapper does exactly what the
// generated route did before, `res.send(await handler(req))`.
//
// In `log` mode the first middleware (before auth and cache) attaches the
// operation and a synchronous `finish` listener. The wrapper validates a copy
// of the request, calls the handler, and for a sampled 200 JSON response
// serializes it once, validates the parsed copy and sends that same string
// with the headers `res.json` would set. A raw route (the handler sends the
// response) is checked the same way when its operation documents a JSON body:
// the wrapper reads the body the handler's `res.end` is given, without
// changing it. The same parsed copy is walked for keys the spec does not list
// (log-only). The `finish` listener classifies and
// reports. Validation never throws into the request path, never changes
// `req`, and never changes a status code, a header or a body byte.
//
// The validators are loaded per operation and kind on first use, so a
// container pays only for the operations it validates. An operation whose
// module fails to load is reported once and then served unvalidated.

/** Responses longer than this (serialized) are not validated. */
export const MAX_VALIDATED_RESPONSE_LENGTH = 1_000_000;
/** At most this many distinct mismatches are reported per response. */
const MAX_RESPONSE_MISMATCHES = 10;
const STATE = Symbol('openapiValidation');
const NOT_MODIFIED = 304;
const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/i;
const UTF8 = /^utf-?8$/i;
const SUCCESS_STATUS = /^2\d\d$/;

interface OperationState {
  readonly operationId: string;
  readonly contract: OpenApiOperationContract;
  request?: RequestVerdict;
  joiRejection?: OpenApiJoiRejection;
  response?:
    | {
        kind: 'validated';
        mismatches: OpenApiMismatch[];
        /** Paths of keys the spec does not list; log-only. */
        unlistedKeys: string[];
      }
    | { kind: 'skipped_size' };
}

interface RequestVerdict {
  valid: boolean;
  mismatch?: OpenApiMismatch;
  /** Every mismatch is a reviewed leniency; `mismatch` is the first. */
  reviewedLeniency?: boolean;
}

type Locals = Record<string | symbol, unknown>;

export interface OpenApiValidationDependencies {
  readonly contracts: Readonly<Record<string, OpenApiOperationContract>>;
  readonly propertyNames: ReadonlySet<string>;
  readonly loadValidators: () => OpenApiValidatorSet;
  readonly reporter?: OpenApiValidationReporter;
  readonly settings?: () => OpenApiValidationSettings;
  readonly unlistedKeysEnabled?: () => boolean;
  readonly random?: () => number;
  readonly maxValidatedResponseLength?: number;
  /** For tests: the reviewed leniencies' lookup set. */
  readonly reviewedLeniencies?: ReadonlySet<string>;
}

function isPlainJsonValue(value: unknown): value is object {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** What Express's `res.json` produces for `value`, with the app's settings. */
function stringifyLikeExpress(res: Response, value: unknown): string {
  const app = res.app;
  const replacer = app?.get('json replacer');
  const spaces = app?.get('json spaces');
  const escape = app?.get('json escape');
  let json =
    replacer || spaces
      ? JSON.stringify(value, replacer, spaces)
      : JSON.stringify(value);
  if (escape && typeof json === 'string') {
    json = json.replace(/[<>&]/g, (character) => {
      switch (character) {
        case '<':
          return String.raw`\u003c`;
        case '>':
          return String.raw`\u003e`;
        default:
          return String.raw`\u0026`;
      }
    });
  }
  return json;
}

/** The text of a body given to `res.end`, or undefined when there is none. */
function endBodyText(chunk: unknown, encoding: unknown): string | undefined {
  if (typeof chunk === 'string') {
    // `res.end(chunk, callback)` writes the default encoding, UTF-8.
    return typeof encoding !== 'string' || UTF8.test(encoding)
      ? chunk
      : undefined;
  }
  return chunk instanceof Uint8Array
    ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
        'utf8'
      )
    : undefined;
}

function hasRequestBody(req: Request): boolean {
  return (
    req.headers['transfer-encoding'] !== undefined ||
    Number(req.headers['content-length'] ?? 0) > 0
  );
}

function isEmptyObject(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

function stateOf(res: Response<any>): OperationState | undefined {
  return (res.locals as Locals | undefined)?.[STATE] as
    | OperationState
    | undefined;
}

function reportContext(
  state: OperationState,
  statusCode: number
): OpenApiReportContext {
  return {
    operationId: state.operationId,
    method: state.contract.method,
    route: state.contract.route,
    statusCode
  };
}

/** Splits a params validator error into its location and the path within. */
function paramsLocation(error: OpenApiValidationError): {
  location: OpenApiLocation;
  instancePath: string;
} {
  const match = /^\/(path|query)(\/.*)?$/.exec(error.instancePath);
  return match
    ? {
        location: match[1] as OpenApiLocation,
        instancePath: match[2] ?? ''
      }
    : { location: 'query', instancePath: error.instancePath };
}

export function createOpenApiValidation(deps: OpenApiValidationDependencies) {
  const reporter = deps.reporter ?? new OpenApiValidationReporter();
  const settings = deps.settings ?? getOpenApiValidationSettings;
  const unlistedKeysEnabled =
    deps.unlistedKeysEnabled ?? isOpenApiUnlistedResponseKeysEnabled;
  const random = deps.random ?? Math.random;
  const maxLength =
    deps.maxValidatedResponseLength ?? MAX_VALIDATED_RESPONSE_LENGTH;
  /** Operations whose response this container has validated at least once. */
  const validatedOperations = new Set<string>();
  let validators: OpenApiValidatorSet | null | undefined;
  /** Each operation's module by kind; null when it failed to load. */
  const loaded: Record<
    OpenApiValidatorKind,
    Map<string, OpenApiOperationValidators | null>
  > = { request: new Map(), response: new Map() };

  function getValidators(): OpenApiValidatorSet | null {
    if (validators === undefined) {
      try {
        validators = deps.loadValidators();
        reporter.reportValidatorsLoaded({
          operations: Object.keys(deps.contracts).length,
          requestValidators: validators.requestValidators,
          responseValidators: validators.responseValidators
        });
      } catch (error) {
        // Inert from here on: requests are served exactly as with `off`.
        validators = null;
        reporter.reportValidatorsUnavailable(error);
      }
    }
    return validators;
  }

  function moduleOf(
    kind: OpenApiValidatorKind,
    operationId: string
  ): OpenApiOperationValidators | undefined {
    const set = getValidators();
    if (!set) return undefined;
    let operation = loaded[kind].get(operationId);
    if (operation === undefined) {
      try {
        operation = set.load(kind, operationId);
      } catch (error) {
        operation = null;
        reporter.reportInternalError(`load_${kind}`, error);
      }
      loaded[kind].set(operationId, operation);
    }
    return operation ?? undefined;
  }

  function validatorOf(
    kind: OpenApiValidatorKind,
    operationId: string,
    name: OpenApiValidatorName
  ): OpenApiValidateFunction | undefined {
    return moduleOf(kind, operationId)?.[name];
  }

  function onFinish(state: OperationState, res: Response): void {
    try {
      const context = reportContext(state, res.statusCode);
      if (state.request) {
        reporter.reportRequest(context, state.request, state.joiRejection);
      }
      if (state.response?.kind === 'validated') {
        reporter.reportResponseMismatches(context, state.response.mismatches);
        reporter.reportUnlistedResponseKeys(
          context,
          state.response.unlistedKeys
        );
      } else if (state.response?.kind === 'skipped_size') {
        reporter.reportSkippedSize(context);
      }
      if (
        res.statusCode !== NOT_MODIFIED &&
        !isDocumentedStatus(state.contract.statusCodes, res.statusCode)
      ) {
        reporter.reportUndocumentedStatus(context);
      }
    } catch (error) {
      reporter.reportInternalError('finish', error);
    }
  }

  /**
   * First middleware on every generated route, before auth and cache, so a
   * 401 from auth is still checked against the documented status codes.
   */
  function openApiOperation(
    operationId: string
  ): RequestHandler<any, any, any, any> {
    return (_req, res, next) => {
      if (settings().mode === 'log') {
        try {
          const contract = deps.contracts[operationId];
          // Without validators nothing is attached, so the route runs exactly
          // as with `off` (no undocumented-status or size reports either).
          if (contract && getValidators()) {
            const state: OperationState = { operationId, contract };
            res.locals.openapiOperationId = operationId;
            (res.locals as Locals)[STATE] = state;
            res.once('finish', () => onFinish(state, res));
          }
        } catch (error) {
          reporter.reportInternalError('attach', error);
        }
      }
      next();
    };
  }

  function firstMismatch(
    validate: OpenApiValidateFunction,
    location: OpenApiLocation | typeof paramsLocation
  ): OpenApiMismatch | undefined {
    return toMismatches(
      validate.errors ?? [],
      location,
      deps.propertyNames,
      1
    )[0];
  }

  /**
   * The verdict on parameters that failed validation. The request validators
   * stop at the first error, so while that error is a reviewed leniency the
   * parameter is set aside and the rest validated again: a request counts as
   * reviewed only when every error in it is. Otherwise the first error that is
   * not reviewed is the one reported. Reviewed parameters are never required
   * (the leniencies' test checks), so setting one aside cannot make it missing.
   */
  function invalidParamsVerdict(
    operationId: string,
    validate: OpenApiValidateFunction,
    params: { path: Record<string, unknown>; query: Record<string, unknown> }
  ): RequestVerdict {
    const first = firstMismatch(validate, paramsLocation);
    let mismatch = first;
    const query = { ...params.query };
    for (let round = 0; mismatch && round < MAX_REVIEWED_LENIENCIES; round++) {
      const name = reviewedQueryParameter(operationId, mismatch);
      if (name === undefined) break;
      delete query[name];
      if (validate({ path: params.path, query })) {
        return { valid: false, mismatch: first, reviewedLeniency: true };
      }
      mismatch = firstMismatch(validate, paramsLocation);
    }
    return { valid: false, mismatch };
  }

  /** The query parameter a reviewed leniency is about, if it is one. */
  function reviewedQueryParameter(
    operationId: string,
    mismatch: OpenApiMismatch
  ): string | undefined {
    const match = /^\/([^/]+)$/.exec(mismatch.path);
    if (
      mismatch.location !== 'query' ||
      !match ||
      !isReviewedLeniency(operationId, mismatch, deps.reviewedLeniencies)
    ) {
      return undefined;
    }
    return match[1];
  }

  function validateRequest(state: OperationState, req: Request): void {
    try {
      const { contract, operationId } = state;
      if (contract.validatesParams) {
        const validate = validatorOf('request', operationId, 'p');
        if (!validate) return;
        const params = coerceRequestParameters(
          req.params,
          req.query,
          contract.params
        );
        if (!validate(params)) {
          state.request = invalidParamsVerdict(operationId, validate, params);
          return;
        }
      }
      const body = req.body;
      const skipBody =
        !contract.body ||
        (!contract.body.required &&
          (body === undefined ||
            (isEmptyObject(body) && !hasRequestBody(req))));
      if (!skipBody) {
        const validate = validatorOf('request', operationId, 'b');
        if (!validate) return;
        if (!validate(body)) {
          state.request = {
            valid: false,
            mismatch: firstMismatch(validate, 'body')
          };
          return;
        }
      }
      state.request = { valid: true };
    } catch (error) {
      state.request = undefined;
      reporter.reportInternalError('request', error);
    }
  }

  function selectResponse(
    state: OperationState,
    res: Response,
    successStatus: number
  ): boolean {
    if (!state.contract.validatesResponse || res.statusCode !== successStatus) {
      return false;
    }
    if (!validatedOperations.has(state.operationId)) return true;
    const rate = settings().responseSampleRate;
    return rate > 0 && random() < rate;
  }

  function validateResponse(state: OperationState, body: string): void {
    try {
      if (body.length > maxLength) {
        // Counts as this operation's first response, so later ones are
        // sampled like any other instead of reporting every time.
        validatedOperations.add(state.operationId);
        state.response = { kind: 'skipped_size' };
        return;
      }
      const operation = moduleOf('response', state.operationId);
      const validate = operation?.r;
      if (!validate) return;
      const parsed: unknown = JSON.parse(body);
      const valid = validate(parsed);
      validatedOperations.add(state.operationId);
      state.response = {
        kind: 'validated',
        mismatches: valid
          ? []
          : toMismatches(
              validate.errors ?? [],
              'response',
              deps.propertyNames,
              MAX_RESPONSE_MISMATCHES
            ),
        unlistedKeys: listUnlistedKeys(operation.k, parsed)
      };
    } catch (error) {
      state.response = undefined;
      reporter.reportInternalError('response', error);
    }
  }

  /**
   * The module's `k` on the parsed copy, after the Ajv check, valid or not.
   * Its own failure is reported apart and keeps the Ajv result. Skipped
   * while OPENAPI_UNLISTED_RESPONSE_KEYS is `off`, read on every response.
   */
  function listUnlistedKeys(
    list: OpenApiUnlistedKeysFunction | undefined,
    parsed: unknown
  ): string[] {
    if (typeof list !== 'function') return [];
    try {
      if (!unlistedKeysEnabled()) return [];
      const paths: unknown = list(parsed);
      return Array.isArray(paths) ? paths : [];
    } catch (error) {
      reporter.reportInternalError('unlisted_keys', error);
      return [];
    }
  }

  function recordRejection(
    state: OperationState,
    req: Request,
    error: unknown
  ): void {
    try {
      if (error instanceof RequestValidationException) {
        // Without a body, a key Joi refused can only be in the query.
        const bodyless =
          !hasRequestBody(req) &&
          (req.body === undefined || isEmptyObject(req.body));
        state.joiRejection = {
          type: error.joiType,
          path: error.joiPath,
          ...(bodyless ? { bodyless: true } : {})
        };
      }
    } catch (error_) {
      reporter.reportInternalError('rejection', error_);
    }
  }

  function sendResult(
    state: OperationState,
    res: Response,
    result: unknown,
    successStatus: number
  ): void {
    let selected = false;
    try {
      selected =
        isPlainJsonValue(result) && selectResponse(state, res, successStatus);
    } catch (error) {
      reporter.reportInternalError('select', error);
    }
    if (!selected) {
      res.send(result);
      return;
    }
    let body: string;
    try {
      body = stringifyLikeExpress(res, result);
    } catch {
      // Express fails the same way inside res.send; let it.
      res.send(result);
      return;
    }
    validateResponse(state, body);
    // Exactly what res.json does after serializing.
    if (!res.get('Content-Type')) {
      res.set('Content-Type', 'application/json');
    }
    res.send(body);
  }

  /** Set only after the handler returns, so a thrown error keeps its own status. */
  function setSuccessStatus(res: Response, successStatus: number): void {
    if (successStatus !== 200) {
      res.status(successStatus);
    }
  }

  /**
   * Wrapper for a generated JSON route: `res.send(await handler(req))`, with
   * the operation's documented success status when it is not 200.
   */
  async function runOpenApiOperation<ResBody>(
    req: Request<any, any, any, any, any>,
    res: Response<ResBody>,
    handler: () => Promise<NoInfer<ResBody>> | NoInfer<ResBody>,
    successStatus = 200
  ): Promise<void> {
    const state = stateOf(res);
    if (!state) {
      const result = await handler();
      setSuccessStatus(res, successStatus);
      res.send(result);
      return;
    }
    validateRequest(state, req as Request);
    let result: ResBody;
    try {
      result = await handler();
    } catch (error) {
      recordRejection(state, req as Request, error);
      throw error;
    }
    setSuccessStatus(res, successStatus);
    sendResult(state, res, result, successStatus);
  }

  /**
   * Like selectResponse, for the status a raw handler sends itself: the
   * operation's one documented 2xx, whose JSON body the validator checks.
   */
  function selectRawResponse(state: OperationState, res: Response): boolean {
    const status = String(res.statusCode);
    if (
      !SUCCESS_STATUS.test(status) ||
      !state.contract.statusCodes.includes(status)
    ) {
      return false;
    }
    if (!validatedOperations.has(state.operationId)) return true;
    const rate = settings().responseSampleRate;
    return rate > 0 && random() < rate;
  }

  /**
   * The JSON body a raw handler ends a success response with, selected like
   * a JSON route's. Bodies that are not JSON, or not written in one piece,
   * are not checked.
   */
  function checkRawBody(
    state: OperationState,
    res: Response,
    chunk: unknown,
    encoding: unknown
  ): void {
    try {
      const contentType = res.get('Content-Type');
      if (
        res.headersSent ||
        typeof contentType !== 'string' ||
        !JSON_CONTENT_TYPE.test(contentType)
      ) {
        return;
      }
      if (!selectRawResponse(state, res)) return;
      const body = endBodyText(chunk, encoding);
      if (body !== undefined) {
        validateResponse(state, body);
      }
    } catch (error) {
      reporter.reportInternalError('raw_response', error);
    }
  }

  /**
   * For a raw route whose operation documents a JSON success body: reads what the
   * handler's first `res.end` is given and passes every argument on, as the
   * request cache does. Nothing sent changes.
   */
  function observeRawResponse(state: OperationState, res: Response): void {
    if (!state.contract.validatesResponse) return;
    const end = res.end;
    res.end = function (this: Response, ...args: unknown[]) {
      res.end = end;
      checkRawBody(state, res, args[0], args[1]);
      return (end as (...endArgs: unknown[]) => Response).apply(this, args);
    } as Response['end'];
  }

  /** Wrapper for a generated raw route (the handler writes the response). */
  async function runOpenApiRawOperation(
    req: Request<any, any, any, any, any>,
    res: Response<any>,
    handler: () => unknown
  ): Promise<void> {
    const state = stateOf(res);
    if (!state) {
      await handler();
      return;
    }
    validateRequest(state, req as Request);
    observeRawResponse(state, res);
    try {
      await handler();
    } catch (error) {
      recordRejection(state, req as Request, error);
      throw error;
    }
  }

  return { openApiOperation, runOpenApiOperation, runOpenApiRawOperation };
}
