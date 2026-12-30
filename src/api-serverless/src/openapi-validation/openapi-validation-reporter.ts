import { Logger } from '@/logging';
import { sendDriftToSentry } from '@/api/openapi-validation/openapi-drift-sentry';
import {
  isLogOnlyJoiRejection,
  isRefusedUnknownQueryKey
} from '@/api/openapi-validation/openapi-joi-rules';
import {
  MAX_UNLISTED_KEY_PATHS,
  UNLISTED_KEY_PATH
} from '@/api/openapi-validation/openapi-unlisted-keys';
import type { OpenApiValidationError } from '@/api/openapi-validation/openapi-validation.types';

// Reports what the contract checks found. Everything here is synchronous
// (it runs in the response's `finish` listener) and never throws; whether and
// how often drift reaches Sentry is decided in openapi-drift-sentry.ts.
// Nothing reported contains a request or response value: only operation ids,
// route templates, spec keywords, normalized paths and Joi error types.

const logger = Logger.get('OPENAPI_VALIDATION');

export type OpenApiDirection = 'request' | 'response';

export type OpenApiOutcome =
  /** Invalid request, 2xx/3xx: the code accepts what the spec forbids. */
  | 'request_invalid_accepted'
  /**
   * Invalid request, 2xx/3xx, and every mismatch is a reviewed leniency (the
   * code bounds or replaces the value itself). EMF and log, never Sentry.
   */
  | 'request_invalid_accepted_reviewed'
  /** Invalid request, 5xx: bad input crashes the handler. */
  | 'request_invalid_server_error'
  /** Valid request, 400 from Joi with a rule the spec could express. */
  | 'request_valid_rejected'
  /** Valid request, 400 from a Joi rule the spec cannot express. Log only. */
  | 'request_valid_rejected_permanent'
  /** Valid request, 400 from a business rule. Log only. */
  | 'request_valid_rejected_business'
  /** Invalid request, 4xx: junk traffic rejected by both. Log only. */
  | 'request_invalid_rejected'
  /** A validated 200 response that does not match the spec. */
  | 'response_mismatch'
  /** A response over the size cap, not validated. */
  | 'skipped_size';

/** Outcomes that are drift: Sentry issue, structured log and EMF counter. */
const DRIFT_OUTCOMES: ReadonlySet<OpenApiOutcome> = new Set<OpenApiOutcome>([
  'request_invalid_accepted',
  'request_invalid_server_error',
  'request_valid_rejected',
  'response_mismatch'
]);

/** Outcomes counted in the EMF metric: drift plus the reviewed leniencies. */
const COUNTED_OUTCOMES: ReadonlySet<OpenApiOutcome> = new Set<OpenApiOutcome>([
  ...Array.from(DRIFT_OUTCOMES),
  'request_invalid_accepted_reviewed'
]);

export type OpenApiLocation = 'path' | 'query' | 'body' | 'response';

export interface OpenApiMismatch {
  readonly location: OpenApiLocation;
  /** Normalized instance path: indices `*`, unknown keys `<key>`. */
  readonly path: string;
  readonly keyword: string;
  readonly schemaPath: string;
  readonly message: string;
}

export interface OpenApiJoiRejection {
  readonly type: string;
  readonly path: string;
  /** The request carried no body, so Joi checked query or path. */
  readonly bodyless?: boolean;
}

export interface OpenApiReportContext {
  readonly operationId: string;
  readonly method: string;
  readonly route: string;
  readonly statusCode: number;
}

export interface OpenApiReportSink {
  /** Warning-level log line. */
  log(event: string, fields: Record<string, unknown>): void;
  /** Info-level log line. */
  info(event: string, fields: Record<string, unknown>): void;
  emf(line: string): void;
  sentry(
    message: string,
    fingerprint: string[],
    tags: Record<string, string>,
    context: Record<string, unknown>
  ): void;
  now(): number;
}

export const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const MAX_DEDUPE_KEYS = 10_000;
const METRIC_NAMESPACE = '6529/Api';
const METRIC_NAME = 'OpenApiContractDrift';

