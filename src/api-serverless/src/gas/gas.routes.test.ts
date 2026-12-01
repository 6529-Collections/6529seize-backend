import express from 'express';
import { Server } from 'node:http';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { MEMES_CONTRACT } from '@/constants';
import { fetchGas } from './gas.db';
import gasRoutes from './gas.routes';

jest.mock('./gas.db');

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

beforeAll(async () => {
  const app = express();
  app.use('/api/gas', gasRoutes);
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
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  jest.mocked(fetchGas).mockReset().mockResolvedValue([databaseRow]);
});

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
