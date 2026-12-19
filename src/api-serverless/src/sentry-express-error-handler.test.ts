import type { AddressInfo } from 'node:net';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import express, { NextFunction, Request, Response } from 'express';
import * as Sentry from '@sentry/serverless';
import fc from 'fast-check';
import {
  BadRequestException,
  CustomApiCompliantException,
  ExactErrorResponseException,
  ForbiddenException,
  NotFoundException,
  UnauthorisedException
} from '@/exceptions';
import * as sentryContext from '@/sentry.context';
import { customErrorMiddleware } from './api-error-middleware';
import {
  sentryExpressErrorHandler,
  sentryExpressErrorStatus,
  shouldSentryHandleExpressError
} from './sentry-express-error-handler';
import { RequestValidationException } from './validation';
import { WriteBusyException } from './write-transaction-budget';

/**
 * Whether Sentry 7's own Express error handler, with its default filter,
 * captures the error: it stores the event id on `res.sentry` when it does.
 * These run before any Sentry client is set up, so nothing is processed or
 * sent.
 */
function capturedBySentrysOwnHandler(error: Error): boolean {
  const res: { sentry?: unknown } = {};
  let passedOn: unknown;
  Sentry.Handlers.errorHandler()(
    error,
    {} as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    (next) => {
      passedOn = next;
    }
  );
  expect(passedOn).toBe(error);
  return res.sentry !== undefined;
}

const statusValue = fc.oneof(
  fc.constant(undefined),
  fc.constant(0),
  fc.constant(''),
  fc.integer({ min: 100, max: 599 }),
  fc.integer({ min: 100, max: 599 }).map(String),
  fc.integer({ min: 100, max: 599 }).map((n) => `${n}abc`),
  fc.string()
);

const errorWithStatusFields = fc
  .record(
    {
      status: statusValue,
      statusCode: statusValue,
      status_code: statusValue,
      output: fc.option(fc.record({ statusCode: statusValue }), {
        nil: undefined
      })
    },
    { requiredKeys: [] }
  )
  .map((fields) => Object.assign(new Error('thrown'), fields));

describe('sentryExpressErrorStatus', () => {
  it.each([
    ['no status field', {}, 500],
    ['status 404', { status: 404 }, 404],
    ['statusCode "502"', { statusCode: '502' }, 502],
    ['status 0, then statusCode 503', { status: 0, statusCode: 503 }, 503],
    ['status_code 418', { status_code: 418 }, 418],
    ['output.statusCode 404', { output: { statusCode: 404 } }, 404],
    ['status "404abc"', { status: '404abc' }, 404],
    ['status "fail"', { status: 'fail' }, Number.NaN]
  ])('reads %s', (_name, fields, expected) => {
    expect(
      sentryExpressErrorStatus(Object.assign(new Error('x'), fields))
    ).toEqual(expected);
  });

  it('gives 500 to an error with no status and to a non-object', () => {
    expect(sentryExpressErrorStatus(new TypeError('x'))).toBe(500);
    expect(sentryExpressErrorStatus('x')).toBe(500);
  });

  it("is 500 or more exactly when Sentry's own handler captures", () => {
    fc.assert(
      fc.property(errorWithStatusFields, (error) => {
        expect(sentryExpressErrorStatus(error) >= 500).toBe(
          capturedBySentrysOwnHandler(error)
        );
      })
    );
  });
});

describe('shouldSentryHandleExpressError', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['BadRequestException', new BadRequestException('bad')],
    [
      'RequestValidationException',
      new RequestValidationException('bad', 'any.required', 'x')
    ],
    ['UnauthorisedException', new UnauthorisedException('no')],
    ['ForbiddenException', new ForbiddenException('no')],
    ['NotFoundException', new NotFoundException('none')],
    [
      'CustomApiCompliantException 423',
      new CustomApiCompliantException(423, 'x')
    ],
    [
      'ExactErrorResponseException 404',
      new ExactErrorResponseException(404, {})
    ],
    ['designed 503 (WriteBusyException)', new WriteBusyException()],
    [
      'an error with status 404',
      Object.assign(new Error('x'), { status: 404 })
    ],
    [
      'an error whose status does not parse',
      Object.assign(new Error('x'), { status: 'fail' })
    ]
  ])('skips %s', (_name, error) => {
    expect(shouldSentryHandleExpressError(error)).toBe(false);
  });

  it.each([
    ['TypeError', new TypeError('x.toUpperCase is not a function')],
    [
      'CustomApiCompliantException 500',
      new CustomApiCompliantException(500, 'x')
    ],
    ['undesigned 503', new CustomApiCompliantException(503, 'x')],
    [
      'an error with statusCode 502',
      Object.assign(new Error('x'), { statusCode: 502 })
    ]
  ])('captures %s', (_name, error) => {
    expect(shouldSentryHandleExpressError(error)).toBe(true);
  });

  it("decides as Sentry's own handler for any error that is not the API's", () => {
    fc.assert(
      fc.property(errorWithStatusFields, (error) => {
        expect(shouldSentryHandleExpressError(error)).toBe(
          capturedBySentrysOwnHandler(error)
        );
      })
    );
  });

  it('captures when the worthiness check throws', () => {
    // Skipped when the check works (see above), so true here is the fallback.
    const error = new BadRequestException('bad');
    const check = jest
      .spyOn(sentryContext, 'isSentryWorthy')
      .mockImplementation(() => {
        throw new Error('broken check');
      });
    expect(shouldSentryHandleExpressError(error)).toBe(true);
    expect(check).toHaveBeenCalledWith(error);
  });
});

