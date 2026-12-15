import fetch from 'node-fetch';
import { MAX_BLOCK_BYTES, rawCidOf } from './raw-cid';

/**
 * Public IPFS gateways that answer the trustless form
 * (`/ipfs/{cid}?format=raw`), asked in this order. None is 6529's: the check
 * is that content 6529 pinned can be found by anyone through the IPFS network.
 * ipfs.io and dweb.link can send a raw request on to trustless-gateway.link,
 * so one outage there fails all three; the second gateway is run by another
 * operator.
 */
export const DEFAULT_PUBLIC_GATEWAYS = [
  'https://trustless-gateway.link',
  'https://ipfs.filebase.io',
  'https://ipfs.io',
  'https://dweb.link'
] as const;

const GATEWAY_TIMEOUT_MS = 30_000;

export interface GatewayTally {
  /** Bytes that matched the CID. */
  ok: number;
  /** Bytes that did not match the CID. */
  mismatched: number;
  /** Answers that gave no bytes, by HTTP status or `timeout`/`error`. */
  failures: Record<string, number>;
}

export interface GatewayCheckReport {
  checked: number;
  /** Matching bytes from at least one gateway. */
  verified: number;
  /** A gateway gave bytes that don't match (never counted as verified). */
  mismatched: number;
  /** No gateway gave matching bytes. */
  unreachable: number;
  byGateway: Record<string, GatewayTally>;
  unreachableCids: string[];
  mismatchedCids: string[];
}

type FetchResponse = {
  readonly ok: boolean;
  readonly status: number;
  buffer(): Promise<Buffer>;
};

export interface GatewayCheckOptions {
  readonly gateways?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
}

async function ask(
  fetchImpl: typeof fetch,
  gateway: string,
  cid: string,
  timeoutMs: number
): Promise<{ bytes: Buffer } | { failure: string }> {
  try {
    const response = (await fetchImpl(
      `${gateway.replace(/\/+$/, '')}/ipfs/${cid}?format=raw`,
      {
        headers: { Accept: 'application/vnd.ipld.raw' },
        size: MAX_BLOCK_BYTES + 1,
        signal: AbortSignal.timeout(timeoutMs) as any
      } as any
    )) as unknown as FetchResponse;
    if (!response.ok) return { failure: String(response.status) };
    return { bytes: await response.buffer() };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return {
      failure:
        name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'error'
    };
  }
}

/**
 * Asks public gateways for each CID's raw block, in the order given, until
 * one gives bytes that hash to the CID. Bytes that don't are counted as a
 * mismatch for that gateway and the next one is asked.
 */
export async function checkThroughGateways(
  cids: readonly string[],
  options: GatewayCheckOptions = {}
): Promise<GatewayCheckReport> {
  const gateways = options.gateways ?? DEFAULT_PUBLIC_GATEWAYS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? GATEWAY_TIMEOUT_MS;
  const report: GatewayCheckReport = {
    checked: 0,
    verified: 0,
    mismatched: 0,
    unreachable: 0,
    byGateway: Object.fromEntries(
      gateways.map((gateway) => [
        gateway,
        { ok: 0, mismatched: 0, failures: {} } as GatewayTally
      ])
    ),
    unreachableCids: [],
    mismatchedCids: []
  };
  const checkOne = async (cid: string) => {
    let mismatch = false;
    for (const gateway of gateways) {
      const tally = report.byGateway[gateway];
      const answer = await ask(fetchImpl, gateway, cid, timeoutMs);
      if ('failure' in answer) {
        tally.failures[answer.failure] =
          (tally.failures[answer.failure] ?? 0) + 1;
        continue;
      }
      if (rawCidOf(answer.bytes) === cid) {
        tally.ok++;
        return 'verified' as const;
      }
      tally.mismatched++;
      mismatch = true;
    }
    return mismatch ? ('mismatched' as const) : ('unreachable' as const);
  };
  let next = 0;
  const unique = Array.from(new Set(cids));
  const worker = async () => {
    while (next < unique.length) {
      const cid = unique[next++];
      const result = await checkOne(cid);
      report.checked++;
      report[result]++;
      if (result === 'unreachable') report.unreachableCids.push(cid);
      if (result === 'mismatched') report.mismatchedCids.push(cid);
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

/** `count` CIDs picked at random, without repeats. */
export function sampleOf(
  cids: readonly string[],
  count: number,
  random: () => number = Math.random
): string[] {
  const pool = [...cids];
  const picked: string[] = [];
  while (picked.length < count && pool.length > 0) {
    const index = Math.floor(random() * pool.length);
    picked.push(pool[index]);
    pool[index] = pool[pool.length - 1];
    pool.pop();
  }
  return picked;
}
