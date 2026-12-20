import express from 'express';
import { Server } from 'node:http';

// The validator files are build output that the CI test job does not
// generate; build this operation's validators from openapi.yaml instead.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .specValidatorSet(['getNonce'])
}));

jest.mock('@/api/auth/auth', () => ({
  getJwtSecret: () => 'auth-nonce-generated-route-test-secret',
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import {
  classifyRequest,
  OpenApiValidationReporter
} from '@/api/openapi-validation/openapi-validation-reporter';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

failOnResponseMismatches();

// GET /auth/nonce publishes short_nonce as a boolean. Its Joi rule, which
// answers the request, also takes true or false in another letter case
// (True, FALSE); the request validator reads only the lowercase forms as
// booleans, so those requests are a reviewed leniency, not drift.

const SIGNER = '0x1111111111111111111111111111111111111111';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let server: Server;
let baseUrl: string;
const env = {
  OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
  OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE,
  AUTH_LEGACY_TEXT_LOGIN_DISABLED: process.env.AUTH_LEGACY_TEXT_LOGIN_DISABLED
};

beforeAll(async () => {
  process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
  delete process.env.AUTH_LEGACY_TEXT_LOGIN_DISABLED;
  const app = express();
  app.use('/api', generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing test port');
  }
  baseUrl = `http://127.0.0.1:${address.port}/api/auth/nonce`;
});

afterAll(async () => {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

let reportRequest: jest.SpyInstance<
  ReturnType<OpenApiValidationReporter['reportRequest']>,
  Parameters<OpenApiValidationReporter['reportRequest']>
>;

beforeEach(() => {
  reportRequest = jest.spyOn(
    OpenApiValidationReporter.prototype,
    'reportRequest'
  );
});

afterEach(() => {
  reportRequest.mockRestore();
});

/** Each finished request's verdict, as the reporter classifies it. */
function requestVerdicts() {
  return () =>
    reportRequest.mock.calls.map(([context, request, joiRejection]) => ({
      status: context.statusCode,
      mismatch: request.mismatch,
      outcome: classifyRequest({
        operationId: context.operationId,
        requestValid: request.valid,
        reviewedLeniency: request.reviewedLeniency,
        statusCode: context.statusCode,
        joiRejection
      })
    }));
}

async function getNonce(
  shortNonce: string | undefined
): Promise<{ status: number; nonce?: string }> {
  const query = new URLSearchParams({ signer_address: SIGNER });
  if (shortNonce !== undefined) query.set('short_nonce', shortNonce);
  const response = await fetch(`${baseUrl}?${query}`);
  const body = (await response.json()) as { nonce?: string };
  return { status: response.status, nonce: body.nonce };
}

describe('GET /auth/nonce short_nonce', () => {
  it.each(['true', 'false', undefined])(
    'takes short_nonce=%s with no request mismatch',
    async (shortNonce) => {
      const verdicts = requestVerdicts();
      const { status, nonce } = await getNonce(shortNonce);
      expect(status).toBe(200);
      expect(UUID.test(nonce ?? '')).toBe(shortNonce === 'true');
      expect(verdicts()).toEqual([
        expect.objectContaining({ status: 200, outcome: undefined })
      ]);
    }
  );

  it.each([
    ['True', true],
    ['TRUE', true],
    ['tRuE', true],
    ['False', false],
    ['FALSE', false]
  ])(
    'answers short_nonce=%s as the lowercase value, a reviewed leniency',
    async (shortNonce, short) => {
      const verdicts = requestVerdicts();
      const { status, nonce } = await getNonce(shortNonce);
      expect(status).toBe(200);
      expect(UUID.test(nonce ?? '')).toBe(short);
      expect(verdicts()).toEqual([
        {
          status: 200,
          mismatch: expect.objectContaining({
            location: 'query',
            path: '/short_nonce',
            keyword: 'type'
          }),
          outcome: 'request_invalid_accepted_reviewed'
        }
      ]);
    }
  );

  it.each(['1', 'yes', ' true'])(
    'refuses short_nonce=%j with 400, as before',
    async (shortNonce) => {
      const verdicts = requestVerdicts();
      const { status } = await getNonce(shortNonce);
      expect(status).toBe(400);
      expect(verdicts()).toEqual([
        expect.objectContaining({
          status: 400,
          outcome: 'request_invalid_rejected'
        })
      ]);
    }
  );
});
