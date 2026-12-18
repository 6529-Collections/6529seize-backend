import { Express } from 'express';
import { request as httpRequest, Server } from 'node:http';

/** One request to send to a test app. */
export interface HttpTestRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  /** Sent as JSON, with `content-type: application/json`. */
  readonly body?: unknown;
}

/** What came back, with every header line as sent. */
export interface HttpTestAnswer {
  readonly status: number;
  readonly text: string;
  /** Header lines as [lowercased name, value], in the order sent. */
  readonly headerLines: readonly (readonly [string, string])[];
  /** Every value of one header, one per line sent. */
  header(name: string): string[];
}

function send(port: number, req: HttpTestRequest): Promise<HttpTestAnswer> {
  const body = req.body === undefined ? undefined : JSON.stringify(req.body);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.path,
        headers: {
          ...(body === undefined
            ? {}
            : {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(body))
              }),
          ...req.headers
        }
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => {
          const headerLines: [string, string][] = [];
          for (let i = 0; i < response.rawHeaders.length; i += 2) {
            headerLines.push([
              response.rawHeaders[i].toLowerCase(),
              response.rawHeaders[i + 1]
            ]);
          }
          resolve({
            status: response.statusCode ?? 0,
            text,
            headerLines,
            header: (name: string) =>
              headerLines
                .filter(([line]) => line === name.toLowerCase())
                .map(([, value]) => value)
          });
        });
      }
    );
    outgoing.on('error', reject);
    if (body !== undefined) outgoing.write(body);
    outgoing.end();
  });
}

/**
 * Serves the app on a free loopback port, sends the requests one after
 * another and closes it. node:http rather than fetch, so repeated header
 * lines stay apart.
 */
export async function askTestApp(
  app: Express,
  requests: readonly HttpTestRequest[]
): Promise<HttpTestAnswer[]> {
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected the test app to listen on a TCP port');
    }
    const answers: HttpTestAnswer[] = [];
    for (const req of requests) {
      answers.push(await send(address.port, req));
    }
    return answers;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
