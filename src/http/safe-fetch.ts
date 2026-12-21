import { withArweaveFallback } from '@/arweave-gateway-fallback';
import { publicFetch, PublicFetchTimeoutError } from '@/http/public-fetch';
import { parseAndValidatePublicHttpUrl } from '@/http/public-http-url';

export {
  isForbiddenHostname,
  isPrivateIp,
  parseAndValidatePublicHttpUrl
} from '@/http/public-http-url';

export type SafeFetchOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  maxRedirects?: number;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

/**
 * Overall deadline for one fetch, as a multiple of the caller's per-hop
 * timeout: one budget for reaching the final response headers and one for
 * reading the body. A response that stalls mid-body is therefore cut off at
 * twice the caller's timeout instead of running until the runtime limit.
 */
export const OVERALL_DEADLINE_TIMEOUT_MULTIPLIER = 2;

/**
 * Fetches a public http(s) URL into memory. Every hop's DNS answers are
 * validated and the validated address is the one the connection uses.
 * `timeoutMs` bounds each hop until response headers arrive, and the whole
 * fetch including the body read is bounded by
 * `timeoutMs * OVERALL_DEADLINE_TIMEOUT_MULTIPLIER`.
 */
export async function fetchPublicUrlToBuffer(
  url: string,
  options: SafeFetchOptions = {}
): Promise<{ buffer: Buffer; contentType: string | null; finalUrl: string }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  parseAndValidatePublicHttpUrl(url);
  let result;
  try {
    result = await withArweaveFallback(
      url,
      async (candidate, signal) => {
        parseAndValidatePublicHttpUrl(candidate);
        const response = await publicFetch(candidate, {
          method: 'GET',
          signal,
          headers: options.headers,
          maxBytes,
          maxRedirects,
          requestTimeoutMs: timeoutMs,
          timeoutMs: timeoutMs * OVERALL_DEADLINE_TIMEOUT_MULTIPLIER
        });
        if (!response.ok)
          throw new Error(
            `Fetch failed: ${response.status} ${response.finalUrl}`
          );
        return response;
      },
      {
        timeoutMs: timeoutMs * OVERALL_DEADLINE_TIMEOUT_MULTIPLIER,
        attemptTimeoutMs: timeoutMs
      }
    );
  } catch (err) {
    if (err instanceof PublicFetchTimeoutError) {
      throw new Error(`Fetch timed out after ${err.timeoutMs}ms: ${url}`);
    }
    if (
      err instanceof Error &&
      (err.name === 'AbortError' ||
        (err as { type?: string }).type === 'request-timeout')
    ) {
      throw new Error(`Fetch timed out after ${timeoutMs}ms: ${url}`);
    }
    throw err;
  }
  const contentType = result.headers.get('content-type');
  return {
    buffer: result.body,
    contentType: contentType?.split(';')[0]?.trim() || null,
    finalUrl: result.finalUrl
  };
}
