import * as Sentry from '@sentry/serverless';
import { isSentryWorthy } from '@/sentry.context';

/** The status fields Sentry's Express error handler reads from an error. */
type StatusCarrier = {
  readonly status?: unknown;
  readonly statusCode?: unknown;
  readonly status_code?: unknown;
  readonly output?: { readonly statusCode?: unknown };
};

/**
 * The status Sentry's Express error handler gives an error, as its default
 * filter reads it (`getStatusCodeFromResponse` in @sentry/node 7): the first
 * set one of `status`, `statusCode`, `status_code` and `output.statusCode`,
 * else 500. The tests hold this to Sentry's own handler, so a Sentry upgrade
 * that reads it differently fails them. Sentry 8 has no `Handlers` at all.
 */
export function sentryExpressErrorStatus(error: unknown): number {
  const carrier: StatusCarrier =
    typeof error === 'object' && error !== null ? error : {};
  const status =
    carrier.status ||
    carrier.statusCode ||
    carrier.status_code ||
    carrier.output?.statusCode;
  return status ? Number.parseInt(String(status), 10) : 500;
}

/**
 * Whether Sentry's Express error handler captures this error: Sentry's own
 * rule (a status of 500 or more, or none) without the errors `beforeSend`
 * drops (`isSentryWorthy`).
 *
 * The API's exceptions keep their status in `getStatusCode()`, so by Sentry's
 * rule every thrown 4xx was a 500: captured, its stack's source lines read
 * from the bundle (a 35 MB file read and split on each container's first
 * one), then dropped by `beforeSend`, with the answer waiting on the flush.
 * The same events reach Sentry as before; the API's 4xx and designed 503s
 * skip the capture they never left.
 */
export function shouldSentryHandleExpressError(error: unknown): boolean {
  const status = sentryExpressErrorStatus(error);
  // A status that does not parse (NaN) is not >= 500 for Sentry either.
  if (Number.isNaN(status) || status < 500) return false;
  try {
    return isSentryWorthy(error);
  } catch {
    // Capture as before: beforeSend decides.
    return true;
  }
}

/** Sentry's Express error handler, capturing only what Sentry would keep. */
export function sentryExpressErrorHandler() {
  return Sentry.Handlers.errorHandler({
    shouldHandleError: shouldSentryHandleExpressError
  });
}
