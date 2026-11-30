import * as Sentry from '@sentry/serverless';
import { Logger } from '@/logging';
import type { Handler } from 'aws-lambda';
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
): Handler {
  const capture: Handler = (event, context, callback) =>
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
      // The Lambda runtime logs rethrown errors itself; RPC errors carry
      // provider URLs, so redact them (in place) before they leave.
      try {
        const result = handler(event, context, (error, value) => {
          if (error) report(error);
          callback?.(redactErrorInPlace(error), value);
        });
        if (result && typeof result.then === 'function') {
          return result.catch((error: unknown) => {
            report(error);
            throw redactErrorInPlace(error);
          });
        }
        return result;
      } catch (error) {
        report(error);
        throw redactErrorInPlace(error);
      }
    });
  const bounded: Handler = (event, context, callback) =>
    withLambdaRemainingTime(
      () => context?.getRemainingTimeInMillis?.() ?? Infinity,
      () => capture(event, context, callback)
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
    return Sentry.AWSLambda.wrapHandler(bounded);
  }
  return bounded;
}