/** Classifies a request once its response has finished. */
export function classifyRequest(input: {
  readonly operationId: string;
  readonly requestValid: boolean;
  /** Every mismatch in the invalid request is a reviewed leniency. */
  readonly reviewedLeniency?: boolean;
  readonly statusCode: number;
  readonly joiRejection?: OpenApiJoiRejection;
}): OpenApiOutcome | undefined {
  const { statusCode } = input;
  if (!input.requestValid) {
    if (statusCode < 400) {
      return input.reviewedLeniency
        ? 'request_invalid_accepted_reviewed'
        : 'request_invalid_accepted';
    }
    if (statusCode >= 500) return 'request_invalid_server_error';
    return 'request_invalid_rejected';
  }
  if (statusCode !== 400) return undefined;
  const joi = input.joiRejection;
  if (!joi) return 'request_valid_rejected_business';
  return isLogOnlyJoiRejection(input.operationId, joi.type, joi.path) ||
    isRefusedUnknownQueryKey(joi)
    ? 'request_valid_rejected_permanent'
    : 'request_valid_rejected';
}

/** Whether a status code is listed under the operation's `responses`. */
export function isDocumentedStatus(
  statusCodes: ReadonlyArray<string>,
  statusCode: number
): boolean {
  const code = String(statusCode);
  return statusCodes.some(
    (documented) =>
      documented === 'default' ||
      documented === code ||
      documented.toUpperCase() === `${code.charAt(0)}XX`
  );
}

function unescapePointer(segment: string): string {
  return segment.replace(/~[01]/g, (escape) => (escape === '~1' ? '/' : '~'));
}

/**
 * An Ajv instance path without data: array indices become `*`, and any key
 * that is not a property or parameter name from the spec becomes `<key>`.
 */
export function normalizeInstancePath(
  instancePath: string,
  knownNames: ReadonlySet<string>
): string {
  if (!instancePath) return '';
  return instancePath
    .split('/')
    .slice(1)
    .map((raw) => {
      const segment = unescapePointer(raw);
      if (/^\d+$/.test(segment)) return '/*';
      return knownNames.has(segment) ? `/${segment}` : '/<key>';
    })
    .join('');
}

const SAFE_PARAM = /^[\w.-]{1,100}$/;

function safeParam(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_PARAM.test(value)
    ? value
    : undefined;
}

/** A short message built from spec values only (never from the data). */
function describe(error: OpenApiValidationError): string {
  const params = error.params ?? {};
  switch (error.keyword) {
    case 'type': {
      const type = params.type;
      const types = Array.isArray(type)
        ? type.filter((item) => safeParam(item)).join(',')
        : safeParam(type);
      return `must be ${types ?? 'another type'}`;
    }
    case 'format':
      return `must match format ${safeParam(params.format) ?? '(unknown)'}`;
    case 'required':
      return 'is missing a required property';
    case 'enum':
      return 'must be one of the allowed values';
    case 'additionalProperties':
      return 'must not have additional properties';
    default:
      return `fails ${error.keyword}`;
  }
}

