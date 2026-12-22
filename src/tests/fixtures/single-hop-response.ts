import { STATUS_CODES } from 'node:http';
import { Readable } from 'node:stream';
import type { SingleHopResponse } from '@/http/request-once';

/** Response with the same Node stream boundary as the single-hop client. */
export class SingleHopFixture implements SingleHopResponse {
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly body: Readable;
  readonly url: string;

  constructor(
    data: string | Buffer | Readable,
    init: {
      status?: number;
      headers?: Record<string, string>;
      url?: string;
    } = {}
  ) {
    this.status = init.status ?? 200;
    this.statusText = STATUS_CODES[this.status] ?? '';
    this.ok = this.status >= 200 && this.status < 300;
    this.url = init.url ?? '';
    this.headers = new Headers(init.headers);
    this.body =
      data instanceof Readable
        ? data
        : Readable.from([typeof data === 'string' ? Buffer.from(data) : data]);
  }
}
