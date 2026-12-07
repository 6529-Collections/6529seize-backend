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

/** What the API knows about one HTTP request once its response has closed. */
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
  /** The log context's JWT subject, when it has one. */
  readonly wallet: string | undefined;
  readonly slow: boolean;
  readonly sql: RequestSqlTotals;
  readonly requestId: string | undefined;
  /** The request timer's step report; written for slow requests only. */
  readonly timings: string | undefined;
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
 * `Environment` and `Route`, and the request log fields beside it. Text is
 * redacted before it is serialized, so redaction cannot break the JSON, and
 * U+2028/U+2029 are escaped, so the line has no line terminator in it.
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
    ...(observation.wallet
      ? { Wallet: redactProviderSecrets(observation.wallet) }
      : {}),
    Level: observation.slow ? 'warn' : 'info',
    // Rounded as formatRequestSqlTotals rounds them in the text line.
    SqlOps: sql.operations,
    SqlAcquireMs: Math.round(sql.acquisitionMs),
    SqlAcquireMaxMs: Math.round(sql.maxAcquisitionMs),
    SqlMs: Math.round(sql.sqlMs),
    RequestId: redactProviderSecrets(observation.requestId ?? ''),
    ...(observation.slow && observation.timings !== undefined
      ? { Timings: redactProviderSecrets(observation.timings) }
      : {})
  };
}
