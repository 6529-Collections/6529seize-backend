import * as Sentry from '@sentry/serverless';
import { Logger } from '@/logging';
import type { Callback, Context, Handler } from 'aws-lambda';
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

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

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
  const capture = (event: any, context: Context): Promise<any> =>
    withOperationalContext(context?.awsRequestId, () => {
      const report = (error: unknown) => {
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
      };
      // The Lambda runtime logs rejected errors itself; RPC errors carry
      // provider URLs, so redact them (in place) before they leave.
      return new Promise((resolve, reject) => {
        const fail = (error: unknown) => {
          report(error);
          reject(redactErrorInPlace(error));
        };
        try {
          const result = handler(event, context, (error, value) => {
            if (error) fail(error);
            else resolve(value);
          });
          if (isPromiseLike(result)) {
            result.then(resolve, fail);
          } else if (handler.length < 3) {
            resolve(result);
          }
          // Otherwise a callback-style handler settles through its callback.
        } catch (error) {
          fail(error);
        }
      });
    });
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
    return Sentry.AWSLambda.wrapHandler(capture) as LambdaHandler;
  }
  return capture;
}
