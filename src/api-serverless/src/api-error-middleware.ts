import { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  BadRequestException,
  CustomApiCompliantException,
  ExactErrorResponseException,
  isDesignedRetryResponse
} from '@/exceptions';
import { SqlParameterValueError } from '@/db/sql-named-parameters';
import { redactErrorInPlace } from '@/provider-secret-redaction';
import { Logger } from '@/logging';

const logger = Logger.get('API_ERROR');

/** Errors passed on by a body parser wrapped with markBodyParserErrors. */
const bodyParserErrors = new WeakSet<object>();

/**
 * Wraps a body parser so that customErrorMiddleware can tell a request body
 * the parser rejected from errors raised anywhere else. Not every rejection
 * carries a body-parser `type`: corrupt gzip data arrives as a zlib error.
 */
export function markBodyParserErrors(parser: RequestHandler): RequestHandler {
  return (req, res, next) => {
    parser(req, res, (err?: unknown) => {
      if (typeof err === 'object' && err !== null) {
        bodyParserErrors.add(err);
      }
      next(err);
    });
  };
}

const BODY_PARSER_ERROR_MESSAGES = new Map<string, string>([
  ['entity.parse.failed', 'Request body is not valid JSON'],
  ['entity.too.large', 'Request body is too large'],
  ['charset.unsupported', 'Unsupported request body charset'],
  ['encoding.unsupported', 'Unsupported request body encoding']
]);

/**
 * The 4xx status of err when a parser wrapped with markBodyParserErrors passed
 * it on for a request body it rejected, else null. A verify callback that
 * threw did not reject the body and stays an unexpected error. Error
 * middlewares that rebuild errors for their own routes use it too.
 */
export function bodyParserClientStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null || !bodyParserErrors.has(err)) {
    return null;
  }
  const { status, type } = err as { status?: unknown; type?: unknown };
  if (
    typeof status !== 'number' ||
    status < 400 ||
    status >= 500 ||
    type === 'entity.verify.failed'
  ) {
    return null;
  }
  return status;
}

/**
 * A request body the parser rejected, as the parser's 4xx status with a fixed
 * message: the parser's message and its `body` property can hold request
 * bytes.
 */
function bodyParserClientError(err: unknown): ApiCompliantException | null {
  const status = bodyParserClientStatus(err);
  if (status === null) {
    return null;
  }
  const { type } = err as { type?: unknown };
  const message =
    typeof type === 'string' ? BODY_PARSER_ERROR_MESSAGES.get(type) : undefined;
  return new CustomApiCompliantException(
    status,
    message ?? 'Request body could not be read'
  );
}

/**
 * Maps API errors to responses. An error with `retryAfterSeconds` (such as
 * a write that gave up on a lock) also sends Retry-After.
 */
/**
 * Sends an API error, with Retry-After when it carries retryAfterSeconds. An
 * exact error response is sent with its own body, unchanged.
 */
export function sendApiError(err: ApiCompliantException, res: Response): void {
  const retryAfter = (err as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  if (typeof retryAfter === 'number') {
    res.set('Retry-After', String(retryAfter));
  }
  res
    .status(err.getStatusCode())
    .send(
      err instanceof ExactErrorResponseException
        ? err.body
        : apiCompliantErrorBody(err)
    );
}

/**
 * The API error to send for err, or null for an unexpected error. A request
 * value that reached SQL in an unsupported shape is answered as a 400, and a
 * request body the shared parser rejected with the parser's 4xx status.
 */
export function toApiCompliantError(
  err: unknown
): ApiCompliantException | null {
  if (err instanceof ApiCompliantException) {
    return err;
  }
  if (err instanceof SqlParameterValueError) {
    return new BadRequestException('Invalid request parameter');
  }
  return bodyParserClientError(err);
}

/**
 * One warning per designed retry response, which Sentry no longer captures:
 * `[DESIGNED_RETRY] {"label":"PROVIDER_UNAVAILABLE","status":503}`. Count
 * them by label in Logs Insights; the request record has the route.
 */
export function logDesignedRetryResponse(err: unknown): void {
  if (!isDesignedRetryResponse(err)) return;
  logger.warn(
    `[DESIGNED_RETRY] ${JSON.stringify({
      label: err.designedRetryLabel,
      status: err.getStatusCode()
    })}`
  );
}

export function customErrorMiddleware() {
  return (err: Error, _: Request, res: Response, next: NextFunction) => {
    const apiError = toApiCompliantError(err);
    if (apiError) {
      logDesignedRetryResponse(apiError);
      sendApiError(apiError, res);
      next();
    } else {
      res.status(500).send({ error: 'Something went wrong...' });
      // Express logs this error's stack; RPC errors carry provider URLs.
      next(redactErrorInPlace(err));
    }
  };
}
