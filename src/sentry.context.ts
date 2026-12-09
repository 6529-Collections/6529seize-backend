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

export function captureException(error: unknown): void {
  if (isExpectedClientError(error)) return;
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
      beforeSend: (event, hint) => {
        const originalRequestUrl = event.request?.url;
        if (isExpectedClientError(hint.originalException)) return null;
        if (options.shouldCaptureException?.(hint.originalException) === false)
          return null;
        return sanitizeSentryEvent(
          options.enrichEvent?.(event, hint.originalException) ?? event,
          originalRequestUrl
        );
      }
    });
    // Sentry's wrapper is itself an (event, context) async function.
    return Sentry.AWSLambda.wrapHandler(bounded) as LambdaHandler;
  }
  return bounded;
}
