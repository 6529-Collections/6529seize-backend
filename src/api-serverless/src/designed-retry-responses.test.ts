jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(),
  getJwtSecret: () => 'test-secret'
}));

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { NextFunction, Request, Response } from 'express';
import * as Sentry from '@sentry/serverless';
import { AuthenticationContext } from '@/auth-context';
import { getAuthenticationContext } from '@/api/auth/auth';
import {
  CustomApiCompliantException,
  isDesignedRetryResponse,
  TemporarilyUnavailableException
} from '@/exceptions';
import { Logger } from '@/logging';
import { MarketValidationError } from '@/marketplace/provider.types';
import {
  resetSampledMessagesForTests,
  sentryBeforeSend
} from '@/sentry.context';
import { customErrorMiddleware } from './api-error-middleware';
import { sentryExpressErrorHandler } from './sentry-express-error-handler';
import { listingsRefreshing } from './collect/collect-tdh-listings.service';
import { membershipEligibilityUnavailable } from './community-members/eligibility-unavailable';
import { WaveLogsUnavailableException } from './drops/wave-logs-timeout';
import { MarketProviderBusyException } from './marketplace/market-provider-read-budget';
import {
  executeMarketRequest,
  marketErrorMiddleware
} from './marketplace/marketplace.http';
import { snapshotUnavailable } from './waves/joined-wave-snapshot';
import { WriteBusyException } from './write-transaction-budget';

type SentEvent = {
  level?: string;
  message?: string;
  tags?: Record<string, string>;
  exception?: { values?: { type?: string; value?: string }[] };
};

const sent: SentEvent[] = [];

/** Errors by name, thrown from a route, as handlers throw them. */
const ERRORS: Record<string, () => unknown> = {
  listingsRefreshing: () => listingsRefreshing(),
  allWaveSnapshot: () => snapshotUnavailable('all'),
  joinedWaveSnapshot: () => snapshotUnavailable('joined'),
  eligibility: () =>
    membershipEligibilityUnavailable('invalidation_read_redis_error'),
  writeBusy: () => new WriteBusyException(),
  waveLogsTimeout: () => new WaveLogsUnavailableException(),
  unexpected: () => new TypeError('direction.toUpperCase is not a function'),
  plain503: () =>
    new CustomApiCompliantException(503, 'Undesigned unavailable'),
  plain500: () => new CustomApiCompliantException(500, 'Broken'),
  labelled500: () =>
    Object.assign(new CustomApiCompliantException(500, 'Labelled but 500'), {
      designedRetryLabel: 'NOT_A_RETRY'
    })
};

/** Market failures, thrown inside executeMarketRequest as the handlers do. */
const MARKET_ERRORS: Record<string, () => unknown> = {
  provider: () =>
    new MarketValidationError(
      'PROVIDER_UNAVAILABLE',
      'The marketplace provider could not complete the request.'
    ),
  chainSimulation: () =>
    new MarketValidationError(
      'PROVIDER_UNAVAILABLE',
      'The chain provider could not simulate this transaction. Try again when the connection is available.'
    ),
  unconfirmedPublish: () =>
    new MarketValidationError(
      'PROVIDER_UNAVAILABLE',
      'Publication could not be confirmed. Reconcile this order hash before retrying.',
      true
    ),
  busy: () => new MarketProviderBusyException(2),
  unexpected: () => new Error('wiring bug')
};

/** The named case's error factory; an unknown name is a test bug. */
function errorCase(
  cases: Record<string, () => unknown>,
  name: string
): () => unknown {
  const make = new Map(Object.entries(cases)).get(name);
  if (typeof make !== 'function') throw new Error(`Unknown case ${name}`);
  return make;
}

function testApp() {
  const app = express();
  app.get('/api/thrown/:name', (req: Request, _res: Response, next) => {
    next(errorCase(ERRORS, req.params.name)());
  });
  app.get('/api/market/orders', (req: Request, res: Response, next) => {
    const marketError = errorCase(MARKET_ERRORS, String(req.query.case));
    executeMarketRequest(req, async () => {
      throw marketError();
    }).then((body) => res.json(body), next);
  });
  // The order app.ts registers them in.
  app.use(marketErrorMiddleware);
  app.use(sentryExpressErrorHandler());
  app.use(customErrorMiddleware());
  app.use((_err: unknown, _req: Request, _res: Response, next: NextFunction) =>
    next()
  );
  // The response is already sent; stop before Express's final handler.
  app.use((_req: Request, _res: Response) => undefined);
  return app;
}

let server: Server;
let base: string;
const originalDsn = process.env.SENTRY_DSN;

beforeAll(async () => {
  process.env.SENTRY_DSN = 'https://public@sentry.example.invalid/1';
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    defaultIntegrations: false,
    beforeSend: sentryBeforeSend(),
    transport: () => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1] as unknown as [
          { type: string },
          SentEvent
        ][])
          if (header.type === 'event') sent.push(payload);
        return {};
      },
      flush: async () => true
    })
  });
  server = testApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await Sentry.close(1000);
  if (originalDsn === undefined) delete process.env.SENTRY_DSN;
  else process.env.SENTRY_DSN = originalDsn;
});

