import fetch from 'node-fetch';
import { Logger } from '@/logging';
import { MAX_BLOCK_BYTES, rawCidOf } from './raw-cid';

const FormData = require('form-data');

const logger = Logger.get('IDENTITY_CONTENT_PINNER');

/**
 * The add that stores a file of at most one block as a single raw block:
 * CIDv1 with raw leaves, one chunk of up to 1 MiB, sha2-256. The CID Kubo
 * answers is then exactly the CID of the bytes (raw codec, sha2-256), the
 * form the chain and the profile documents name.
 */
export const RAW_BLOCK_ADD_PATH =
  '/api/v0/add?pin=true&cid-version=1&raw-leaves=true&chunker=size-1048576&hash=sha2-256';

/**
 * 6529's IPFS API takes 6 adds a minute from one address (nginx, no
 * burst): one request every 10 seconds, with a little room.
 */
export const DEFAULT_MIN_INTERVAL_MS = 10_500;
/** Files in one add; documents are small, so a request carries many. */
export const DEFAULT_MAX_BATCH_FILES = 500;
/** Bytes in one add, well under the API's 50 MB body limit. */
export const DEFAULT_MAX_BATCH_BYTES = 32 * 1024 * 1024;
/** One add, its answer included. */
export const ADD_TIMEOUT_MS = 120_000;
/** Waits after a refusal for rate (429, or nginx's 503), then a retry. */
const RATE_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000];

export interface RawBlock {
  /** The block's CID, base32 text. */
  readonly cid: string;
  readonly bytes: Buffer;
}

export type PinOutcome =
  | { readonly cid: string; readonly status: 'pinned' }
  | {
      readonly cid: string;
      readonly status: 'refused';
      readonly reason: string;
    }
  | {
      readonly cid: string;
      readonly status: 'failed';
      readonly reason: string;
      /**
       * The whole add failed, so nothing says this block is at fault:
       * `failed` (no answer or an error status) or `no_time` (not sent
       * before the deadline).
       */
      readonly batch?: 'failed' | 'no_time';
    };

/** Sending an add needs at least this much time before the deadline. */
const MIN_ADD_MS = 1_000;

/**
 * The node answered another CID for a block: the add didn't store it as
 * one raw block. Every later add would do the same, so the run stops.
 */
export class PinMismatchError extends Error {
  constructor(
    readonly cid: string,
    readonly answered: string
  ) {
    super(`The IPFS node answered ${answered} for ${cid}`);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'PinMismatchError';
  }
}

export interface IpfsAddPinnerOptions {
  /** The IPFS API's base URL (IPFS_API_ENDPOINT). */
  readonly endpoint: string;
  readonly minIntervalMs?: number;
  readonly maxBatchFiles?: number;
  readonly maxBatchBytes?: number;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** How long one add may take (default ADD_TIMEOUT_MS). */
  readonly timeoutMs?: number;
  /**
   * The waits before asking again after no answer or a rate refusal
   * (default RATE_BACKOFF_MS); empty asks once.
   */
  readonly retryWaitsMs?: readonly number[];
}

type FetchResponse = {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
};

/** A block's refusal before anything is sent; null: it can be sent. */
export function blockRefusal(block: RawBlock): string | null {
  if (block.bytes.length === 0) return 'empty';
  if (block.bytes.length > MAX_BLOCK_BYTES) {
    return `${block.bytes.length} bytes, over one block (${MAX_BLOCK_BYTES})`;
  }
  if (rawCidOf(block.bytes) !== block.cid) {
    return 'the bytes are not the ones the CID names';
  }
  return null;
}

