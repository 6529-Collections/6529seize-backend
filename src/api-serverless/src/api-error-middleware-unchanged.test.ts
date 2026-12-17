import fc from 'fast-check';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { NextFunction, Request, Response } from 'express';
import {
  customErrorMiddleware,
  logDesignedRetryResponse,
  markBodyParserErrors,
  toApiCompliantError
} from '@/api/api-error-middleware';
import { WriteBusyException } from '@/api/write-transaction-budget';
import { SqlParameterValueError } from '@/db/sql-named-parameters';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  ApiErrorDetails,
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException,
  TemporarilyUnavailableException,
  UnauthorisedException
} from '@/exceptions';
import { redactErrorInPlace } from '@/provider-secret-redaction';

/**
 * customErrorMiddleware as it was before ExactErrorResponseException: the
 * same function with sendApiError frozen at its old body. The rest
 * (toApiCompliantError, logDesignedRetryResponse) is shared because that
 * change did not touch it.
 */
function legacyCustomErrorMiddleware() {
  const legacySendApiError = (err: ApiCompliantException, res: Response) => {
    const retryAfter = (err as { retryAfterSeconds?: unknown })
      .retryAfterSeconds;
    if (typeof retryAfter === 'number') {
      res.set('Retry-After', String(retryAfter));
    }
    res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
  };
  return (err: Error, _: Request, res: Response, next: NextFunction) => {
    const apiError = toApiCompliantError(err);
    if (apiError) {
      logDesignedRetryResponse(apiError);
      legacySendApiError(apiError, res);
      next();
    } else {
      res.status(500).send({ error: 'Something went wrong...' });
      next(redactErrorInPlace(err));
    }
  };
}

type Answer = {
  status?: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** The error the middleware passed on to the next error handler, if any. */
  passedOn: unknown;
};

/**
 * A server whose one route throws whatever `current()` gives. An error the
 * middleware passes on after answering ends in a last handler that records
 * it: Express's own final handler would close the socket, which can cut the
 * answer short on either server and make the comparison flaky.
 */
async function serverThrowing(
  current: () => Error,
  errorMiddleware: ReturnType<typeof customErrorMiddleware>
): Promise<{ get: () => Promise<Answer>; close: () => Promise<void> }> {
  let passedOn: unknown;
  const app = express();
  app.get('/thrown', () => {
    passedOn = undefined;
    throw current();
  });
  app.use(errorMiddleware);
  app.use(
    (err: unknown, _req: Request, _res: Response, _next: NextFunction) => {
      passedOn = err;
    }
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const get = () =>
    new Promise<Answer>((resolve, reject) => {
      http
        .get(
          { host: '127.0.0.1', port, path: '/thrown', agent: false },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => {
              const { date: _date, ...headers } = response.headers;
              resolve({
                status: response.statusCode,
                headers,
                body: Buffer.concat(chunks).toString('utf8'),
                passedOn
              });
            });
          }
        )
        .on('error', reject);
    });
  return {
    get,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

/** A body-parser rejection as customErrorMiddleware receives it. */
function parserRejection(status: number, type: string): Error {
  let passedOn: unknown;
  markBodyParserErrors((_req, _res, next) =>
    next(
      Object.assign(new SyntaxError('Unexpected token'), {
        expose: true,
        status,
        statusCode: status,
        type,
        body: '{'
      })
    )
  )({} as never, {} as never, (err?: unknown) => {
    passedOn = err;
  });
  return passedOn as Error;
}

const message = fc.string({ maxLength: 40 });
const code = fc.option(fc.string({ minLength: 1, maxLength: 20 }), {
  nil: undefined
});
const details: fc.Arbitrary<ApiErrorDetails | undefined> = fc.option(
  fc.dictionary(
    fc.string({ maxLength: 10 }),
    fc.oneof(
      fc.string({ maxLength: 10 }),
      fc.integer(),
      fc.boolean(),
      fc.constant(null)
    ),
    { maxKeys: 3 }
  ),
  { nil: undefined }
);

/** Every exception class in src/exceptions.ts that existed before, and the other errors the middleware answers. */
const existingErrors: fc.Arbitrary<Error> = fc.oneof(
  message.map((m) => new BadRequestException(m)),
  message.map((m) => new ForbiddenException(m)),
  message.map((m) => new NotFoundException(m)),
  message.map((m) => new UnauthorisedException(m)),
  fc
    .tuple(fc.integer({ min: 400, max: 599 }), message, code, details)
    .map(([s, m, c, d]) => new CustomApiCompliantException(s, m, c, d)),
  fc
    .tuple(
      message,
      fc.string({ minLength: 1, maxLength: 20 }),
      fc.option(fc.integer({ min: 0, max: 600 }), { nil: undefined }),
      details
    )
    .map(
      ([m, c, retryAfterSeconds, d]) =>
        new TemporarilyUnavailableException(m, {
          code: c,
          retryAfterSeconds,
          details: d
        })
    ),
  message.map(
    (m) => new TemporarilyUnavailableException(m, { label: 'NO_CODE' })
  ),
  fc.constant(new WriteBusyException()),
  fc.constant(new SqlParameterValueError('contract')),
  fc.constant(parserRejection(400, 'entity.parse.failed')),
  fc.constant(parserRejection(413, 'entity.too.large')),
  message.map((m) => new Error(m))
);

describe('customErrorMiddleware for errors that existed before exact error responses', () => {
  it('answers each with the same status, headers and body as before', async () => {
    let current: Error = new Error('unset');
    const before = await serverThrowing(
      () => current,
      legacyCustomErrorMiddleware()
    );
    const after = await serverThrowing(() => current, customErrorMiddleware());
    try {
      await fc.assert(
        fc.asyncProperty(existingErrors, async (error) => {
          current = error;
          const old = await before.get();
          const now = await after.get();
          expect(now).toEqual(old);
          expect(now.passedOn).toBe(old.passedOn);
        }),
        { numRuns: 200 }
      );
    } finally {
      await Promise.all([before.close(), after.close()]);
    }
  });
});
