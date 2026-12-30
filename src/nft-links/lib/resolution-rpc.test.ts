import { createServer, Server } from 'node:http';
import { Socket } from 'node:net';
import { gzipSync } from 'node:zlib';
import { AddressInfo } from 'node:net';
import { FetchRequest } from 'ethers';
import {
  createResolutionRpcTransport,
  getResolutionRpcProvider
} from '@/nft-links/lib/resolution-rpc';
import { fetchTextWithTimeout } from '@/nft-links/lib/http';
import {
  getNftLinkResolutionBudget,
  NftLinkResolutionDeadlineError,
  withNftLinkResolutionBudget
} from '@/nft-links/resolution-budget';
import { routePublicNetworkToFixtures } from '@/tests/fixtures/public-network-fixture';
import { expectOffchainLookupRefused } from '@/tests/fixtures/offchain-lookup.fixture';

describe('NFT link network cancellation', () => {
  let restoreNetwork: () => void;
  beforeAll(() => {
    restoreNetwork = routePublicNetworkToFixtures();
  });
  afterAll(() => restoreNetwork());
  let server: Server;
  let url: string;
  const sockets = new Set<Socket>();

  beforeEach(async () => {
    server = createServer((request, response) => {
      if (request.url?.startsWith('/failure')) {
        request.socket.destroy();
        return;
      }
      if (request.url === '/post') {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          response.writeHead(200, {
            'x-test-method': request.method ?? '',
            'x-test-value': request.headers['x-test-value'] ?? ''
          });
          response.end(Buffer.concat(chunks));
        });
        return;
      }
      if (
        request.url === '/encoded-limit' ||
        request.url === '/encoded-large'
      ) {
        const within = request.url === '/encoded-limit';
        const encoded = gzipSync(
          Buffer.alloc(within ? 2_000_000 : 2_000_001, 97),
          {
            level: within ? 0 : 6
          }
        );
        response.writeHead(200, {
          'content-encoding': 'gzip',
          'content-length': String(encoded.length)
        });
        response.end(encoded);
        return;
      }
      if (request.url === '/large' || request.url === '/at-limit') {
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        response.end(
          Buffer.alloc(request.url === '/large' ? 2_000_001 : 2_000_000, 97)
        );
        return;
      }
      const errorStatus: Record<string, number> = {
        '/http-error': 500,
        '/redirect': 302,
        '/throttle': 429,
        '/unavailable': 503
      };
      if (errorStatus[request.url ?? '']) {
        response.writeHead(errorStatus[request.url!], {
          location: url + '/body'
        });
        response.write('unfinished error body');
        return;
      }
      if (request.url === '/body') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{');
      }
      // /headers never responds. /body never finishes its response body.
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it('passes POST bytes and request headers through unchanged', async () => {
    await withNftLinkResolutionBudget(5000, async () => {
      const request = new FetchRequest(url + '/post');
      const payload = new Uint8Array([0, 128, 255]);
      request.body = payload;
      request.setHeader('x-test-value', 'post-check');
      request.getUrlFunc = createResolutionRpcTransport(
        getNftLinkResolutionBudget()!
      );
      const response = await request.send();
      expect(response.headers['x-test-method']).toBe('POST');
      expect(response.headers['x-test-value']).toBe('post-check');
      expect(Array.from(response.body!)).toEqual(Array.from(payload));
    });
  });

  it('uses decoded RPC bytes when the encoded size crosses the limit', async () => {
    await withNftLinkResolutionBudget(5000, async () => {
      const request = new FetchRequest(url + '/encoded-limit');
      request.getUrlFunc = createResolutionRpcTransport(
        getNftLinkResolutionBudget()!
      );
      const response = await request.send();
      expect(Number(response.headers['content-length'])).toBeGreaterThan(
        2_000_000
      );
      expect(response.body).toHaveLength(2_000_000);
    });
  });

  it('rejects compressed RPC data that expands over the limit', async () => {
    await withNftLinkResolutionBudget(5000, async () => {
      const request = new FetchRequest(url + '/encoded-large');
      request.getUrlFunc = createResolutionRpcTransport(
        getNftLinkResolutionBudget()!
      );
      await expect(request.send()).rejects.toThrow(
        'NFT link RPC transport failed'
      );
    });
  });

  it('accepts a full RPC response at the byte limit', async () => {
    await withNftLinkResolutionBudget(5000, async () => {
      const request = new FetchRequest(url + '/at-limit');
      request.getUrlFunc = createResolutionRpcTransport(
        getNftLinkResolutionBudget()!
      );
      const response = await request.send();
      expect(response.body?.length).toBe(2_000_000);
      expect(response.body?.[0]).toBe(97);
    });
  });

  it('rejects excess RPC bytes through the existing transport error', async () => {
    await withNftLinkResolutionBudget(5000, async () => {
      const request = new FetchRequest(url + '/large');
      request.getUrlFunc = createResolutionRpcTransport(
        getNftLinkResolutionBudget()!
      );
      await expect(request.send()).rejects.toThrow(
        'NFT link RPC transport failed'
      );
    });
  });

  it.each(['/headers', '/body'])(
    'aborts the RPC socket while waiting for %s',
    async (path) => {
      await withNftLinkResolutionBudget(2000, async () => {
        const request = new FetchRequest(url + path);
        request.timeout = 100;
        request.getUrlFunc = createResolutionRpcTransport(
          getNftLinkResolutionBudget()!
        );
        await expect(request.send()).rejects.toMatchObject({
          name: 'AbortError'
        });
      });
      // Let the remote peer observe cancellation; the teardown is only a fallback.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sockets.size).toBe(0);
    }
  );

  it('uses the overall deadline to cancel an otherwise longer metadata fetch', async () => {
    await withNftLinkResolutionBudget(100, async () => {
      await expect(
        fetchTextWithTimeout(url + '/body', { timeoutMs: 5000 })
      ).rejects.toBeInstanceOf(NftLinkResolutionDeadlineError);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sockets.size).toBe(0);
  });

  it.each([
    ['rpc', '/http-error', 500],
    ['metadata', '/http-error', 500],
    ['rpc', '/redirect', 302],
    ['rpc', '/throttle', 429],
    ['rpc', '/unavailable', 503]
  ])(
    'closes unread %s %s response bodies before the resolution ends',
    async (transport, path, status) => {
      await withNftLinkResolutionBudget(2000, async () => {
        if (transport === 'rpc') {
          const request = new FetchRequest(url + path);
          request.getUrlFunc = createResolutionRpcTransport(
            getNftLinkResolutionBudget()!
          );
          await expect(request.send()).rejects.toThrow(
            `NFT link RPC HTTP ${status}`
          );
        } else {
          await expect(
            fetchTextWithTimeout(url + path, { timeoutMs: 5000 })
          ).rejects.toThrow('HTTP 500');
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(sockets.size).toBe(0);
      });
    }
  );

  it('does not expose credential-bearing RPC URLs in transport errors', async () => {
    await withNftLinkResolutionBudget(2000, async () => {
      const request = new FetchRequest(
        url + '/failure?apiKey=private-test-key'
      );
      request.getUrlFunc = createResolutionRpcTransport(
        getNftLinkResolutionBudget()!
      );
      await expect(request.send()).rejects.toThrow(
        'NFT link RPC transport failed'
      );
    });
  });

  it('never follows off-chain lookups from linked contracts', async () => {
    const original = process.env.NFT_INDEXER_RPC;
    process.env.NFT_INDEXER_RPC = url + '/headers';
    try {
      await withNftLinkResolutionBudget(2000, async () => {
        const provider = getResolutionRpcProvider(
          getNftLinkResolutionBudget()!
        );
        expect(provider.disableCcipRead).toBe(true);
        await expectOffchainLookupRefused(provider);
      });
    } finally {
      if (original === undefined) delete process.env.NFT_INDEXER_RPC;
      else process.env.NFT_INDEXER_RPC = original;
    }
  });

  it('rejects queued RPC work and destroys the provider if network discovery stalls', async () => {
    const original = process.env.NFT_INDEXER_RPC;
    process.env.NFT_INDEXER_RPC = url + '/headers';
    const consoleSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    let provider: ReturnType<typeof getResolutionRpcProvider> | undefined;
    try {
      await withNftLinkResolutionBudget(100, async () => {
        const budget = getNftLinkResolutionBudget()!;
        provider = getResolutionRpcProvider(budget);
        expect(provider._getConnection().timeout).toBe(5000);
        await expect(provider.getBlockNumber()).rejects.toBeDefined();
      });
      expect(provider?.destroyed).toBe(true);
    } finally {
      if (original === undefined) delete process.env.NFT_INDEXER_RPC;
      else process.env.NFT_INDEXER_RPC = original;
      consoleSpy.mockRestore();
    }
  });
});
