import { readLimitedResponse } from '@/http/read-limited-response';

/** A public delegated routing endpoint (the IPFS HTTP routing API). */
export const DEFAULT_ROUTING_URL = 'https://delegated-ipfs.dev';

const ROUTING_TIMEOUT_MS = 30_000;
/** An answer larger than this is not read: a provider list is small. */
const MAX_ROUTING_ANSWER_BYTES = 1_048_576;

export interface ProviderCheckReport {
  checked: number;
  /** The routing answer lists the peer among the CID's providers. */
  listed: number;
  /** The routing answer has providers, or none, but not the peer. */
  notListed: number;
  /** No usable answer, by HTTP status or `timeout`/`error`/`bad_answer`. */
  failures: Record<string, number>;
  notListedCids: string[];
}

export interface ProviderCheckOptions {
  /** The peer ID that should provide each CID. */
  readonly peerId: string;
  readonly routingUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
}

type RoutingAnswer =
  | { readonly peers: readonly string[] }
  | { readonly failure: string };

async function providersOf(
  options: ProviderCheckOptions,
  cid: string
): Promise<RoutingAnswer> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = (options.routingUrl ?? DEFAULT_ROUTING_URL).replace(/\/+$/, '');
  try {
    const response = await fetchImpl(`${base}/routing/v1/providers/${cid}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? ROUTING_TIMEOUT_MS)
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      // The routing API answers 404 when it knows no provider.
      return response.status === 404
        ? { peers: [] }
        : { failure: String(response.status) };
    }
    const bytes = await readLimitedResponse(response, MAX_ROUTING_ANSWER_BYTES);
    const body = JSON.parse(bytes.toString('utf8')) as {
      Providers?: unknown;
    } | null;
    const providers = body?.Providers;
    if (providers === null || providers === undefined) return { peers: [] };
    if (!Array.isArray(providers)) return { failure: 'bad_answer' };
    return {
      peers: providers
        .map((it) => (it as { ID?: unknown } | null)?.ID)
        .filter((id): id is string => typeof id === 'string')
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return {
      failure:
        name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'error'
    };
  }
}

/**
 * Asks delegated routing who provides each CID and counts those where
 * `peerId` is listed: the check that a pinned and announced CID can be
 * found on the IPFS network.
 */
export async function checkProviders(
  cids: readonly string[],
  options: ProviderCheckOptions
): Promise<ProviderCheckReport> {
  const report: ProviderCheckReport = {
    checked: 0,
    listed: 0,
    notListed: 0,
    failures: {},
    notListedCids: []
  };
  const unique = Array.from(new Set(cids));
  let next = 0;
  const worker = async () => {
    while (next < unique.length) {
      const cid = unique[next++];
      const answer = await providersOf(options, cid);
      report.checked++;
      if ('failure' in answer) {
        report.failures[answer.failure] =
          (report.failures[answer.failure] ?? 0) + 1;
      } else if (answer.peers.includes(options.peerId)) {
        report.listed++;
      } else {
        report.notListed++;
        report.notListedCids.push(cid);
      }
    }
  };
  await Promise.all(
    Array.from(
      {
        length: Math.max(1, Math.min(options.concurrency ?? 4, unique.length))
      },
      worker
    )
  );
  return report;
}