let warn: jest.SpyInstance;
beforeEach(() => {
  sent.length = 0;
  resetSampledMessagesForTests();
  jest
    .mocked(getAuthenticationContext)
    .mockResolvedValue(AuthenticationContext.notAuthenticated());
  warn = jest
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

async function call(path: string) {
  const response = await fetch(`${base}${path}`);
  await Sentry.flush(2000);
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: (await response.json()) as Record<string, unknown>
  };
}

const errorEvents = () => sent.filter((event) => event.exception);
const designedRetryLines = () =>
  warn.mock.calls
    .map((args) => String(args[0]))
    .filter((line) => line.startsWith('[DESIGNED_RETRY]'))
    .map((line) => JSON.parse(line.slice('[DESIGNED_RETRY] '.length)));

describe('designed retry responses and Sentry', () => {
  it.each([
    ['listingsRefreshing', 'LISTINGS_REFRESHING'],
    ['allWaveSnapshot', 'ALL_WAVE_SNAPSHOT_UNAVAILABLE'],
    ['joinedWaveSnapshot', 'JOINED_WAVE_SNAPSHOT_UNAVAILABLE'],
    ['writeBusy', 'WRITE_BUSY'],
    ['waveLogsTimeout', 'WAVE_LOGS_TIMEOUT']
  ])(
    'answers %s with 503, logs it and sends no Sentry error',
    async (name, label) => {
      const result = await call(`/api/thrown/${name}`);
      expect(result.status).toBe(503);
      expect(result.body.code).toBe(label);
      expect(errorEvents()).toHaveLength(0);
      expect(designedRetryLines()).toEqual([{ label, status: 503 }]);
    }
  );

  it.each([
    ['provider', 'The marketplace provider could not complete the request.'],
    [
      'chainSimulation',
      'The chain provider could not simulate this transaction. Try again when the connection is available.'
    ]
  ])(
    'answers the market %s 503 through the sanitizer without a Sentry error',
    async (name, message) => {
      const result = await call(`/api/market/orders?case=${name}`);
      expect(result.status).toBe(503);
      expect(result.body).toEqual({
        error: message,
        code: 'PROVIDER_UNAVAILABLE'
      });
      expect(errorEvents()).toHaveLength(0);
      expect(designedRetryLines()).toEqual([
        { label: 'PROVIDER_UNAVAILABLE', status: 503 }
      ]);
    }
  );

  it('keeps the eligibility body, counts it and samples it to Sentry as a warning', async () => {
    const first = await call('/api/thrown/eligibility');
    expect(first.status).toBe(503);
    expect(first.body).toEqual({
      error: 'Membership eligibility is temporarily unavailable'
    });
    expect(errorEvents()).toHaveLength(0);
    expect(sent).toEqual([
      expect.objectContaining({
        level: 'warning',
        message:
          'Membership eligibility unavailable: invalidation_read_redis_error',
        tags: expect.objectContaining({
          eligibility_reason: 'invalidation_read_redis_error'
        })
      })
    ]);
    expect(designedRetryLines()).toEqual([
      { label: 'MEMBERSHIP_ELIGIBILITY_UNAVAILABLE', status: 503 }
    ]);

    sent.length = 0;
    await call('/api/thrown/eligibility');
    // Within the hour: counted by the log lines, not sent again.
    expect(sent).toHaveLength(0);
    expect(designedRetryLines()).toHaveLength(2);
  });

  it('answers an over-budget provider read with 429 and Retry-After, not Sentry', async () => {
    const result = await call('/api/market/orders?case=busy');
    expect(result.status).toBe(429);
    expect(result.retryAfter).toBe('2');
    expect(result.body.code).toBe('MARKET_PROVIDER_BUSY');
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['unexpected', 500, 'TypeError'],
    ['plain503', 503, 'CustomApiCompliantException'],
    ['plain500', 500, 'CustomApiCompliantException'],
    ['labelled500', 500, 'CustomApiCompliantException']
  ])('still sends %s to Sentry', async (name, status, type) => {
    const result = await call(`/api/thrown/${name}`);
    expect(result.status).toBe(status);
    expect(errorEvents()).toHaveLength(1);
    expect(errorEvents()[0].exception?.values?.[0]?.type).toBe(type);
    expect(designedRetryLines()).toHaveLength(0);
  });

  it.each([
    ['unconfirmedPublish', 503],
    ['unexpected', 503]
  ])('still sends the market %s fault to Sentry', async (name, status) => {
    const result = await call(`/api/market/orders?case=${name}`);
    expect(result.status).toBe(status);
    expect(errorEvents()).toHaveLength(1);
    expect(designedRetryLines()).toHaveLength(0);
  });
});

describe('isDesignedRetryResponse', () => {
  it('accepts only 503 API errors that carry a label', () => {
    expect(
      isDesignedRetryResponse(
        new TemporarilyUnavailableException('x', { code: 'X' })
      )
    ).toBe(true);
    expect(
      isDesignedRetryResponse(
        new TemporarilyUnavailableException('x', { label: 'X' })
      )
    ).toBe(true);
    expect(
      isDesignedRetryResponse(new CustomApiCompliantException(503, 'x', 'X'))
    ).toBe(false);
    expect(
      isDesignedRetryResponse(
        Object.assign(new Error('x'), { designedRetryLabel: 'X' })
      )
    ).toBe(false);
    expect(isDesignedRetryResponse(ERRORS.labelled500())).toBe(false);
  });

  it('keeps Retry-After through the market sanitizer', () => {
    const next = jest.fn();
    marketErrorMiddleware(
      new TemporarilyUnavailableException('x', {
        code: 'X',
        retryAfterSeconds: 30
      }),
      { path: '/api/market/orders' } as Request,
      { set: jest.fn() } as unknown as Response,
      next
    );
    const copied = next.mock.calls[0][0];
    expect(isDesignedRetryResponse(copied)).toBe(true);
    expect(copied.retryAfterSeconds).toBe(30);
  });
});