/** Errors by name, thrown from a route as handlers throw them. */
const THROWN: Record<string, () => unknown> = {
  badRequest: () => new BadRequestException('Invalid wave id'),
  validation: () =>
    new RequestValidationException(
      '"log_types" is not allowed to be empty',
      'string.empty',
      'log_types'
    ),
  notFound: () => new NotFoundException('Wave not found'),
  forbidden: () => new ForbiddenException('Not allowed'),
  locked: () =>
    new CustomApiCompliantException(423, 'Profile creation is frozen'),
  writeBusy: () => new WriteBusyException(),
  unexpected: () => new TypeError('direction.toUpperCase is not a function'),
  server500: () => new CustomApiCompliantException(500, 'Broken')
};

function thrownCase(name: string): () => unknown {
  const make = new Map(Object.entries(THROWN)).get(name);
  if (typeof make !== 'function') throw new Error(`Unknown case ${name}`);
  return make;
}

/** The API's error chain, with or without Sentry's handler, as app.ts orders it. */
function errorChainApp(withSentry: boolean) {
  const app = express();
  app.get('/api/thrown/:name', (req: Request, _res: Response, next) => {
    next(thrownCase(req.params.name)());
  });
  if (withSentry) app.use(sentryExpressErrorHandler());
  app.use(customErrorMiddleware());
  app.use((_err: unknown, _req: Request, _res: Response, next: NextFunction) =>
    next()
  );
  app.use((_req: Request, _res: Response) => undefined);
  return app;
}

async function listen(app: express.Express): Promise<[Server, string]> {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return [server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
}

describe('the API error chain with Sentry configured', () => {
  const processed: string[] = [];
  const sent: string[] = [];
  let servers: Server[] = [];
  let withSentry: string;
  let without: string;
  const originalDsn = process.env.SENTRY_DSN;

  beforeAll(async () => {
    process.env.SENTRY_DSN = 'https://public@sentry.example.invalid/1';
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      defaultIntegrations: false,
      // Event processing (ContextLines among others) starts here.
      integrations: [
        {
          name: 'CountProcessed',
          setupOnce: () => undefined,
          processEvent: (event) => {
            processed.push(event.exception?.values?.[0]?.type ?? '?');
            return event;
          }
        }
      ],
      beforeSend: sentryContext.sentryBeforeSend(),
      transport: () => ({
        send: async (envelope) => {
          for (const [header, payload] of envelope[1] as unknown as [
            { type: string },
            { exception?: { values?: { type?: string }[] } }
          ][])
            if (header.type === 'event')
              sent.push(payload.exception?.values?.[0]?.type ?? '?');
          return {};
        },
        flush: async () => true
      })
    });
    const [a, aBase] = await listen(errorChainApp(true));
    const [b, bBase] = await listen(errorChainApp(false));
    servers = [a, b];
    withSentry = aBase;
    without = bBase;
  });

  afterAll(async () => {
    await Promise.all(
      servers.map((s) => new Promise((resolve) => s.close(resolve)))
    );
    await Sentry.close(1000);
    if (originalDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = originalDsn;
  });

  beforeEach(() => {
    processed.length = 0;
    sent.length = 0;
  });

  async function answer(base: string, name: string) {
    const response = await fetch(`${base}/api/thrown/${name}`);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key !== 'date') headers[key] = value;
    });
    return { status: response.status, headers, body: await response.text() };
  }

  it.each([
    'badRequest',
    'validation',
    'notFound',
    'forbidden',
    'locked',
    'writeBusy'
  ])(
    'answers %s as without Sentry and never starts a Sentry event',
    async (name) => {
      const answered = await answer(withSentry, name);
      await Sentry.flush(2000);
      expect(answered).toEqual(await answer(without, name));
      expect(processed).toEqual([]);
      expect(sent).toEqual([]);
    }
  );

  it.each([
    ['unexpected', 'TypeError'],
    ['server500', 'CustomApiCompliantException']
  ])(
    'answers %s as without Sentry and still sends it to Sentry',
    async (name, type) => {
      const answered = await answer(withSentry, name);
      await Sentry.flush(2000);
      expect(answered).toEqual(await answer(without, name));
      expect(processed).toEqual([type]);
      expect(sent).toEqual([type]);
    }
  );
});
