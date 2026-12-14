import * as Sentry from '@sentry/serverless';
import { Logger } from '@/logging';
import type { Callback, Context, Handler } from 'aws-lambda';
import { withLambdaRemainingTime } from '@/lambda-deadline';
import {
  isExpectedClientError,
  operationalError,
  withOperationalContext
} from '@/operational-errors';
import {
  sanitizeSentryEvent,
  sanitizeProviderBreadcrumb,
  sanitizeProviderTransaction
} from '@/sentry-privacy';
import { redactErrorInPlace } from '@/provider-secret-redaction';
import { isDesignedRetryResponse } from '@/exceptions';

const logger = Logger.get('SENTRY_CONTEXT');

export type LambdaSentryEvent = Parameters<typeof Sentry.captureEvent>[0];

interface LambdaSentryOptions {
  readonly shouldCaptureException?: (error: unknown) => boolean;
  readonly enrichEvent?: (
    event: LambdaSentryEvent,
    error: unknown
  ) => LambdaSentryEvent;
}

/**
 * The Lambda Node.js 24 runtime rejects any handler that declares a third
 * (callback) parameter, so wrapped handlers take only the event and context
 * and always settle through a promise. Callers may still pass a callback; it
 * is ignored.
 */
export type LambdaHandler = (
  event: any,
  context: Context,
  callback?: Callback
) => Promise<any>;

const CALLBACK_HANDLER_MESSAGE =
  'Lambda handlers must return a promise: Node.js 24 removed callback handlers and the event-loop drain they relied on';

const unsupportedCallback: Callback = () => {
  throw new TypeError(CALLBACK_HANDLER_MESSAGE);
};

export function isConfigured() {
  return !!process.env.SENTRY_DSN;
}

/**
 * Whether an error belongs in Sentry's error stream: not an API 4xx, and
 * not a designed 503 retry response (see TemporarilyUnavailableException).
 * Unexpected errors, 500s and 503s that did not opt in are still sent.
 */
export function isSentryWorthy(error: unknown): boolean {
  return !isExpectedClientError(error) && !isDesignedRetryResponse(error);
}

/**
 * The beforeSend filter: drops events whose original exception is not
 * Sentry-worthy or that the Lambda's own filter rejects, then scrubs the
 * rest.
 */
export function sentryBeforeSend(
  options: LambdaSentryOptions = {}
): (
  event: LambdaSentryEvent,
  hint: { originalException?: unknown }
) => LambdaSentryEvent | null {
  return (event, hint) => {
    const originalRequestUrl = event.request?.url;
    if (!isSentryWorthy(hint.originalException)) return null;
    if (options.shouldCaptureException?.(hint.originalException) === false)
      return null;
    return sanitizeSentryEvent(
      options.enrichEvent?.(event, hint.originalException) ?? event,
      originalRequestUrl
    );
  };
}

const lastSampledMessageAt = new Map<string, number>();

/**
 * Sends `message` to Sentry as a warning at most once per `intervalMs` per
 * `key` in this container, grouped by `key`. For a condition that is
 * answered by design but whose cause is still worth a low-volume signal.
 * Returns whether it was sent.
 */
export function captureMessageAtMostEvery(
  key: string,
  intervalMs: number,
  message: string,
  tags: Record<string, string> = {},
  now: number = Date.now()
): boolean {
  const last = lastSampledMessageAt.get(key);
  if (last !== undefined && now - last < intervalMs) return false;
  lastSampledMessageAt.set(key, now);
  if (!isConfigured()) return false;
  try {
    Sentry.captureMessage(message, {
      level: 'warning',
      tags,
      fingerprint: [key]
    });
    return true;
  } catch (captureError) {
    logger.error('Failed to capture message in Sentry', captureError);
    return false;
  }
}

/** Forgets the sampling state; tests only. */
export function resetSampledMessagesForTests(): void {
  lastSampledMessageAt.clear();
}

export function captureException(error: unknown): void {
  if (!isSentryWorthy(error)) return;
  operationalError('SENTRY_CONTEXT', [error]);
  if (!isConfigured()) {
    return;
  }
  try {
    Sentry.captureException(error);
  } catch (captureError) {
    logger.error('Failed to capture exception in Sentry', captureError);
  }
}

export function wrapLambdaHandler(
  handler: Handler,
  options: LambdaSentryOptions = {}
): LambdaHandler {
  if (handler.length > 2) throw new TypeError(CALLBACK_HANDLER_MESSAGE);
  const capture = (event: any, context: Context): Promise<any> =>
    withOperationalContext(context?.awsRequestId, async () => {
      try {
        return await handler(event, context, unsupportedCallback);
      } catch (error) {
        let shouldCapture = true;
        try {
          shouldCapture = options.shouldCaptureException?.(error) !== false;
        } catch {
          // Diagnostic filtering must never replace the original invocation failure.
        }
        if (shouldCapture) {
          operationalError(
            'LAMBDA_HANDLER',
            [error],
            context?.awsRequestId,
            'LAMBDA_FAILURE'
          );
        }
        // The Lambda runtime logs rejected errors itself; RPC errors carry
        // provider URLs, so redact them (in place) before they leave.
        throw redactErrorInPlace(error);
      }
    });
  const bounded: LambdaHandler = (event, context) =>
    withLambdaRemainingTime(
      () => context?.getRemainingTimeInMillis?.() ?? Infinity,
      () => capture(event, context)
    );
  if (isConfigured()) {
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.SENTRY_ENVIRONMENT,
      debug: process.env.SENTRY_DEBUG === 'true',
      sendDefaultPii: false,
      beforeBreadcrumb: sanitizeProviderBreadcrumb,
      beforeSendTransaction: sanitizeProviderTransaction,
      beforeSend: sentryBeforeSend(options)
    });
    // Sentry's wrapper is itself an (event, context) async function.
    return Sentry.AWSLambda.wrapHandler(bounded) as LambdaHandler;
  }
  return bounded;
}
