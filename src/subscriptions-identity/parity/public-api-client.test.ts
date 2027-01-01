import {
  fetchAllPages,
  HttpRequest,
  HttpResponse,
  PublicApiClient
} from './public-api-client';
import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';
import { isArweaveSandboxHost } from '@/arweave/gateways';
import { LegacySubscriptionsApi } from '@/subscriptions-identity/parity/legacy-api';

function fakeClock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
    sleeps
  };
}

describe('PublicApiClient', () => {
  const arweaveUrl = `https://arweave.net/${'a'.repeat(43)}`;

  it.each([404, 503])(
    'rotates gateways on HTTP %s while rate limiting every request',
    async (status) => {
      const clock = fakeClock();
      const requests: HttpRequest[] = [];
      const starts: number[] = [];
      const client = new PublicApiClient({
        baseUrl: 'https://api.example/api',
        now: clock.now,
        sleep: clock.sleep,
        httpGet: async (request) => {
          requests.push(request);
          starts.push(clock.now());
          return request.url === arweaveUrl
            ? { status, body: '' }
            : { status: 200, body: 'published file' };
        }
      });
      expect(await client.getText(arweaveUrl)).toBe('published file');
      expect(requests.map((r) => r.url)).toEqual([
        arweaveUrl,
        getArweaveFallbackUrls(arweaveUrl)[0]
      ]);
      expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(500);
      expect(client.requestCount).toBe(2);
      expect(requests.every((r) => r.signal?.aborted)).toBe(true);
    }
  );

  it.each(['<html>error</html>', 'consolidation_key,count\n"unfinished'])(
    'recovers malformed HTTP-200 CSV through the real legacy API caller: %j',
    async (invalid) => {
      const clock = fakeClock();
      const requests: string[] = [];
      const csv = 'consolidation_key,count\n0x123,1\n';
      const client = new PublicApiClient({
        baseUrl: 'https://api.example/api',
        now: clock.now,
        sleep: clock.sleep,
        httpGet: async ({ url }) => {
          requests.push(url);
          return {
            status: 200,
            body: url === arweaveUrl ? invalid : csv
          };
        }
      });
      expect(
        await new LegacySubscriptionsApi(client).fileText(arweaveUrl)
      ).toBe(csv);
      expect(requests).toHaveLength(2);
    }
  );

  it.each(['', 'consolidation_key,count\n'])(
    'accepts an empty published list: %j',
    async (body) => {
      const client = new PublicApiClient({
        baseUrl: 'https://api.example/api',
        httpGet: async () => ({ status: 200, body })
      });
      expect(
        await new LegacySubscriptionsApi(client).fileText(arweaveUrl)
      ).toBe(body);
    }
  );

  it('honors an explicit file-host allow-list when choosing alternate gateways', async () => {
    const clock = fakeClock();
    const requests: string[] = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      fileHosts: ['arweave.net', 'gateway.ar.io'],
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async ({ url }) => {
        requests.push(url);
        return url === arweaveUrl
          ? { status: 503, body: '' }
          : { status: 200, body: 'file' };
      }
    });
    expect(await client.getText(arweaveUrl)).toBe('file');
    expect(requests).toEqual([
      arweaveUrl,
      `https://gateway.ar.io/${'a'.repeat(43)}`
    ]);
  });

  it('allows recognized sandbox redirects but rejects unrelated hosts and URL credentials', async () => {
    const sandbox = `https://${'a'.repeat(52)}.ar.io/${'a'.repeat(43)}`;
    expect(isArweaveSandboxHost(new URL(sandbox).hostname)).toBe(true);
    const clock = fakeClock();
    const requests: string[] = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async ({ url }) => {
        requests.push(url);
        return url === arweaveUrl
          ? { status: 302, body: '', location: sandbox }
          : { status: 200, body: 'file' };
      }
    });
    expect(await client.getText(arweaveUrl)).toBe('file');
    expect(requests).toEqual([arweaveUrl, sandbox]);
    await expect(
      client.getText('https://user:password@arweave.net/x')
    ).rejects.toThrow('credentials');
    await expect(client.getText('https://elsewhere.ar.io/x')).rejects.toThrow(
      'allow-list'
    );
    expect(requests).toHaveLength(2);
  });

  it('stops before sending an off-list redirect, including from an alternate gateway', async () => {
    const clock = fakeClock();
    const requests: string[] = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async ({ url }) => {
        requests.push(url);
        return url === arweaveUrl
          ? { status: 503, body: '' }
          : {
              status: 302,
              body: '',
              location: 'https://attacker.example/file'
            };
      }
    });
    await expect(client.getText(arweaveUrl)).rejects.toThrow('allow-list');
    expect(requests).toHaveLength(2);
  });

  it('exhausts the shared gateway list without an unbounded same-host retry loop', async () => {
    const clock = fakeClock();
    const requests: string[] = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async ({ url }) => {
        requests.push(url);
        return { status: 503, body: '' };
      }
    });
    await expect(client.getText(arweaveUrl)).rejects.toThrow('answered 503');
    expect(requests).toEqual(
      Array.from(new Set([arweaveUrl, ...getArweaveFallbackUrls(arweaveUrl)]))
    );
  });

  it('can recover through a transaction subdomain supplied by the central registry', async () => {
    const clock = fakeClock();
    const candidates = getArweaveFallbackUrls(arweaveUrl);
    const last = candidates[candidates.length - 1];
    expect(new URL(last).hostname).toBe(`${'a'.repeat(43)}.ar.io`);
    const requests: string[] = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async ({ url }) => {
        requests.push(url);
        return url === last
          ? { status: 200, body: 'file' }
          : { status: 503, body: '' };
      }
    });
    expect(await client.getText(arweaveUrl)).toBe('file');
    expect(requests[requests.length - 1]).toBe(last);
  });

  it('cancels a stalled request before recovering through another gateway', async () => {
    jest.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const client = new PublicApiClient({
        baseUrl: 'https://api.example/api',
        httpGet: async ({ url, signal }) => {
          signals.push(signal!);
          if (url !== arweaveUrl) return { status: 200, body: 'file' };
          return new Promise((_resolve, reject) =>
            signal!.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              {
                once: true
              }
            )
          );
        }
      });
      const pending = client.getText(arweaveUrl);
      await jest.advanceTimersByTimeAsync(15_001);
      await expect(pending).resolves.toBe('file');
      expect(signals).toHaveLength(2);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts requests at least 500 ms apart and sends no credentials', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    const requests: HttpRequest[] = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api/',
      minIntervalMs: 100,
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async (request) => {
        starts.push(clock.now());
        requests.push(request);
        clock.advance(20);
        return { status: 200, body: '{"ok":true}' };
      }
    });
    await Promise.all([
      client.getJson('/a', { x: 1, y: undefined }),
      client.getJson('b'),
      client.getJson('/c')
    ]);
    expect(requests.map((r) => r.url)).toEqual([
      'https://api.example/api/a?x=1',
      'https://api.example/api/b',
      'https://api.example/api/c'
    ]);
    for (const request of requests) {
      expect(request.headers).toEqual({
        accept: '*/*',
        'user-agent': 'subscriptions-parity'
      });
      const names = Object.keys(request.headers).map((h) => h.toLowerCase());
      expect(names).not.toContain('authorization');
      expect(names).not.toContain('cookie');
    }
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(500);
    }
    expect(client.requestCount).toBe(3);
  });

  it('retries 429 and 5xx, returns null on listed statuses and throws on others', async () => {
    const clock = fakeClock();
    const answers: HttpResponse[] = [
      { status: 429, body: '' },
      { status: 503, body: '' },
      { status: 200, body: '[1]' },
      { status: 404, body: '' },
      { status: 400, body: 'bad' },
      { status: 400, body: 'dropped' }
    ];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async () => answers.shift()!
    });
    expect(await client.getJson('/x')).toEqual([1]);
    expect(await client.getJson('/y')).toBeNull();
    await expect(client.getJson('/z')).rejects.toThrow('answered 400');
    expect(await client.getJson('/w', {}, [400])).toBeNull();
    expect(clock.sleeps).toContain(1000);
    expect(clock.sleeps).toContain(2000);
  });

  it('follows redirects to allowed hosts, each hop rate limited', async () => {
    const clock = fakeClock();
    const starts: Array<[string, number]> = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      fileHosts: ['files.example'],
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async ({ url }) => {
        starts.push([url, clock.now()]);
        if (url === 'https://files.example/x') {
          return { status: 302, body: '', location: '//abc.files.example/x' };
        }
        return { status: 200, body: 'file' };
      }
    });
    expect(await client.getText('https://files.example/x')).toBe('file');
    expect(starts.map(([u]) => u)).toEqual([
      'https://files.example/x',
      'https://abc.files.example/x'
    ]);
    expect(starts[1][1] - starts[0][1]).toBeGreaterThanOrEqual(500);
    expect(client.requestCount).toBe(2);
  });

  it('refuses non-https and hosts outside the allow-list, redirects included', async () => {
    expect(
      () => new PublicApiClient({ baseUrl: 'http://api.example/api' })
    ).toThrow('https');
    const calls: string[] = [];
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      fileHosts: ['files.example'],
      httpGet: async ({ url }) => {
        calls.push(url);
        return {
          status: 302,
          body: '',
          location: 'https://elsewhere.example/x'
        };
      }
    });
    await expect(client.getText('http://files.example/x')).rejects.toThrow(
      'non-https'
    );
    await expect(client.getText('https://other.example/x')).rejects.toThrow(
      'allow-list'
    );
    await expect(client.getText('https://files.example/x')).rejects.toThrow(
      'allow-list'
    );
    expect(calls).toEqual(['https://files.example/x']);
  });

  it('reads every page until a short page', async () => {
    const clock = fakeClock();
    const client = new PublicApiClient({
      baseUrl: 'https://api.example/api',
      now: clock.now,
      sleep: clock.sleep,
      httpGet: async ({ url }) => {
        const page = Number(/page=(\d+)/.exec(url)![1]);
        const data = page < 3 ? [page, page] : [page];
        return {
          status: 200,
          body: JSON.stringify({
            count: 5,
            page,
            next: page < 3 ? 'true' : null,
            data
          })
        };
      }
    });
    expect(await fetchAllPages<number>(client, '/list', {}, 2)).toEqual([
      1, 1, 2, 2, 3
    ]);
  });
});
