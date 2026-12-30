export abstract class ApiCompliantException extends Error {
  protected constructor(
    message: string,
    readonly code?: string
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = new.target.name;
  }

  abstract getStatusCode(): number;
}

export class BadRequestException extends ApiCompliantException {
  constructor(message: string) {
    super(message);
  }

  getStatusCode(): number {
    return 400;
  }
}

export class ForbiddenException extends ApiCompliantException {
  constructor(message: string) {
    super(message);
  }

  getStatusCode(): number {
    return 403;
  }
}

export class NotFoundException extends ApiCompliantException {
  constructor(message: string) {
    super(message);
  }

  getStatusCode(): number {
    return 404;
  }
}

export class UnauthorisedException extends ApiCompliantException {
  constructor(message: string) {
    super(message);
  }

  getStatusCode(): number {
    return 401;
  }
}

/**
 * An error answered with exactly this status and body, sent as `res.send`
 * sends it. For a generated route whose handler keeps a legacy error body
 * that is not `{ error }`, such as `{}`, the text `Not found` or
 * `{ success: false, error }`.
 */
export class ExactErrorResponseException extends ApiCompliantException {
  constructor(
    private readonly status: number,
    readonly body: unknown
  ) {
    super(`Exact ${status} response`);
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new Error(
        `An exact error response needs a 4xx or 5xx status, not ${status}`
      );
    }
  }

  getStatusCode(): number {
    return this.status;
  }
}

/** Extra scalar fields an error response may carry next to `error` and `code`. */
export type ApiErrorDetails = Readonly<
  Record<string, string | number | boolean | null>
>;

export class CustomApiCompliantException extends ApiCompliantException {
  private status: number;
  constructor(
    status: number,
    message: string,
    code?: string,
    readonly details?: ApiErrorDetails
  ) {
    super(message, code);
    this.status = status;
  }

  getStatusCode(): number {
    return this.status;
  }
}

/**
 * The JSON body for an API-compliant error: `{ error, code? }` plus any
 * details. Details never override `error` or `code`. Not for
 * `ExactErrorResponseException`, which keeps its own body: send API errors
 * with `sendApiError`, which handles both.
 */
export function apiCompliantErrorBody(
  err: ApiCompliantException
): Record<string, string | number | boolean | null> {
  const details =
    err instanceof CustomApiCompliantException ? (err.details ?? {}) : {};
  return {
    ...details,
    error: err.message,
    ...(err.code ? { code: err.code } : {})
  };
}

/**
 * A designed "temporarily unavailable, try again" answer: the API means to
 * send this 503, so it is not an unhandled error. Any API error opts in by
 * carrying a `designedRetryLabel`, a fixed token naming the condition for
 * logs; it is never part of the response body.
 */
export interface DesignedRetryResponse {
  readonly designedRetryLabel: string;
}

/**
 * True for a 503 API error that opted in as a designed retry response. Only
 * 503 qualifies, so a 500 or any error that is not an API error is never
 * treated as designed, whatever it carries.
 */
export function isDesignedRetryResponse(
  value: unknown
): value is ApiCompliantException & DesignedRetryResponse {
  if (!(value instanceof ApiCompliantException)) return false;
  const label = (value as Partial<DesignedRetryResponse>).designedRetryLabel;
  return (
    value.getStatusCode() === 503 &&
    typeof label === 'string' &&
    label.length > 0
  );
}

type TemporarilyUnavailableOptions = {
  readonly retryAfterSeconds?: number;
  readonly details?: ApiErrorDetails;
} & (
  | { readonly code: string; readonly label?: string }
  | { readonly code?: string; readonly label: string }
);

/**
 * A designed 503 the client should retry. Sentry does not capture it as an
 * error; the API logs one `[DESIGNED_RETRY]` warning per response with its
 * label (the code unless `label` is given), and the request record keeps
 * its Status per route. `label` names a response that has no code without
 * changing its body.
 */
export class TemporarilyUnavailableException
  extends CustomApiCompliantException
  implements DesignedRetryResponse
{
  readonly designedRetryLabel: string;
  readonly retryAfterSeconds?: number;

  constructor(message: string, options: TemporarilyUnavailableOptions) {
    super(503, message, options.code, options.details);
    this.designedRetryLabel = options.label ?? options.code ?? '';
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}
