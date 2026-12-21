import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';
import { sha256Hex } from '@/subscriptions-identity/opening/opening-file';
import { fetchVerifiedPublishedFile, publicFetcher } from './published-file';

const transport = jest
  .spyOn(globalThis, 'fetch')
  .mockRejectedValue(new Error('Unexpected network request'));

afterAll(() => transport.mockRestore());

const uri = `https://arweave.net/${'a'.repeat(43)}`;
const text = '{"format":"published-opening","balances":[]}';
const expectedHash = sha256Hex(text);

afterEach(() => {
  transport.mockReset().mockRejectedValue(new Error('Unexpected request'));
  jest.useRealTimers();
});

it.each([404, 503])(
  'recovers HTTP %s through another gateway',
  async (status) => {
    const failed = new Response('unavailable', { status });
    transport
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(new Response(text));
    await expect(
      fetchVerifiedPublishedFile(uri, expectedHash, publicFetcher)
    ).resolves.toBe(text);
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      uri,
      getArweaveFallbackUrls(uri)[0]
    ]);
    expect(failed.bodyUsed).toBe(true);
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
  }
);

it('rejects a wrong HTTP-200 body inside the attempt and accepts hash-matching bytes', async () => {
  transport
    .mockResolvedValueOnce(new Response('<html>gateway error</html>'))
    .mockResolvedValueOnce(new Response(text));
  await expect(
    fetchVerifiedPublishedFile(uri, expectedHash, publicFetcher)
  ).resolves.toBe(text);
  expect(transport).toHaveBeenCalledTimes(2);
});

it('keeps the byte order mark when validating the published text', async () => {
  const marked = '\uFEFF' + text;
  transport
    .mockResolvedValueOnce(new Response(marked))
    .mockResolvedValueOnce(new Response(text));
  await expect(
    fetchVerifiedPublishedFile(uri, expectedHash, publicFetcher)
  ).resolves.toBe(text);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    uri,
    getArweaveFallbackUrls(uri)[0]
  ]);
});

it('cancels a stalled body and recovers within the shared deadline', async () => {
  jest.useFakeTimers();
  try {
    let firstSignal: AbortSignal | undefined;
    transport.mockImplementationOnce(async (_url, options) => {
      firstSignal = options?.signal as AbortSignal;
      const response = new Response('');
      jest.spyOn(response, 'arrayBuffer').mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            firstSignal!.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              {
                once: true
              }
            );
          })
      );
      return response;
    });
    transport.mockResolvedValueOnce(new Response(text));
    const pending = fetchVerifiedPublishedFile(
      uri,
      expectedHash,
      publicFetcher
    );
    await jest.advanceTimersByTimeAsync(15_001);
    await expect(pending).resolves.toBe(text);
    expect(firstSignal?.aborted).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    // Shared teardown hooks run before this file's afterEach and need real timers.
    jest.useRealTimers();
  }
});

it('fails after all gateways return bytes that do not match the journal', async () => {
  transport.mockImplementation(async () => new Response('wrong file'));
  await expect(
    fetchVerifiedPublishedFile(uri, expectedHash, publicFetcher)
  ).rejects.toThrow('does not hash to');
  const candidates = new Set([uri, ...getArweaveFallbackUrls(uri)]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual(
    Array.from(candidates)
  );
});

it('retains the integrity check for an injected fetcher that ignores validation', async () => {
  await expect(
    fetchVerifiedPublishedFile(uri, expectedHash, async () => 'wrong file')
  ).rejects.toThrow('does not hash to');
});

it('keeps an unrelated HTTPS file on its original transport without gateway rotation', async () => {
  transport.mockResolvedValueOnce(new Response('missing', { status: 404 }));
  await expect(publicFetcher('https://files.example/opening')).rejects.toThrow(
    'answered 404'
  );
  expect(transport).toHaveBeenCalledTimes(1);
});
