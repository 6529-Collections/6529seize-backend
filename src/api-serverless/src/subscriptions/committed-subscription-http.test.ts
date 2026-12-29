import { randomUUID } from 'node:crypto';
import type { ApiCommittedSubscriptionPreview } from '@/api/generated/models/ApiCommittedSubscriptionPreview';
import type { ApiCommittedSubscriptionReceipt } from '@/api/generated/models/ApiCommittedSubscriptionReceipt';
import type { Server } from 'node:http';
import express from 'express';
import { sign } from 'jsonwebtoken';
import passport from 'passport';
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';
import { GenericContainer } from 'testcontainers';
import generatedRoutes from '@/api/generated/routes/openapi-generated.routes';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getRedisClient, initRedis } from '@/redis';

// Preserve inherited Passport methods across ts-jest's namespace transform.
jest.mock('passport', () => {
  const actual = jest.requireActual<typeof import('passport')>('passport');
  return {
    __esModule: true,
    default: actual,
    use: actual.use.bind(actual),
    authenticate: actual.authenticate.bind(actual)
  };
});

it('binds generated subscription routes and trial receipts to the direct authenticated wallet', async () => {
  const env = process.env;
  const secret = randomUUID();
  const wallet = '0x' + 'a'.repeat(40);
  const other = '0x' + 'b'.repeat(40);
  const container = await new GenericContainer('redis:7.4.5-alpine')
    .withExposedPorts(6379)
    .start();
  let server: Server | undefined;
  let ownsRedis = false;
  try {
    expect(getRedisClient()).toBeNull();
    process.env = {
      ...env,
      NODE_ENV: 'development',
      DROP_FORGE_STAGE: 'staging',
      DISABLE_COMMITTED_TRIAL: '',
      FORCE_AVOID_REDIS: 'false',
      REDIS_URL: container.getHost(),
      REDIS_PORT: String(container.getMappedPort(6379)),
      REDIS_TLS: 'false'
    };
    delete process.env.REDIS_PASSWORD;
    ownsRedis = true;
    await initRedis({
      failFast: {
        commandTimeoutMs: 3000,
        connectTimeoutMs: 3000,
        initialConnectTimeoutMs: 10000,
        maxReconnectDelayMs: 2000
      }
    });
    const redis = getRedisClient();
    if (!redis?.isReady) throw new Error('Disposable Redis did not start');
    passport.use(
      new JwtStrategy(
        {
          jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
          secretOrKey: secret
        },
        (payload, done) => done(null, payload)
      )
    );
    const app = express();
    app.use(passport.initialize());
    app.use(express.json());
    app.use('/api', generatedRoutes);
    app.use(customErrorMiddleware());
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('No test port');
    const call = (path: string, owner?: string, body?: unknown) =>
      fetch(
        `http://127.0.0.1:${addr.port}/api/subscriptions/committed/${path}`,
        {
          method: body ? 'POST' : 'GET',
          headers: {
            'content-type': 'application/json',
            ...(owner
              ? {
                  authorization:
                    'Bearer ' +
                    sign({ wallet: owner }, secret, { expiresIn: 60 })
                }
              : {})
          },
          body: JSON.stringify(body)
        }
      );
    const preview = 'preview?seasons=1&quantity=1';
    expect((await call(preview)).status).toBe(401);
    expect(await redis.dbSize()).toBe(0);
    const flexible = 'preview?plan=FLEXIBLE&cards=39&quantity=1';
    const estimate = await call(flexible, wallet);
    expect(estimate.status).toBe(200);
    expect(await estimate.json()).toMatchObject({
      quote: {
        plan: 'FLEXIBLE',
        priority: false,
        status: 'PREVIEW_ONLY',
        card_count: 39
      }
    });
    expect(await redis.dbSize()).toBe(0);
    for (const rejected of [
      'cards=1&seasons=1',
      'seasons=17',
      'cards=0',
      'cards=99999',
      'plan=INVALID&cards=1',
      'season_number=1'
    ]) {
      expect(
        (await call('preview?quantity=1&' + rejected, wallet)).status
      ).toBe(400);
    }
    const response = await call(preview, wallet);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const { quote } =
      (await response.json()) as ApiCommittedSubscriptionPreview;
    const request = {
      seasons: 1,
      quantity: 1,
      quote_id: quote.quote_id,
      idempotency_key: randomUUID(),
      accept_terms: true
    };
    expect((await call('confirm', other, request)).status).toBe(409);
    const confirmation = await call('confirm', wallet, request);
    expect(confirmation.status).toBe(200);
    const receipt =
      (await confirmation.json()) as ApiCommittedSubscriptionReceipt;
    expect(receipt).toMatchObject({ wallet, simulation: true, quote });
    expect(await (await call('confirm', wallet, request)).json()).toEqual(
      receipt
    );
    expect(await (await call(preview, other)).json()).not.toHaveProperty(
      'commitment'
    );
    const comparison = await call(flexible, wallet);
    expect(await comparison.json()).not.toHaveProperty('commitment');
    const reset = { commitment_id: receipt.id };
    expect((await call('reset', other, reset)).status).toBe(409);
    expect(await (await call(preview, wallet)).json()).toMatchObject({
      commitment: receipt
    });
    expect((await call('reset', wallet, reset)).status).toBe(200);
    expect((await call('confirm', wallet, request)).status).toBe(409);
    const shortPreview = await call(
      'preview?plan=COMMITTED&quantity=2&cards=38',
      wallet
    );
    const short =
      (await shortPreview.json()) as ApiCommittedSubscriptionPreview;
    expect(short.quote).toMatchObject({
      cards: 38,
      quantity: 2,
      priority: false,
      status: 'AVAILABLE'
    });
    const pay = {
      cards: 38,
      quantity: 2,
      quote_id: short.quote.quote_id,
      idempotency_key: randomUUID(),
      accept_terms: true
    };
    expect((await call('confirm', wallet, { ...pay, seasons: 1 })).status).toBe(
      400
    );
    expect((await call('confirm', wallet, { ...pay, cards: 39 })).status).toBe(
      409
    );
    expect((await call('confirm', wallet, pay)).status).toBe(200);
    expect(await (await call(preview, wallet)).json()).toMatchObject({
      commitment: { quote: short.quote }
    });
  } finally {
    process.env = env;
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    const client = ownsRedis ? getRedisClient() : null;
    if (client?.isOpen) await client.disconnect();
    await container.stop();
  }
}, 120000);
