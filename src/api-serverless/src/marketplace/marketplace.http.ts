import { ErrorRequestHandler, Request } from 'express';
import { z } from 'zod';
import { getAuthenticationContext } from '@/api/auth/auth';
import { AuthenticationContext } from '@/auth-context';
import {
  ApiCompliantException,
  BadRequestException,
  CustomApiCompliantException,
  isDesignedRetryResponse,
  TemporarilyUnavailableException
} from '@/exceptions';
import { MarketValidationError } from '@/marketplace/provider.types';
import { bodyParserClientStatus } from '@/api/api-error-middleware';

type MarketRequest = Pick<
  Request<unknown, unknown, unknown, unknown>,
  'params' | 'body' | 'query' | 'get'
> & { res?: { set(headers: Record<string, string>): unknown } };

/** A finite, positive Retry-After in seconds carried by an API error. */
function retryAfterSecondsOf(error: ApiCompliantException): number | undefined {
  const value = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : undefined;
}

/**
 * A copy of an API error with only its status, message, code, designed
 * retry label and Retry-After: nothing else attached to it reaches
 * telemetry.
 */
function copySafeApiError(error: ApiCompliantException): ApiCompliantException {
  const retryAfterSeconds = retryAfterSecondsOf(error);
  if (isDesignedRetryResponse(error))
    return new TemporarilyUnavailableException(error.message, {
      code: error.code,
      label: error.designedRetryLabel,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds })
    });
  const copy = new CustomApiCompliantException(
    error.getStatusCode(),
    error.message,
    error.code
  );
  return retryAfterSeconds === undefined
    ? copy
    : Object.assign(copy, { retryAfterSeconds });
}

/**
 * A provider (OpenSea or the chain) that could not answer now is a designed
 * retry; the provider logs why. A publish it may have taken without
 * confirming stays a fault. Any other validation failure is a conflict.
 */
function marketValidationApiError(
  error: MarketValidationError
): ApiCompliantException {
  if (error.code !== 'PROVIDER_UNAVAILABLE')
    return new CustomApiCompliantException(409, error.message, error.code);
  if (error.outcomeUnknown)
    return new CustomApiCompliantException(503, error.message, error.code);
  return new TemporarilyUnavailableException(error.message, {
    code: error.code
  });
}

export function sanitizeMarketError(error: unknown): ApiCompliantException {
  if (error instanceof ApiCompliantException) return copySafeApiError(error);
  const parserError = error as { type?: unknown; status?: unknown } | null;
  if (parserError?.type === 'entity.parse.failed' && parserError.status === 400)
    return new CustomApiCompliantException(
      400,
      'Invalid trade JSON.',
      'INVALID_JSON'
    );
  if (parserError?.type === 'entity.too.large' && parserError.status === 413)
    return new CustomApiCompliantException(
      413,
      'Trade request is too large.',
      'REQUEST_TOO_LARGE'
    );
  // Other bodies the parser rejected: unsupported charset or encoding, corrupt gzip.
  const rejectedStatus = bodyParserClientStatus(error);
  if (rejectedStatus !== null)
    return new CustomApiCompliantException(
      rejectedStatus,
      'Invalid trade JSON.',
      'INVALID_JSON'
    );
  return new CustomApiCompliantException(
    503,
    'The operation could not be verified. Refresh before trying again.',
    'MARKET_UNAVAILABLE'
  );
}

export const marketErrorMiddleware: ErrorRequestHandler = (
  error,
  req,
  res,
  next
) => {
  if (!/^\/api\/(market|collect)(?:\/|$)/i.test(req.path)) return next(error);
  req.body = undefined;
  req.query = {};
  res.set('Cache-Control', 'private, no-store');
  // Auth and JSON parsing can fail before our handlers run. Parser exceptions
  // carry raw input, including order signatures, so replace them before telemetry.
  return next(sanitizeMarketError(error));
};

export async function executeMarketRequest<T>(
  req: MarketRequest,
  work: (auth: AuthenticationContext) => Promise<T>
): Promise<T> {
  req.res?.set({
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  try {
    return await work(
      await getAuthenticationContext(req as unknown as Request)
    );
  } catch (error) {
    if (error instanceof ApiCompliantException) throw error;
    if (error instanceof z.ZodError)
      throw new BadRequestException('Invalid collecting or trade request.');
    if (error instanceof MarketValidationError)
      throw marketValidationApiError(error);
    throw new CustomApiCompliantException(
      503,
      'The operation could not be verified. Refresh before trying again.',
      'MARKET_UNAVAILABLE'
    );
  } finally {
    // Order signatures are bearer capabilities; never forward bodies to telemetry.
    req.body = undefined;
  }
}
