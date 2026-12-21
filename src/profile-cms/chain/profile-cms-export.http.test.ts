import { getJson } from './profile-cms-export.run';

describe('Profile export HTTP checks', () => {
  const url = 'https://api.example.test/profile';

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keeps the status and does not follow redirects', async () => {
    const request = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{"value":1}', { status: 409 }));
    await expect(getJson(url)).resolves.toEqual({
      status: 409,
      body: { value: 1 }
    });
    expect(request).toHaveBeenCalledWith(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: expect.any(AbortSignal)
    });
  });

  it('reports invalid JSON as null', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('missing'));
    await expect(getJson(url)).resolves.toEqual({ status: 200, body: null });
  });

  it('cancels a stalled read and clears its timer', async () => {
    jest.useFakeTimers();
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, request) =>
        new Promise<Response>((_, reject) => {
          request?.signal?.addEventListener('abort', () =>
            reject(new Error('read timeout'))
          );
        })
    );
    const result = expect(getJson(url)).rejects.toThrow('read timeout');
    await jest.advanceTimersByTimeAsync(10_000);
    await result;
    expect(jest.getTimerCount()).toBe(0);
  });
});
