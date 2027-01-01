import { createServer, type Server } from 'node:http';
import { Alchemy } from '@/alchemy-sdk';

describe('Alchemy NFT request cancellation', () => {
  const originalBaseUrl = process.env.ALCHEMY_BASE_URL;
  let server: Server;
  let requests = 0;

  beforeAll(async () => {
    // A provider that rate-limits and asks for a 60-second wait.
    server = createServer((_req, res) => {
      requests++;
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '60'
      });
      res.end(JSON.stringify({ message: 'rate limited' }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve())
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected TCP listener');
    process.env.ALCHEMY_BASE_URL = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (originalBaseUrl === undefined) delete process.env.ALCHEMY_BASE_URL;
    else process.env.ALCHEMY_BASE_URL = originalBaseUrl;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  beforeEach(() => {
    requests = 0;
  });

  it('stops waiting out Retry-After once the signal aborts', async () => {
    const alchemy = new Alchemy({
      apiKey: 'test-key',
      maxRetries: 2,
      timeoutMs: 4_000
    });
    const started = Date.now();

    await expect(
      alchemy.nft.getNftMetadata('0xabc', '1', undefined, {
        signal: AbortSignal.timeout(300)
      })
    ).rejects.toThrow();

    expect(Date.now() - started).toBeLessThan(5_000);
    // The first attempt only: the retry it was waiting for never ran.
    expect(requests).toBe(1);
  });

  it('makes no request with an already aborted signal', async () => {
    const alchemy = new Alchemy({ apiKey: 'test-key', maxRetries: 2 });
    const controller = new AbortController();
    controller.abort();

    await expect(
      alchemy.nft.getContractMetadata('0xabc', { signal: controller.signal })
    ).rejects.toThrow();
    expect(requests).toBe(0);
  });
});