/** Turns Ajv errors into mismatches, one per distinct path and keyword. */
export function toMismatches(
  errors: ReadonlyArray<OpenApiValidationError>,
  location:
    | OpenApiLocation
    | ((error: OpenApiValidationError) => {
        location: OpenApiLocation;
        instancePath: string;
      }),
  knownNames: ReadonlySet<string>,
  limit: number
): OpenApiMismatch[] {
  const seen = new Set<string>();
  const mismatches: OpenApiMismatch[] = [];
  for (const error of errors) {
    const located =
      typeof location === 'function'
        ? location(error)
        : { location, instancePath: error.instancePath };
    let path = normalizeInstancePath(located.instancePath, knownNames);
    const missing = safeParam(error.params?.missingProperty);
    if (error.keyword === 'required' && missing) {
      path = `${path}/${knownNames.has(missing) ? missing : '<key>'}`;
    }
    const key = `${located.location}\u0000${path}\u0000${error.keyword}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mismatches.push({
      location: located.location,
      path,
      keyword: error.keyword,
      schemaPath: error.schemaPath.replace(/\/\d+(?=\/|$)/g, '/*'),
      message: describe(error)
    });
    if (mismatches.length >= limit) break;
  }
  return mismatches;
}

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b);
}

/** Distinct well-formed key paths, sorted; anything else is dropped. */
function unlistedKeyPaths(paths: ReadonlyArray<unknown>): string[] {
  const valid = paths.filter(
    (path): path is string =>
      typeof path === 'string' && UNLISTED_KEY_PATH.test(path)
  );
  return Array.from(new Set(valid))
    .sort(compareStrings)
    .slice(0, MAX_UNLISTED_KEY_PATHS);
}

/** An error's class name only; messages can carry values. */
function errorName(error: unknown): string {
  // Duck-typed: errors from another realm (VM contexts) are not instanceof
  // this realm's Error.
  const name =
    typeof error === 'object' && error !== null
      ? (error as { name?: unknown }).name
      : undefined;
  return typeof name === 'string' && /^\w{1,64}$/.test(name) ? name : 'unknown';
}

/**
 * `event {json}` as one string. Passing the fields as a separate argument lets
 * winston merge them into the log entry, where a `message` field replaces the
 * event name.
 */
function logLine(event: string, fields: Record<string, unknown>): string {
  return `${event} ${JSON.stringify(fields)}`;
}

export function defaultReportSink(): OpenApiReportSink {
  return {
    log: (event, fields) => logger.warn(logLine(event, fields)),
    info: (event, fields) => logger.info(logLine(event, fields)),
    emf: (line) => {
      process.stdout.write(`${line}\n`);
    },
    sentry: (message, fingerprint, tags, context) =>
      sendDriftToSentry({ message, fingerprint, tags, context }),
    now: () => Date.now()
  };
}

export class OpenApiValidationReporter {
  private readonly lastLogged = new Map<string, number>();
  /**
   * Unlisted-key reports, by operation and status only. Kept apart so other
   * reports filling `lastLogged` never reopen them early.
   */
  private readonly lastUnlistedLogged = new Map<string, number>();

  constructor(private readonly sink: OpenApiReportSink = defaultReportSink()) {}

  /** The detailed event at most once per key per window, per container. */
  private shouldLog(key: string, seen = this.lastLogged): boolean {
    const now = this.sink.now();
    const last = seen.get(key);
    if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return false;
    if (seen.size >= MAX_DEDUPE_KEYS) seen.clear();
    seen.set(key, now);
    return true;
  }

  private emf(
    context: OpenApiReportContext,
    direction: OpenApiDirection,
    outcome: OpenApiOutcome,
    fields: {
      location?: OpenApiLocation;
      path?: string;
      keyword?: string;
      joiType?: string;
    }
  ): void {
    this.sink.emf(
      JSON.stringify({
        _type: '6529.openapi_contract_drift.v1',
        _aws: {
          Timestamp: this.sink.now(),
          CloudWatchMetrics: [
            {
              Namespace: METRIC_NAMESPACE,
              Dimensions: [['Direction', 'Outcome']],
              Metrics: [{ Name: METRIC_NAME, Unit: 'Count' }]
            }
          ]
        },
        Direction: direction,
        Outcome: outcome,
        OperationId: context.operationId,
        Method: context.method,
        Route: context.route,
        Status: context.statusCode,
        Location: fields.location ?? null,
        Path: fields.path ?? null,
        Keyword: fields.keyword ?? null,
        JoiType: fields.joiType ?? null,
        [METRIC_NAME]: 1
      })
    );
  }

  private report(
    context: OpenApiReportContext,
    direction: OpenApiDirection,
    outcome: OpenApiOutcome,
    detail: { mismatch?: OpenApiMismatch; joi?: OpenApiJoiRejection }
  ): void {
    const { mismatch, joi } = detail;
    const path = mismatch?.path ?? joi?.path ?? '';
    const keyword = mismatch?.keyword ?? joi?.type ?? '';
    const drift = DRIFT_OUTCOMES.has(outcome);
    if (COUNTED_OUTCOMES.has(outcome)) {
      this.emf(context, direction, outcome, {
        location: mismatch?.location,
        path,
        keyword: mismatch?.keyword,
        joiType: joi?.type
      });
    }
    const key = [
      context.operationId,
      direction,
      outcome,
      mismatch?.location ?? '',
      path,
      keyword
    ].join('\u0000');
    if (!this.shouldLog(key)) return;
    const fields: Record<string, unknown> = {
      operationId: context.operationId,
      method: context.method,
      route: context.route,
      direction,
      outcome,
      status: context.statusCode,
      ...(mismatch
        ? {
            location: mismatch.location,
            instancePath: mismatch.path,
            keyword: mismatch.keyword,
            schemaPath: mismatch.schemaPath,
            message: mismatch.message
          }
        : {}),
      ...(joi ? { joiType: joi.type, joiPath: joi.path } : {})
    };
    this.sink.log('openapi_contract_mismatch', fields);
    if (!drift) return;
    const where = mismatch
      ? `${mismatch.location} ${mismatch.path || '/'} ${mismatch.keyword}`
      : `Joi ${joi?.type ?? ''} ${joi?.path ?? ''}`.trimEnd();
    this.sink.sentry(
      `OpenAPI ${direction} ${outcome}: ${context.operationId} ${where}`,
      [context.operationId, direction, outcome, keyword, path],
      {
        openapi_operation: context.operationId,
        openapi_direction: direction,
        openapi_outcome: outcome,
        route: `${context.method} ${context.route}`
      },
      fields
    );
  }

  /** A finished request: classify it and report what is not fine. */
  reportRequest(
    context: OpenApiReportContext,
    request: {
      valid: boolean;
      mismatch?: OpenApiMismatch;
      reviewedLeniency?: boolean;
    },
    joiRejection: OpenApiJoiRejection | undefined
  ): void {
    const outcome = classifyRequest({
      operationId: context.operationId,
      requestValid: request.valid,
      reviewedLeniency: request.reviewedLeniency,
      statusCode: context.statusCode,
      joiRejection
    });
    if (!outcome) return;
    this.report(context, 'request', outcome, {
      mismatch: request.mismatch,
      joi: request.valid ? joiRejection : undefined
    });
  }

  reportResponseMismatches(
    context: OpenApiReportContext,
    mismatches: ReadonlyArray<OpenApiMismatch>
  ): void {
    for (const mismatch of mismatches) {
      this.report(context, 'response', 'response_mismatch', { mismatch });
    }
  }

  /**
   * Keys of a validated response that the spec does not list. Log-only: no
   * EMF, no Sentry. Once per container per window per operation and status,
   * with the paths of the first such response in the window, so one
   * container writes at most one per operation and status every window.
   */
  reportUnlistedResponseKeys(
    context: OpenApiReportContext,
    paths: ReadonlyArray<unknown>
  ): void {
    const listed = unlistedKeyPaths(paths);
    if (!listed.length) return;
    const key = `${context.operationId}\u0000${context.statusCode}`;
    if (!this.shouldLog(key, this.lastUnlistedLogged)) return;
    this.sink.log('openapi_unlisted_response_keys', {
      operationId: context.operationId,
      method: context.method,
      route: context.route,
      status: context.statusCode,
      paths: listed
    });
  }

  reportSkippedSize(context: OpenApiReportContext): void {
    this.emf(context, 'response', 'skipped_size', { location: 'response' });
    const key = `${context.operationId}\u0000skipped_size`;
    if (this.shouldLog(key)) {
      this.sink.log('openapi_contract_skipped', {
        operationId: context.operationId,
        method: context.method,
        route: context.route,
        direction: 'response',
        outcome: 'skipped_size'
      });
    }
  }

  reportUndocumentedStatus(context: OpenApiReportContext): void {
    const key = `${context.operationId}\u0000status\u0000${context.statusCode}`;
    if (!this.shouldLog(key)) return;
    this.sink.log('openapi_undocumented_status', {
      operationId: context.operationId,
      method: context.method,
      route: context.route,
      status: context.statusCode
    });
  }

  /** Once per container, when the validator modules load. */
  reportValidatorsLoaded(counts: {
    operations: number;
    requestValidators: number;
    responseValidators: number;
  }): void {
    try {
      this.sink.info('openapi_validators_loaded', counts);
    } catch {
      // Reporting must never reach the request path.
    }
  }

  /**
   * Once per container, when the validator modules cannot load (for example
   * a build that shipped without them). Validation then stays inert.
   */
  reportValidatorsUnavailable(error: unknown): void {
    try {
      const fields: Record<string, string> = { error: errorName(error) };
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code)) {
        fields.code = code;
      }
      this.sink.log('openapi_validators_unavailable', fields);
    } catch {
      // Reporting must never reach the request path.
    }
  }

  /** The checks' own failure, by error name only. */
  reportInternalError(stage: string, error: unknown): void {
    try {
      const name = errorName(error);
      if (this.shouldLog(`internal\u0000${stage}\u0000${name}`)) {
        this.sink.log('openapi_validation_internal_error', {
          stage,
          error: name
        });
      }
    } catch {
      // Nothing left to report to.
    }
  }
}
