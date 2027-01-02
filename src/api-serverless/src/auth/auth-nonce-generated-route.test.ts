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
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

failOnResponseMismatches();

const SIGNER = '0x1111111111111111111111111111111111111111';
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

async function getNonce(
  shortNonce: string | undefined
): Promise<{ status: number; nonce?: string }> {
  const query = new URLSearchParams({ signer_address: SIGNER });
  if (shortNonce !== undefined) query.set('short_nonce', shortNonce);
  const response = await fetch(`${baseUrl}?${query}`);
  const body = (await response.json()) as { nonce?: string };
  return { status: response.status, nonce: body.nonce };
}

describe('GET /auth/nonce', () => {
  it.each(['true', 'false', undefined, 'TRUE', 'False'])(
    'retires short_nonce=%s',
    async (short) => {
      expect(await getNonce(short)).toEqual({ status: 410, nonce: undefined });
    }
  );
});
