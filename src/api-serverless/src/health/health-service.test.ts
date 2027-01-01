import { getIpfsHealth } from './health.service';

const transport = jest.spyOn(globalThis, 'fetch').mockReset();
afterAll(() => transport.mockRestore());
jest.mock('../../../logging', () => ({
  Logger: {
    get: () => ({ warn: jest.fn() })
  }
}));

const originalIpfsApiEndpoint = process.env.IPFS_API_ENDPOINT;

describe('IPFS health', () => {
  beforeEach(() => {
    jest.useRealTimers();
    transport.mockReset();
    process.env.IPFS_API_ENDPOINT = 'https://api-ipfs.6529.io/';
  });

  afterAll(() => {
    if (originalIpfsApiEndpoint === undefined) {
      delete process.env.IPFS_API_ENDPOINT;
    } else {
      process.env.IPFS_API_ENDPOINT = originalIpfsApiEndpoint;
    }
  });

  it('reports healthy for a successful server-to-server response', async () => {
    const response = new Response('healthy');
    const cancel = jest.spyOn(response.body!, 'cancel');
    transport.mockResolvedValue(response);

    await expect(getIpfsHealth()).resolves.toEqual({ healthy: true });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledWith('https://api-ipfs.6529.io/health', {
      headers: {
        Accept: 'application/json',
        'User-Agent': '6529-api-health/1.0'
      },
      signal: expect.any(AbortSignal)
    });
  });

  it('reports degraded for a non-success response', async () => {
    const response = new Response('unavailable', { status: 503 });
    const cancel = jest.spyOn(response.body!, 'cancel');
    transport.mockResolvedValue(response);

    await expect(getIpfsHealth()).resolves.toEqual({ healthy: false });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('reports degraded when the endpoint is missing', async () => {
    delete process.env.IPFS_API_ENDPOINT;

    await expect(getIpfsHealth()).resolves.toEqual({ healthy: false });
    expect(transport).not.toHaveBeenCalled();
  });

  it('reports degraded when the request times out', async () => {
    jest.useFakeTimers();
    try {
      transport.mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          })
      );

      const healthPromise = getIpfsHealth();
      await jest.advanceTimersByTimeAsync(5_000);

      await expect(healthPromise).resolves.toEqual({ healthy: false });
      expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
