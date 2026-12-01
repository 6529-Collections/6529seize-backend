import fetch from 'node-fetch';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { getArweaveFallbackUrls } from '@/arweave-gateway-fallback';
import {
  ARWEAVE_INPUT_GATEWAYS,
  isArweaveSandboxHost
} from '@/arweave/gateways';
import { recoverArweave } from '@/arweave/recovery';
import { PublicNetworkPolicyError } from '@/http/public-fetch';
import { parseDecentralizedMediaRef } from '@/decentralized-media/decentralized-media';

export interface HttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: string;
  /** The Location header of a redirect, as sent. */
  readonly location?: string | null;
}

/** One request, redirects not followed. */
export type HttpGet = (request: HttpRequest) => Promise<HttpResponse>;

export interface PublicApiClientOptions {
  /** The API base, https only, for example `https://<api host>/api`. */
  readonly baseUrl: string;
  /**
   * Hosts list files may be read from (and their subdomains). The API host
   * is always allowed. Defaults to the shared Arweave gateway registry.
   */
  readonly fileHosts?: readonly string[];
  /** At least this long between request starts. 500 ms is 2 a second. */
  readonly minIntervalMs?: number;
  /** Same-URL retries for API and non-Arweave reads; Arweave uses shared recovery. */
  readonly maxRetries?: number;
  readonly httpGet?: HttpGet;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

const DEFAULT_MIN_INTERVAL_MS = 500;
const DEFAULT_MAX_RETRIES = 4;
const MAX_REDIRECTS = 5;
/**
 * Sent on every request: no authorization, no cookie. Some file gateways
 * answer a redirect without a Location when JSON is preferred, so any type
 * is accepted.
 */
export const REQUEST_HEADERS: Readonly<Record<string, string>> = {
  accept: '*/*',
  'user-agent': 'subscriptions-parity'
};

async function defaultHttpGet(request: HttpRequest): Promise<HttpResponse> {
  const response = await fetch(request.url, {
    redirect: 'manual',
    headers: { ...request.headers },
    signal: request.signal
  });
  const location = response.headers.get('location');
  if (response.status >= 300 && response.status < 400) {
    (response.body as Readable | null)?.destroy();
    return { status: response.status, body: '', location };
  }
  return { status: response.status, body: await response.text() };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}

function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

function isRedirect(response: HttpResponse): boolean {
  return response.status >= 300 && response.status < 400;
}

/**
 * Unauthenticated GETs against the public API and the list-file gateway,
 * one at a time and never faster than one start per `minIntervalMs`,
 * redirect hops included. Only https, and only the API host and the file
 * hosts. API/non-Arweave reads retry 429 and 5xx with doubling waits;
 * Arweave files use the shared bounded gateway recovery policy.
 */
export class PublicApiClient {
  private readonly baseUrl: string;
  private readonly apiHost: string;
  private readonly fileHosts: readonly string[];
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly httpGet: HttpGet;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly allowArweaveSubdomains: boolean;
  private readonly now: () => number;
  private lastStartMs = Number.NEGATIVE_INFINITY;
  private queue: Promise<unknown> = Promise.resolve();
  private requests = 0;

