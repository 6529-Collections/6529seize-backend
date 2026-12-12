import { metricEnvironment } from '@/api/waves/wave-cache-metrics';
import { routeLabelOf } from '@/api/route-templates';
import { Logger } from '@/logging';
import { RequestSqlTotals } from '@/logger-context';
import { redactProviderSecrets } from '@/provider-secret-redaction';

const logger = Logger.get('API_REQUEST_METRICS');

/** `_type` of the request record; Logs Insights: `filter _type = "6529.api.request.v1"`. */
export const API_REQUEST_RECORD_TYPE = '6529.api.request.v1';
export const API_REQUEST_METRICS_NAMESPACE = '6529/Api';

export const PREFLIGHT_ROUTE_LABEL = 'OPTIONS (preflight)';
export const RATE_LIMITED_ROUTE_LABEL = '(rate limited)';
export const UNMATCHED_ROUTE_LABEL = '(unmatched)';

const LINE_SEPARATORS = /[\u2028\u2029]/g;

/**
 * The most characters (UTF-16 code units) the record keeps of each caller
 * field. A country is two capital letters or nothing.
 */
export const CALLER_FIELD_MAX_LENGTHS = Object.freeze({
  Ip: 45,
  UserAgent: 256,
  Origin: 200,
  Referer: 300
});

const COUNTRY_CODE = /^[A-Z]{2}$/;

/**
 * The caller's network data as the request carried it. `userAgent`, `origin`
 * and `referer` are whatever the client sent; `ip` comes from API Gateway
 * and `country` from the WAF. The record cleans, redacts and caps the text
 * (`recordedCallerText`) and leaves out a field with no value.
 */
export interface ApiRequestCaller {
  /** The source address the rate limiter uses (`getIp`), or ''. */
  readonly ip?: string;
  /** The User-Agent header. */
  readonly userAgent?: string;
  /** The Origin header. */
  readonly origin?: string;
  /** The Referer header; the record keeps only its scheme, host and path. */
  readonly referer?: string;
  /** The country code the WAF adds (`getWafCountry`). */
  readonly country?: string;
}

/**
 * What the API knows about one HTTP request once its response has closed. It
 * holds no wallet or other account identifier: `requestId` is how a request
 * is matched to a user-sent diagnostics bundle. It does hold the caller's
 * network data (`caller`).
 */
export interface ApiRequestObservation {
  /** Route label (`apiRouteLabel`). */
  readonly route: string;
  readonly latencyMs: number;
  /** The request method as received; a HEAD request stays `HEAD`. */
  readonly method: string;
  /** Without the query string for private routes, else the original URL. */
  readonly path: string;
  readonly status: number;
  /** Whether the request carried a valid access token. */
  readonly authenticated: boolean;
  readonly slow: boolean;
  readonly sql: RequestSqlTotals;
  readonly requestId: string | undefined;
  /** The request timer's step report; written for slow requests only. */
  readonly timings: string | undefined;
  /** The caller's network data: log fields only, never metric dimensions. */
  readonly caller?: ApiRequestCaller;
}

function isControlCharacterOrLineSeparator(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function withoutControlCharacters(text: string): string {
  let kept = '';
  for (let index = 0; index < text.length; index++) {
    if (!isControlCharacterOrLineSeparator(text.charCodeAt(index))) {
      kept += text.charAt(index);
    }
  }
  return kept;
}

/** The first `maxLength` code units, never ending inside a surrogate pair. */
function cutToLength(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const last = text.charCodeAt(maxLength - 1);
  const endsInsidePair = last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, endsInsidePair ? maxLength - 1 : maxLength);
}

/**
 * A client-controlled value as the record keeps it: control characters and
 * line separators removed (they could split a secret or forge a log line),
 * trimmed, provider secrets redacted, then cut to `maxLength`. Redaction
 * runs before the cut, so a cut can never keep part of a secret it would
 * have removed. Undefined when nothing is left.
 */
export function recordedCallerText(
  value: unknown,
  maxLength: number
): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const redacted = redactProviderSecrets(
    withoutControlCharacters(value).trim()
  );
  return cutToLength(redacted, maxLength).trim() || undefined;
}

/**
 * The Referer header reduced to scheme, host and path: a page URL's query
 * string and fragment can carry codes and tokens, and user info is dropped.
 * Undefined unless the value is an absolute URL with a host, so `data:`,
 * `about:` and `file:` URLs are left out.
 */
export function refererOriginAndPath(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  return url.host ? `${url.protocol}//${url.host}${url.pathname}` : undefined;
}

/**
 * The caller fields of the record, each left out when it has no value. A
 * country is kept only as two capital letters, so there is nothing in it to
 * clean or redact.
 */
