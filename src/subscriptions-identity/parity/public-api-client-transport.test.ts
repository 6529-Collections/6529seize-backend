import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';
import { PublicApiClient, REQUEST_HEADERS } from './public-api-client';

const uri = `https://arweave.net/${'a'.repeat(43)}`;

afterEach(() => jest.restoreAllMocks());

it('passes cancellation through the default transport across failover and sandbox redirects', async () => {
  const transport = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'));
  const alternate = getArweaveFallbackUrls(uri)[0];
  const sandbox = `https://${'a'.repeat(52)}.ardrive.net/${'a'.repeat(43)}`;
  const cancel = jest.fn().mockRejectedValue(new Error('stream failed'));
  const redirect = new Response(new ReadableStream({ cancel }), {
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
  expect(cancel).toHaveBeenCalledTimes(1);
  for (const [, options] of transport.mock.calls) {
    expect(options).toEqual({
      redirect: 'manual',
      headers: REQUEST_HEADERS,
      signal: expect.any(AbortSignal)
    });
    expect(options?.signal?.aborted).toBe(true);
  }
});
