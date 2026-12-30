import fetchGitHub from './fetch-github';

describe('Release context HTTP transport', () => {
  const url = 'https://api.example.test/compare';
  const options = {
    headers: { Accept: 'application/json' },
    signal: new AbortController().signal,
    redirect: 'error' as const
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps headers, cancellation and the redirect policy on the wire', async () => {
    const body = JSON.stringify({ status: 'é' });
    const transport = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(body));
    const response = await fetchGitHub(url, {
      ...options,
      size: Buffer.byteLength(body)
    });
    expect(transport).toHaveBeenCalledWith(url, options);
    await expect(response.json()).resolves.toEqual({ status: 'é' });
  });

  it('stops when decoded bytes cross the limit even without a length', async () => {
    const cancel = jest.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('"'));
        controller.enqueue(Buffer.from('é"'));
      },
      cancel
    });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream));
    const response = await fetchGitHub(url, { ...options, size: 3 });
    await expect(response.json()).rejects.toThrow(RangeError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it('releases the body while retaining the retry status and headers', async () => {
    const reply = new Response('busy', {
      status: 429,
      headers: { 'Retry-After': '4' }
    });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(reply);
    const result = await fetchGitHub(url, { ...options, size: 1 });
    expect(result.status).toBe(429);
    expect(result.ok).toBe(false);
    expect(result.headers.get('Retry-After')).toBe('4');
    expect(reply.bodyUsed).toBe(true);
  });
});