function callerFields(
  caller: ApiRequestCaller | undefined
): Record<string, string> {
  if (!caller) {
    return {};
  }
  const { country } = caller;
  const fields: [string, string | undefined][] = [
    ['Ip', recordedCallerText(caller.ip, CALLER_FIELD_MAX_LENGTHS.Ip)],
    [
      'UserAgent',
      recordedCallerText(caller.userAgent, CALLER_FIELD_MAX_LENGTHS.UserAgent)
    ],
    [
      'Origin',
      recordedCallerText(caller.origin, CALLER_FIELD_MAX_LENGTHS.Origin)
    ],
    [
      'Referer',
      recordedCallerText(
        refererOriginAndPath(caller.referer),
        CALLER_FIELD_MAX_LENGTHS.Referer
      )
    ],
    [
      'Country',
      typeof country === 'string' && COUNTRY_CODE.test(country)
        ? country
        : undefined
    ]
  ];
  const recorded: Record<string, string> = {};
  for (const [name, value] of fields) {
    if (value !== undefined) {
      recorded[name] = value;
    }
  }
  return recorded;
}

/**
 * The request record is written on AWS Lambda only, where CloudWatch turns
 * it into the `Latency` metric. Elsewhere the API keeps its text request line.
 */
export function writesApiRequestRecords(): boolean {
  return !!process.env.AWS_LAMBDA_FUNCTION_NAME;
}

/**
 * The template label of the route the request ended in, else one of three
 * fallbacks: `OPTIONS (preflight)`, `(rate limited)` (429), `(unmatched)`.
 */
export function apiRouteLabel({
  route,
  method,
  status
}: {
  readonly route: unknown;
  readonly method: string;
  readonly status: number;
}): string {
  const label = routeLabelOf(route, method);
  if (label !== null) {
    return label;
  }
  if (method.toUpperCase() === 'OPTIONS') {
    return PREFLIGHT_ROUTE_LABEL;
  }
  return status === 429 ? RATE_LIMITED_ROUTE_LABEL : UNMATCHED_ROUTE_LABEL;
}

/**
 * The request record as one line of JSON (no newline): a CloudWatch Embedded
 * Metric Format document with the `Latency` metric in `6529/Api` by
 * `Environment` and `Route`, and the request log fields beside it. The caller
 * fields are log fields only: as a dimension, each would make a metric series
 * per caller. Text is redacted before it is serialized, so redaction cannot
 * break the JSON, and U+2028/U+2029 are escaped, so the line has no line
 * terminator in it.
 */
export function apiRequestRecordLine(
  observation: ApiRequestObservation,
  timestamp: number = Date.now()
): string {
  return JSON.stringify(apiRequestRecord(observation, timestamp)).replace(
    LINE_SEPARATORS,
    (separator) => `\\u${separator.charCodeAt(0).toString(16)}`
  );
}

/**
 * Writes the request record to stdout on Lambda. Every request is recorded,
 * whatever `LOG_LEVEL_API_REQUEST` says, because the metric must be complete.
 * Never throws.
 */
export function recordApiRequest(observation: ApiRequestObservation): void {
  if (!writesApiRequestRecords()) {
    return;
  }
  try {
    process.stdout.write(`${apiRequestRecordLine(observation)}\n`);
  } catch {
    try {
      logger.warn('API request record could not be written');
    } catch {
      // Recording never affects the request.
    }
  }
}

function apiRequestRecord(
  observation: ApiRequestObservation,
  timestamp: number
): Record<string, unknown> {
  const { sql, status } = observation;
  return {
    _aws: {
      Timestamp: timestamp,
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
    Route: redactProviderSecrets(observation.route),
    Latency: observation.latencyMs,
    Method: redactProviderSecrets(observation.method),
    Path: redactProviderSecrets(observation.path),
    Status: status,
    StatusClass: `${Math.trunc(status / 100)}xx`,
    Authenticated: observation.authenticated ? 'true' : 'false',
    Level: observation.slow ? 'warn' : 'info',
    // Rounded as formatRequestSqlTotals rounds them in the text line.
    SqlOps: sql.operations,
    SqlAcquireMs: Math.round(sql.acquisitionMs),
    SqlAcquireMaxMs: Math.round(sql.maxAcquisitionMs),
    SqlMs: Math.round(sql.sqlMs),
    RequestId: redactProviderSecrets(observation.requestId ?? ''),
    ...callerFields(observation.caller),
    ...(observation.slow && observation.timings !== undefined
      ? { Timings: redactProviderSecrets(observation.timings) }
      : {})
  };
}
