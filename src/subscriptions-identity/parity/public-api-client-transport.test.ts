import fetch from 'node-fetch';
import { Readable } from 'node:stream';
import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';
import { PublicApiClient, REQUEST_HEADERS } from './public-api-client';

jest.mock('node-fetch', () => ({ __esModule: true, default: jest.fn() }));
const { Response } =
  jest.requireActual<typeof import('node-fetch')>('node-fetch');
const transport = jest.mocked(fetch);
const uri = `https://arweave.net/${'a'.repeat(43)}`;

afterEach(() => jest.resetAllMocks());

it('passes cancellation through the default transport across failover and sandbox redirects', async () => {
  const alternate = getArweaveFallbackUrls(uri)[0];
  const sandbox = `https://${'a'.repeat(52)}.ardrive.net/${'a'.repeat(43)}`;
  const redirect = new Response(Readable.from(['redirect body']), {
    status: 302,
    headers: { location: sandbox }
  });
  transport
    .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    .mockResolvedValueOnce(redirect)
    .mockResolvedValueOnce(new Response('published bytes'));
  let now = 0;
  const client = new PublicApiClient({
    baseUrl: 'https://api.example/api',
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    }
  });
  await expect(client.getText(uri)).resolves.toBe('published bytes');
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    uri,
    alternate,
    sandbox
  ]);
  expect((redirect.body as Readable).destroyed).toBe(true);
  for (const [, options] of transport.mock.calls) {
    expect(options).toEqual({
      redirect: 'manual',
      headers: REQUEST_HEADERS,
      signal: expect.any(AbortSignal)
    });
    expect(options?.signal?.aborted).toBe(true);
  }
});
