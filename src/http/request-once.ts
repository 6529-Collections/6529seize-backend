import * as http from 'node:http';
import * as https from 'node:https';
import { addAbortSignal, PassThrough, pipeline, Readable } from 'node:stream';
import * as zlib from 'node:zlib';

export interface SingleHopOptions {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array;
  readonly signal?: AbortSignal;
  readonly redirect: 'manual';
  readonly agent: http.Agent | false;
  readonly timeout?: number;
}

export interface SingleHopResponse {
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Pick<Headers, 'get' | 'entries'>;
  readonly body: NodeJS.ReadableStream | null;
}

/** Carry transport codes through the existing classification and retry rules. */
export class FetchError extends Error {
  readonly code?: string;

  constructor(
    message: string,
    readonly type: 'system',
    cause?: { code?: string }
  ) {
    super(message);
    Object.setPrototypeOf(this, FetchError.prototype);
    this.name = 'FetchError';
    this.code = cause?.code;
  }
}

function decoder(encoding: string, firstByte: number) {
  if (encoding === 'br') return zlib.createBrotliDecompress();
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
  }
  // Both zlib-wrapped and raw deflate appear under the same HTTP encoding.
  return (firstByte & 15) === 8
    ? zlib.createInflate()
    : zlib.createInflateRaw();
}

function decodedBody(
  raw: http.IncomingMessage,
  method: string,
  signal?: AbortSignal
): Readable {
  const encoding = raw.headers['content-encoding']?.trim().toLowerCase();
  if (
    method === 'HEAD' ||
    raw.statusCode === 204 ||
    raw.statusCode === 304 ||
    !encoding ||
    !['gzip', 'x-gzip', 'br', 'deflate', 'x-deflate'].includes(encoding)
  ) {
    return raw;
  }

  // Deliver headers immediately, even if the first body byte never arrives.
  // Keep the raw Content-Length for the separate declared-size check.
  const output = new PassThrough();
  output.once('close', () => raw.destroy());
  raw.once('error', (error) => output.destroy(error));
  raw.once('readable', () => {
    if (output.destroyed) return;
    const first: Buffer | null = raw.read(1);
    if (!first) {
      output.end();
      return;
    }
    raw.unshift(first);
    pipeline(raw, decoder(encoding, first[0]), output, (error) => {
      if (error) output.destroy(error);
    });
  });
  if (signal) addAbortSignal(signal, output);
  return output;
}

function responseHeaders(raw: http.IncomingMessage): Headers {
  const result = new Headers();
  for (let i = 0; i < raw.rawHeaders.length; i += 2) {
    result.append(raw.rawHeaders[i], raw.rawHeaders[i + 1]);
  }
  return result;
}

/**
 * Exactly one HTTP exchange. Public URLs must first pass through public-fetch
 * and its pinned agent. The configured RPC transport uses a one-shot socket.
 * Callers own redirect decisions, decoded byte limits and cancellation.
 */
export default async function requestOnce(
  url: string,
  { method = 'GET', headers, agent, signal, timeout, body }: SingleHopOptions
): Promise<SingleHopResponse> {
  const target = new URL(url);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new TypeError('Unsupported HTTP scheme');
  }
  const client = target.protocol === 'https:' ? https : http;
  const outgoing = new Headers(headers);
  if (!outgoing.has('accept')) outgoing.set('accept', '*/*');
  if (!outgoing.has('accept-encoding')) {
    outgoing.set('accept-encoding', 'gzip,deflate');
  }
  if (!outgoing.has('user-agent')) outgoing.set('user-agent', 'node');
  let deadline = signal;
  if (timeout !== undefined) {
    const limit = AbortSignal.timeout(timeout);
    deadline = signal ? AbortSignal.any([signal, limit]) : limit;
  }

  return await new Promise<SingleHopResponse>((resolve, reject) => {
    const request = client.request(
      target,
      {
        agent,
        method,
        headers: Object.fromEntries(outgoing.entries()),
        signal: deadline
      },
      (raw) => {
        try {
          const status = raw.statusCode ?? 0;
          resolve({
            status,
            statusText: raw.statusMessage ?? '',
            ok: status >= 200 && status < 300,
            headers: responseHeaders(raw),
            body: decodedBody(raw, method, deadline)
          });
        } catch (error) {
          raw.destroy();
          reject(error);
        }
      }
    );
    request.once('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new FetchError('Unexpected HTTP upgrade', 'system'));
    });
    request.on('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.name === 'AbortError'
          ? error
          : new FetchError('HTTP request failed', 'system', error)
      )
    );
    request.end(body);
  });
}
