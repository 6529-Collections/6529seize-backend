import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';
import {
  fetchNextGenMetadata,
  NextGenMetadataFetchError
} from './nextgen-metadata';

function metadataResponse({
  body = '{"name":"Token"}',
  status = 200,
  contentType = 'application/json'
}: {
  body?: string;
  contentType?: string;
  status?: number;
}) {
  return {
    ok: status < 400,
    status,
    text: jest.fn().mockResolvedValue(body),
    headers: {
      get: jest.fn((header: string) =>
        header.toLowerCase() === 'content-type' ? contentType : null
      )
    }
  };
}

describe('fetchNextGenMetadata', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.resetAllMocks();
  });

  it('retries retryable HTTP failures before returning metadata', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(metadataResponse({ status: 500 }))
      .mockResolvedValueOnce(metadataResponse({}));
    global.fetch = fetchMock as any;

    await expect(
      fetchNextGenMetadata('https://metadata.example/token/1')
    ).resolves.toEqual({ name: 'Token' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry invalid metadata payloads', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      metadataResponse({
        body: '<html>bad</html>',
        contentType: 'text/html'
      })
    );
    global.fetch = fetchMock as any;

    await expect(
      fetchNextGenMetadata('https://metadata.example/token/1')
    ).rejects.toMatchObject({
      retryable: false
    } as Partial<NextGenMetadataFetchError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const uri = `https://arweave.net/${'a'.repeat(43)}/1`;
  const alternative = getArweaveFallbackUrls(uri)[0];

  it.each([404, 503])(
    'recovers Arweave HTTP %s through another gateway',
    async (status) => {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce(metadataResponse({ status }))
        .mockResolvedValueOnce(metadataResponse({}));
      global.fetch = fetchMock;
      await expect(fetchNextGenMetadata(uri)).resolves.toEqual({
        name: 'Token'
      });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        uri,
        alternative
      ]);
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    }
  );

  it.each(['<html>gateway error</html>', '{}'])(
    'rejects unusable HTTP-200 Arweave metadata inside the gateway attempt: %s',
    async (body) => {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce(metadataResponse({ body }))
        .mockResolvedValueOnce(metadataResponse({}));
      global.fetch = fetchMock;
      await expect(fetchNextGenMetadata(uri)).resolves.toEqual({
        name: 'Token'
      });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        uri,
        alternative
      ]);
    }
  );

  it('recovers a failed Arweave body read', async () => {
    const failed = metadataResponse({});
    failed.text.mockRejectedValue(new Error('body interrupted'));
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(metadataResponse({}));
    global.fetch = fetchMock;
    await expect(fetchNextGenMetadata(uri)).resolves.toEqual({ name: 'Token' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      uri,
      alternative
    ]);
  });

  it('aborts a stalled Arweave body before trying another gateway', async () => {
    jest.useFakeTimers();
    try {
      let stalledSignal: AbortSignal | undefined;
      const fetchMock = jest
        .fn()
        .mockImplementationOnce(async (_url, init) => {
          stalledSignal = init.signal;
          const stalled = metadataResponse({});
          stalled.text.mockImplementation(
            () =>
              new Promise((_resolve, reject) => {
                stalledSignal!.addEventListener(
                  'abort',
                  () => reject(new Error('aborted')),
                  { once: true }
                );
              })
          );
          return stalled;
        })
        .mockResolvedValueOnce(metadataResponse({}));
      global.fetch = fetchMock;
      const pending = fetchNextGenMetadata(uri);
      await jest.advanceTimersByTimeAsync(10001);
      await expect(pending).resolves.toEqual({ name: 'Token' });
      expect(stalledSignal?.aborted).toBe(true);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        uri,
        alternative
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the overall Arweave deadline across stalled gateways', async () => {
    jest.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      global.fetch = jest.fn(async (_url, init) => {
        const signal = init!.signal!;
        signals.push(signal);
        const stalled = metadataResponse({});
        stalled.text.mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true }
              );
            })
        );
        return stalled as unknown as Response;
      });
      const failure = expect(fetchNextGenMetadata(uri)).rejects.toThrow(
        'deadline exceeded'
      );
      await jest.advanceTimersByTimeAsync(30001);
      await failure;
      expect(signals.length).toBeGreaterThan(1);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports an exhausted Arweave failure after all distinct candidates', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(metadataResponse({ status: 404 }));
    global.fetch = fetchMock;
    await expect(fetchNextGenMetadata(uri)).rejects.toMatchObject({
      status: 404
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(
      Array.from(new Set([uri, ...getArweaveFallbackUrls(uri)]))
    );
  });

  it('retains a single non-Arweave 404 attempt', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(metadataResponse({ status: 404 }));
    global.fetch = fetchMock;
    await expect(
      fetchNextGenMetadata('https://metadata.example/1')
    ).rejects.toMatchObject({ status: 404, retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves a native Arweave metadata URI through the shared registry', async () => {
    const nativeUri = `ar://${'a'.repeat(43)}/1`;
    const fetchMock = jest.fn().mockResolvedValue(metadataResponse({}));
    global.fetch = fetchMock;
    await expect(fetchNextGenMetadata(nativeUri)).resolves.toEqual({
      name: 'Token'
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      getArweaveFallbackUrls(nativeUri)[0]
    );
  });

  it('retains three same-URL attempts for an exhausted non-Arweave server error', async () => {
    const url = 'https://metadata.example/1';
    const fetchMock = jest
      .fn()
      .mockResolvedValue(metadataResponse({ status: 503 }));
    global.fetch = fetchMock;
    await expect(fetchNextGenMetadata(url)).rejects.toMatchObject({
      status: 503,
      retryable: true
    });
    expect(fetchMock.mock.calls.map(([candidate]) => candidate)).toEqual([
      url,
      url,
      url
    ]);
  });

  it('preserves non-Arweave body errors without adding retries', async () => {
    const response = metadataResponse({});
    const error = new Error('ordinary body interrupted');
    response.text.mockRejectedValue(error);
    const fetchMock = jest.fn().mockResolvedValue(response);
    global.fetch = fetchMock;
    await expect(
      fetchNextGenMetadata('https://metadata.example/1')
    ).rejects.toBe(error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