/** Splits blocks into adds of at most `maxFiles` files and `maxBytes` bytes. */
export function batchesOf(
  blocks: readonly RawBlock[],
  maxFiles: number,
  maxBytes: number
): RawBlock[][] {
  const batches: RawBlock[][] = [];
  let current: RawBlock[] = [];
  let bytes = 0;
  for (const block of blocks) {
    if (
      current.length > 0 &&
      (current.length >= maxFiles || bytes + block.bytes.length > maxBytes)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(block);
    bytes += block.bytes.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** The add's answer lines (newline-delimited JSON), name to hash. */
export function addedHashes(body: string): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const line of body.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    let item: unknown;
    try {
      item = JSON.parse(text);
    } catch {
      continue;
    }
    const { Name, Hash } = (item ?? {}) as { Name?: unknown; Hash?: unknown };
    if (typeof Name === 'string' && typeof Hash === 'string') {
      hashes.set(Name, Hash.trim());
    }
  }
  return hashes;
}

/**
 * Pins blocks on 6529's IPFS node through its add API, the one RPC it
 * opens. Each file is named by its CID; the node's answer for each is
 * checked against it. A block is refused before sending when its bytes
 * don't hash to its CID or are over one block. Adds are spaced by the
 * API's rate limit, and a refusal for rate is waited out and asked again.
 */
export class IpfsAddPinner {
  private readonly endpoint: string;
  private readonly minIntervalMs: number;
  private readonly maxBatchFiles: number;
  private readonly maxBatchBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly retryWaitsMs: readonly number[];
  private lastRequestAt: number | null = null;
  private requests = 0;

  constructor(options: IpfsAddPinnerOptions) {
    const endpoint = options.endpoint.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(endpoint)) {
      throw new Error('The IPFS API endpoint is not an http(s) URL');
    }
    this.endpoint = endpoint;
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.maxBatchFiles = options.maxBatchFiles ?? DEFAULT_MAX_BATCH_FILES;
    this.maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? ADD_TIMEOUT_MS;
    this.retryWaitsMs = options.retryWaitsMs ?? RATE_BACKOFF_MS;
  }

  /** Adds sent so far, retries included. */
  get requestCount(): number {
    return this.requests;
  }

  /**
   * One outcome per distinct CID, in the order given. Throws
   * PinMismatchError when the node answers another CID for a block. With
   * `untilMs`, no add is sent, waited for or asked again past that time:
   * what is left fails as a batch.
   */
  async pin(
    blocks: readonly RawBlock[],
    onBatch?: (done: number, total: number) => void,
    untilMs?: number
  ): Promise<PinOutcome[]> {
    const outcomes = new Map<string, PinOutcome>();
    const sendable: RawBlock[] = [];
    for (const block of blocks) {
      if (outcomes.has(block.cid)) continue;
      const refusal = blockRefusal(block);
      if (refusal) {
        outcomes.set(block.cid, {
          cid: block.cid,
          status: 'refused',
          reason: refusal
        });
      } else {
        // Held until its add answers.
        outcomes.set(block.cid, {
          cid: block.cid,
          status: 'failed',
          reason: 'not sent'
        });
        sendable.push(block);
      }
    }
    const batches = batchesOf(sendable, this.maxBatchFiles, this.maxBatchBytes);
    let done = 0;
    for (const batch of batches) {
      for (const outcome of await this.addBatch(batch, untilMs)) {
        outcomes.set(outcome.cid, outcome);
      }
      done += batch.length;
      onBatch?.(done, sendable.length);
    }
    return Array.from(outcomes.values());
  }

  /** The wait before the next add may be sent. */
  private slotWait(): number {
    if (this.lastRequestAt === null) return 0;
    return Math.max(0, this.lastRequestAt + this.minIntervalMs - this.now());
  }

  /** Time left before `untilMs` (unbounded without one). */
  private left(untilMs: number | undefined): number {
    return untilMs === undefined ? Infinity : untilMs - this.now();
  }

  private async send(
    batch: readonly RawBlock[],
    untilMs: number | undefined
  ): Promise<FetchResponse> {
    const form = new FormData();
    for (const block of batch) {
      form.append('file', block.bytes, {
        filename: block.cid,
        contentType: 'application/octet-stream'
      });
    }
    const wait = this.slotWait();
    if (wait > 0) await this.sleep(wait);
    const timeoutMs = Math.min(this.timeoutMs, this.left(untilMs));
    this.lastRequestAt = this.now();
    this.requests++;
    return (await this.fetchImpl(`${this.endpoint}${RAW_BLOCK_ADD_PATH}`, {
      method: 'POST',
      body: form as any,
      headers: typeof form.getHeaders === 'function' ? form.getHeaders() : {},
      // node-fetch also aborts reading the body when this signal fires.
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)) as any
    })) as unknown as FetchResponse;
  }

  private async addBatch(
    batch: readonly RawBlock[],
    untilMs: number | undefined
  ): Promise<PinOutcome[]> {
    let response: FetchResponse | null = null;
    let body = '';
    let failure: string | null = 'no time left to send the add';
    let sent = false;
    for (let attempt = 0; ; attempt++) {
      if (this.left(untilMs) - this.slotWait() < MIN_ADD_MS) break;
      sent = true;
      try {
        response = await this.send(batch, untilMs);
        body = await response.text();
        failure = null;
      } catch (error) {
        response = null;
        failure = error instanceof Error ? error.message : String(error);
      }
      const limited =
        response !== null &&
        (response.status === 429 || response.status === 503);
      const transient = response === null || limited;
      if (!transient || attempt >= this.retryWaitsMs.length) break;
      const wait = this.retryWaitsMs[attempt];
      if (wait + MIN_ADD_MS > this.left(untilMs)) break;
      logger.warn(
        `[ADD ${response ? `HTTP ${response.status}` : failure}] ${batch.length} files; waiting ${wait} ms`
      );
      await this.sleep(wait);
    }
    if (!response || !response.ok) {
      const reason = response
        ? `HTTP ${response.status}: ${body.slice(0, 200)}`
        : `no answer: ${failure}`;
      return batch.map((block) => ({
        cid: block.cid,
        status: 'failed' as const,
        reason,
        batch: sent ? ('failed' as const) : ('no_time' as const)
      }));
    }
    const hashes = addedHashes(body);
    return batch.map((block) => {
      const answered = hashes.get(block.cid);
      if (answered === undefined) {
        return {
          cid: block.cid,
          status: 'failed' as const,
          reason: 'the node gave no answer for this file'
        };
      }
      if (answered !== block.cid) {
        throw new PinMismatchError(block.cid, answered);
      }
      return { cid: block.cid, status: 'pinned' as const };
    });
  }
}
