import express from 'express';
import { Server } from 'node:http';

// The validator files are build output that the CI test job does not
// generate; build this operation's validators from openapi.yaml instead.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .specValidatorSet(['getCollectionGas'])
}));

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));
jest.mock('@/api/request-cache', () => ({
  cacheRequest: () => (_req: unknown, _res: unknown, next: () => void) => next()
}));
jest.mock('./gas.db');

import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { MEMES_CONTRACT } from '@/constants';
import { Logger } from '@/logging';
import { fetchGas } from './gas.db';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

// GET /gas/collection/:collection_type is a raw generated route: the
// handler sends JSON, CSV or the text 404 itself.

const row = {
  token_id: 12,
  contract: MEMES_CONTRACT,
  name: null,
  artist: 'Test Artist',
  thumbnail: null,
  gas: 0.25
};
const databaseRow = { ...row, internal_fixture: true };

let server: Server;
let baseUrl: string;
const validationEnv = {
  OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
  OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
};

beforeAll(async () => {
  process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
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
  baseUrl = `http://127.0.0.1:${address.port}/api/gas/collection`;
});

afterAll(async () => {
  for (const [name, value] of Object.entries(validationEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  jest.mocked(fetchGas).mockReset().mockResolvedValue([databaseRow]);
});
afterEach(() => jest.restoreAllMocks());

it('returns the documented JSON fields and forwards primary range filters', async () => {
  const response = await fetch(
    `${baseUrl}/memes?primary=true&from_date=2026-01-01&from_block=100.5&to_block=102`
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^application\/json/);
  expect(await response.json()).toEqual([row]);
  expect(fetchGas).toHaveBeenCalledWith(
    'memes',
    true,
    undefined,
    '2026-01-01',
    undefined,
    undefined,
    102
  );
});

it('downloads CSV with the documented columns', async () => {
  const response = await fetch(`${baseUrl}/memes?download=true`);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/csv/);
  expect(response.headers.get('content-disposition')).toContain(
    'gas_memes.csv'
  );
  expect((await response.text()).split(/\r?\n/)[0]).toBe(
    'token_id,contract,name,artist,gas'
  );
});

it('returns the documented 404 for an unknown collection', async () => {
  const response = await fetch(`${baseUrl}/unknown`);
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toMatch(/^text\/html/);
  expect(await response.text()).toBe('Not found');
  expect(fetchGas).not.toHaveBeenCalled();
});

it.each([
  { filter: 'date', query: 'from_date=yesterday' },
  { filter: 'artist', query: `artist=${'a'.repeat(201)}` }
])('rejects an invalid $filter filter', async ({ query }) => {
  const response = await fetch(`${baseUrl}/memes?${query}`);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: expect.any(String) });
  expect(fetchGas).not.toHaveBeenCalled();
});

it('answers the text 404 byte for byte, headers too', async () => {
  const response = await fetch(`${baseUrl}/MEMES`);
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(response.headers.get('content-length')).toBe('9');
  expect(response.headers.get('etag')).toBe(
    'W/"9-R1yEhnOj95+nePAcK9WnIdTEFwc"'
  );
  expect(await response.text()).toBe('Not found');
});

it('checks JSON rows against the contract and leaves CSV unchecked', async () => {
  // Sends `gas: 'a lot'` on purpose to see the mismatch reported.
  responseContract.allowResponseMismatches();
  const warn = jest.spyOn(Logger.prototype, 'warn');
  const responseMismatches = () =>
    warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('openapi_contract_mismatch '))
      .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
      .filter(
        (fields) =>
          fields.operationId === 'getCollectionGas' &&
          fields.direction === 'response'
      );

  await fetch(`${baseUrl}/memes`);
  expect(responseMismatches()).toEqual([]);

  jest
    .mocked(fetchGas)
    .mockResolvedValue([{ ...databaseRow, gas: 'a lot' } as never]);
  await fetch(`${baseUrl}/memes?download=true`);
  expect(responseMismatches()).toEqual([]);

  const response = await fetch(`${baseUrl}/memes`);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([{ ...row, gas: 'a lot' }]);
  expect(responseMismatches()).toEqual([
    expect.objectContaining({ status: 200, instancePath: '/*/gas' })
  ]);
  // The guard sees the reporter's own EMF line, end to end.
  expect(responseContract.seen()).toEqual([
    {
      operationId: 'getCollectionGas',
      path: '/*/gas',
      keyword: 'type',
      status: 200
    }
  ]);
});
