import * as http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { fetchFromIpfs } from './ipfs-reader';

describe('IPFS record reads', () => {
  const original = process.env.IPFS_API_ENDPOINT;
  beforeEach(() => {
    process.env.IPFS_API_ENDPOINT = 'https://storage.example.test/';
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (original === undefined) delete process.env.IPFS_API_ENDPOINT;
    else process.env.IPFS_API_ENDPOINT = original;
  });

  async function runWithServer(
    handler: http.RequestListener,
    run: () => Promise<void>
  ) {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      process.env.IPFS_API_ENDPOINT = `http://127.0.0.1:${port}`;
      await run();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('preserves binary data across separate writes to a real response', async () => {
    await runWithServer(
      (_request, response) => {
        response.write(Buffer.from([0, 128]));
        setImmediate(() => response.end(Buffer.from([255, 0])));
      },
      async () => {
        await expect(fetchFromIpfs('bytes')).resolves.toEqual(
          Buffer.from([0, 128, 255, 0])
        );
      }
    );
  });

  it('closes the live connection if the body deadline expires', async () => {
    let reportClosed!: () => void;
    const closed = new Promise<void>((resolve) => (reportClosed = resolve));
    let reportRead!: () => void;
    const reading = new Promise<void>((resolve) => (reportRead = resolve));
    await runWithServer(
      (request, response) => {
        request.socket.once('close', reportClosed);
        response.write('partial');
      },
      async () => {
        const timers = jest.spyOn(globalThis, 'setTimeout');
        const read = Response.prototype.arrayBuffer;
        jest
          .spyOn(Response.prototype, 'arrayBuffer')
          .mockImplementation(function (this: Response) {
            reportRead();
            return read.call(this);
          });
        const result = expect(fetchFromIpfs('slow')).rejects.toMatchObject({
          name: 'AbortError'
        });
        await reading;
        // Expire the body timer without holding a test worker for 60 seconds.
        const timersForRead = timers.mock.calls.filter(
          ([, delay]) => delay === 60_000
        );
        expect(timersForRead).toHaveLength(2);
        const expire = timersForRead[1][0];
        if (typeof expire !== 'function') throw new Error('Missing timer');
        expire();
        await result;
        await closed;
      }
    );
  });

  it('sends a POST to the configured node and preserves all bytes', async () => {
    const post = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(Uint8Array.of(0, 128, 255)));
    await expect(fetchFromIpfs('a/b')).resolves.toEqual(
      Buffer.from([0, 128, 255])
    );
    expect(post).toHaveBeenCalledWith(
      'https://storage.example.test/api/v0/cat?arg=a%2Fb',
      expect.objectContaining({
        method: 'POST',
        signal: expect.any(AbortSignal)
      })
    );
  });

  it('disposes of an unsuccessful response without returning its contents', async () => {
    const response = new Response('unavailable', { status: 503 });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expect(fetchFromIpfs('file')).rejects.toThrow(
      'IPFS read of file failed with status 503'
    );
    expect(response.bodyUsed).toBe(true);
  });

  it('requires a configured endpoint before attempting the read', async () => {
    const post = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error());
    delete process.env.IPFS_API_ENDPOINT;
    await expect(fetchFromIpfs('file')).rejects.toThrow(
      'IPFS_API_ENDPOINT not configured'
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('gives the body its full minute even after a slow connection', async () => {
    jest.useFakeTimers();
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, options) =>
        new Promise<Response>((resolve) => {
          const response = new Response();
          jest.spyOn(response, 'arrayBuffer').mockImplementation(
            () =>
              new Promise<ArrayBuffer>((_, reject) => {
                options?.signal?.addEventListener('abort', () =>
                  reject(new Error('body cancelled'))
                );
              })
          );
          setTimeout(() => resolve(response), 55_000);
        })
    );
    const read = fetchFromIpfs('file');
    const result = expect(read).rejects.toThrow('body cancelled');
    await jest.advanceTimersByTimeAsync(114_999);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    await result;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('aborts an unresponsive connection after one minute', async () => {
    jest.useFakeTimers();
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, options) =>
        new Promise<Response>((_, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(new Error('connection cancelled'))
          );
        })
    );
    const result = expect(fetchFromIpfs('file')).rejects.toThrow(
      'connection cancelled'
    );
    await jest.advanceTimersByTimeAsync(60_000);
    await result;
    expect(jest.getTimerCount()).toBe(0);
  });
});
