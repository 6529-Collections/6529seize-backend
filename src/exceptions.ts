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