  constructor(options: PublicApiClientOptions) {
    const base = new URL(options.baseUrl);
    if (base.protocol !== 'https:') {
      throw new Error('The API base must be an https URL');
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiHost = base.host.toLowerCase();
    this.fileHosts = (options.fileHosts ?? ARWEAVE_INPUT_GATEWAYS).map((h) =>
      h.toLowerCase()
    );
    this.allowArweaveSubdomains = options.fileHosts === undefined;
    this.minIntervalMs = Math.max(
      options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
      DEFAULT_MIN_INTERVAL_MS
    );
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.httpGet = options.httpGet ?? defaultHttpGet;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
  }

  get requestCount(): number {
    return this.requests;
  }

  url(
    path: string,
    query: Record<string, string | number | undefined> = {}
  ): string {
    const params = Object.entries(query)
      .filter(([, value]) => value !== undefined)
      .map(
        ([name, value]) =>
          `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`
      )
      .join('&');
    const suffix = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl}${suffix}${params ? `?${params}` : ''}`;
  }

  /** JSON from an API path; null on 404 or another listed status. */
  async getJson<T>(
    path: string,
    query: Record<string, string | number | undefined> = {},
    nullOn: readonly number[] = [404]
  ): Promise<T | null> {
    const response = await this.get(this.url(path, query), nullOn);
    if (response.status !== 200) {
      return null;
    }
    return JSON.parse(response.body) as T;
  }

  /** Text from an absolute URL on the API host or a file host. */
  async getText(
    url: string,
    validate?: (text: string) => void
  ): Promise<string> {
    this.assertAllowed(url);
    const fallbacks = getArweaveFallbackUrls(url);
    if (fallbacks.length === 0) {
      const text = (await this.get(url, [])).body;
      validate?.(text);
      return text;
    }
    const candidates = [url, ...fallbacks].filter((candidate) =>
      this.isAllowed(candidate)
    );
    const run = this.queue.then(() =>
      recoverArweave(candidates, async (candidate, signal) => {
        const response = await this.getFollowingRedirects(candidate, signal);
        if (response.status !== 200) {
          throw new Error(`GET ${candidate} answered ${response.status}`);
        }
        validate?.(response.body);
        return response.body;
      })
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  private isAllowed(url: string): boolean {
    try {
      this.assertAllowed(url);
      return true;
    } catch {
      return false;
    }
  }

  private assertAllowed(url: string) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
      throw new PublicNetworkPolicyError(`Refusing a non-https URL: ${url}`);
    }
    if (parsed.username || parsed.password) {
      throw new PublicNetworkPolicyError('Refusing URL credentials');
    }
    const host = parsed.host.toLowerCase();
    const allowed =
      host === this.apiHost ||
      this.fileHosts.some((h) => host === h || host.endsWith(`.${h}`)) ||
      (this.allowArweaveSubdomains &&
        !parsed.port &&
        (isArweaveSandboxHost(host) ||
          (host.endsWith('.ar.io') &&
            parseDecentralizedMediaRef(url)?.protocol === 'arweave')));
    if (!allowed) {
      throw new PublicNetworkPolicyError(
        `Refusing a host outside the allow-list: ${host}`
      );
    }
  }

  private get(url: string, nullOn: readonly number[]): Promise<HttpResponse> {
    const run = this.queue.then(() => this.getWithRetries(url, nullOn));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async getWithRetries(
    url: string,
    nullOn: readonly number[]
  ): Promise<HttpResponse> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.getFollowingRedirects(url);
      if (response.status === 200 || nullOn.includes(response.status)) {
        return response;
      }
      if (!isRetryable(response.status) || attempt >= this.maxRetries) {
        throw new Error(`GET ${url} answered ${response.status}`);
      }
      await this.sleep(this.minIntervalMs * 2 ** (attempt + 1));
    }
  }

  private async getFollowingRedirects(
    url: string,
    signal?: AbortSignal
  ): Promise<HttpResponse> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      this.assertAllowed(current);
      signal?.throwIfAborted();
      await this.waitForSlot(signal);
      signal?.throwIfAborted();
      this.requests++;
      const response = await this.httpGet({
        url: current,
        headers: REQUEST_HEADERS,
        ...(signal ? { signal } : {})
      });
      if (!isRedirect(response) || !response.location) {
        return response;
      }
      current = new URL(response.location, current).toString();
    }
    throw new Error(`Too many redirects from ${url}`);
  }

  private async waitForSlot(signal?: AbortSignal): Promise<void> {
    const wait = this.lastStartMs + this.minIntervalMs - this.now();
    if (wait > 0) {
      await this.sleep(wait, signal);
    }
    this.lastStartMs = this.now();
  }
}

export interface PaginatedPage<T> {
  readonly count: number;
  readonly page: number;
  readonly next: string | null;
  readonly data: T[];
}

/** Every page of a paginated route, in order. */
export async function fetchAllPages<T>(
  client: PublicApiClient,
  path: string,
  query: Record<string, string | number | undefined>,
  pageSize: number,
  stop?: (page: T[]) => boolean
): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const result = await client.getJson<PaginatedPage<T>>(path, {
      ...query,
      page_size: pageSize,
      page
    });
    const data = result?.data ?? [];
    rows.push(...data);
    if (data.length < pageSize || !result?.next || stop?.(data)) {
      return rows;
    }
  }
}
