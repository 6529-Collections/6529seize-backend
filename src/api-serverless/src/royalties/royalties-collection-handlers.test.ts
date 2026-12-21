import express from 'express';
import { Server } from 'node:http';

// The validator files are build output that the CI test job does not
// generate; build this operation's validators from openapi.yaml instead.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .specValidatorSet(['getCollectionRoyalties'])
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
jest.mock('./royalties.db', () => ({
  fetchRoyalties: jest.fn()
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { MEMES_CONTRACT } from '@/constants';
import { Logger } from '@/logging';
import { fetchRoyalties } from './royalties.db';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

// GET /royalties/collection/:collection_type is a raw generated route: the
// handler sends JSON, CSV or the text 404 itself.

const row = () => ({
  token_id: 3,
  contract: MEMES_CONTRACT,
  name: 'Three',
  artist: 'A',
  thumbnail: 'https://example.test/3.png',
  volume: 1.5,
  proceeds: 0.1,
  artist_split: 0.5,
  artist_take: 0.05
});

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
  baseUrl = `http://127.0.0.1:${address.port}/api/royalties/collection`;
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
  jest
    .mocked(fetchRoyalties)
    .mockReset()
    .mockResolvedValue([row()] as never);
});
afterEach(() => jest.restoreAllMocks());

describe('royalties collection report', () => {
  it('awaits the query and responds with its rows', async () => {
    const response = await fetch(
      `${baseUrl}/memes?from_date=2026-01-01&to_date=2026-01-31&artist=A`
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(await response.json()).toEqual([row()]);
    expect(fetchRoyalties).toHaveBeenCalledWith(
      'memes',
      false,
      'A',
      '2026-01-01',
      '2026-01-31',
      undefined,
      undefined
    );
  });

  it('forwards the primary flag and an integer block bound only', async () => {
    await fetch(
      `${baseUrl}/memelab?primary=true&from_block=100.5&to_block=102`
    );

    expect(fetchRoyalties).toHaveBeenCalledWith(
      'memelab',
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      102
    );
  });

  it('downloads CSV without the thumbnail', async () => {
    const response = await fetch(`${baseUrl}/memes?download=true`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/csv; charset=utf-8'
    );
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="royalties_memes.csv"'
    );
    expect((await response.text()).split(/\r?\n/)[0]).toBe(
      'token_id,contract,name,artist,volume,proceeds,artist_split,artist_take'
    );
  });

  it('answers the text 404 for another collection, byte for byte', async () => {
    const response = await fetch(`${baseUrl}/nextgen`);

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe(
      'text/html; charset=utf-8'
    );
    expect(response.headers.get('content-length')).toBe('9');
    expect(response.headers.get('etag')).toBe(
      'W/"9-R1yEhnOj95+nePAcK9WnIdTEFwc"'
    );
    expect(await response.text()).toBe('Not found');
    expect(fetchRoyalties).not.toHaveBeenCalled();
  });

  it('answers a query failure with the error middleware instead of leaving the request open', async () => {
    jest.mocked(fetchRoyalties).mockRejectedValue(new Error('db down'));

    const response = await fetch(`${baseUrl}/memes`);

    expect(response.status).toBe(500);
  });

  it.each(['yesterday', '2026-13-45', '2026-01-01; DROP'])(
    'rejects the malformed date %p',
    async (value) => {
      const response = await fetch(
        `${baseUrl}/memes?to_date=${encodeURIComponent(value)}`
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: expect.any(String) });
      expect(fetchRoyalties).not.toHaveBeenCalled();
    }
  );

  it('checks JSON rows against the contract and leaves CSV unchecked', async () => {
    // Sends a wrong `volume` type on purpose to see the mismatch reported.
    responseContract.allowResponseMismatches();
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const responseMismatches = () =>
      warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith('openapi_contract_mismatch '))
        .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
        .filter(
          (fields) =>
            fields.operationId === 'getCollectionRoyalties' &&
            fields.direction === 'response'
        );

    await fetch(`${baseUrl}/memes`);
    expect(responseMismatches()).toEqual([]);

    // Fresh rows per call: the CSV path drops the thumbnail in place.
    jest
      .mocked(fetchRoyalties)
      .mockImplementation(async () => [{ ...row(), volume: 'high' }] as never);
    await fetch(`${baseUrl}/memes?download=true`);
    expect(responseMismatches()).toEqual([]);

    const response = await fetch(`${baseUrl}/memes`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ ...row(), volume: 'high' }]);
    expect(responseMismatches()).toEqual([
      expect.objectContaining({ status: 200, instancePath: '/*/volume' })
    ]);
  });
});
