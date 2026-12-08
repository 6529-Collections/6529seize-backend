import fc from 'fast-check';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import express from 'express';
import {
  bodyParserClientStatus,
  customErrorMiddleware,
  markBodyParserErrors
} from '@/api/api-error-middleware';
import { WriteBusyException } from '@/api/write-transaction-budget';
import {
  BadRequestException,
  CustomApiCompliantException,
  ExactErrorResponseException
} from '@/exceptions';
import { SqlParameterValueError } from '@/db/sql-named-parameters';

type FakeResponse = {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
  set: (name: string, value: string) => FakeResponse;
  status: (code: number) => FakeResponse;
  send: (body: unknown) => FakeResponse;
};

function fakeResponse(): FakeResponse {
  const res: FakeResponse = {
    statusCode: 0,
    body: undefined,
    headers: {},
    set: (name, value) => {
      res.headers[name] = value;
      return res;
    },
    status: (code) => {
      res.statusCode = code;
      return res;
    },
    send: (body) => {
      res.body = body;
      return res;
    }
  };
  return res;
}

describe('customErrorMiddleware', () => {
  it('answers a busy write with 503 and Retry-After', () => {
    const res = fakeResponse();
    const next = jest.fn();
    customErrorMiddleware()(
      new WriteBusyException(),
      {} as never,
      res as never,
      next
    );
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('2');
    expect(res.body).toEqual({
      error: 'The server is busy. Please try again.',
      code: 'WRITE_BUSY'
    });
    expect(next).toHaveBeenCalledWith();
  });

  it('sends no Retry-After for other API errors', () => {
    const res = fakeResponse();
    customErrorMiddleware()(
      new BadRequestException('bad'),
      {} as never,
      res as never,
      jest.fn()
    );
    expect(res.statusCode).toBe(400);
    expect(res.headers['Retry-After']).toBeUndefined();
  });

  it('answers an unsupported SQL parameter value with 400', () => {
    const res = fakeResponse();
    const next = jest.fn();
    customErrorMiddleware()(
      new SqlParameterValueError('contract'),
      {} as never,
      res as never,
      next
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid request parameter' });
    expect(next).toHaveBeenCalledWith();
  });

  it('answers other errors with 500 and passes them on', () => {
    const res = fakeResponse();
    const next = jest.fn();
    const error = new Error('boom');
    customErrorMiddleware()(error, {} as never, res as never, next);
    expect(res.statusCode).toBe(500);
    expect(next).toHaveBeenCalledWith(error);
  });
});

/** What a body parser wrapped by markBodyParserErrors passes on for error. */
function passedOnByParser(error: Error): Error {
  let passedOn: unknown;
  markBodyParserErrors((_req, _res, next) => next(error))(
    {} as never,
    {} as never,
    (err?: unknown) => {
      passedOn = err;
    }
  );
  return passedOn as Error;
}

/** A body-parser error as body-parser builds it, with the raw body attached. */
function parserError(
  status: number,
  type: string | undefined,
  rawBody: string
): Error {
  return Object.assign(new SyntaxError(`Unexpected token in ${rawBody}`), {
    expose: status < 500,
    status,
    statusCode: status,
    ...(type ? { type } : {}),
    body: rawBody
  });
}

describe('customErrorMiddleware exact error responses', () => {
  it.each<[string, number, unknown]>([
    ['an empty object', 404, {}],
    ['a legacy failure object', 400, { success: false, error: 'bad file' }],
    ['plain text', 404, 'Not found']
  ])('answers %s with its own status and body', (_name, status, body) => {
    const res = fakeResponse();
    const next = jest.fn();
    customErrorMiddleware()(
      new ExactErrorResponseException(status, body),
      {} as never,
      res as never,
      next
    );
    expect(res.statusCode).toBe(status);
    expect(res.body).toBe(body);
    expect(res.headers['Retry-After']).toBeUndefined();
    expect(next).toHaveBeenCalledWith();
  });

  it('refuses a status that is not an error', () => {
    for (const status of [200, 302, 399, 600, 404.5]) {
      expect(() => new ExactErrorResponseException(status, {})).toThrow(
        'needs a 4xx or 5xx status'
      );
    }
  });

  it('serves exactly what the handler would have sent itself', async () => {
    const app = express();
    app.get('/sent', (req, res) => {
      res
        .status(Number(req.query.status))
        .send(JSON.parse(String(req.query.body)));
    });
    app.get('/thrown', (req) => {
      throw new ExactErrorResponseException(
        Number(req.query.status),
        JSON.parse(String(req.query.body))
      );
    });
    app.use(customErrorMiddleware());
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const get = (path: string) =>
      new Promise<{
        status?: number;
        type?: string;
        length?: string;
        etag?: string;
        body: string;
      }>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path, agent: false }, (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode,
                type: response.headers['content-type'],
                length: response.headers['content-length'],
                etag: response.headers.etag,
                body: Buffer.concat(chunks).toString('utf8')
              })
            );
          })
          .on('error', reject);
      });
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 400, max: 599 }),
          fc.oneof(
            fc.dictionary(fc.string(), fc.jsonValue({ maxDepth: 2 }), {
              maxKeys: 5
            }),
            fc.array(fc.jsonValue({ maxDepth: 2 }), { maxLength: 5 }),
            fc.string()
          ),
          async (status, body) => {
            const query = `status=${status}&body=${encodeURIComponent(
              JSON.stringify(body)
            )}`;
            expect(await get(`/thrown?${query}`)).toEqual(
              await get(`/sent?${query}`)
            );
          }
        ),
        { numRuns: 50 }
      );
    } finally {
      server.close();
    }
  });
});

describe('customErrorMiddleware request bodies the parser rejected', () => {
  const rawBody = `{'planted': 'PlantedRequestBody0123'}`;

  it.each<[string, number, string | undefined, string]>([
    [
      'malformed JSON',
      400,
      'entity.parse.failed',
      'Request body is not valid JSON'
    ],
    [
      'a body over the limit',
      413,
      'entity.too.large',
      'Request body is too large'
    ],
    [
      'an unsupported charset',
      415,
      'charset.unsupported',
      'Unsupported request body charset'
    ],
    [
      'an unsupported content encoding',
      415,
      'encoding.unsupported',
      'Unsupported request body encoding'
    ],
    [
      'unreadable compressed data',
      400,
      undefined,
      'Request body could not be read'
    ]
  ])('answers %s with %i and a fixed message', (_, status, type, message) => {
    const res = fakeResponse();
    const next = jest.fn();
    customErrorMiddleware()(
      passedOnByParser(parserError(status, type, rawBody)),
      {} as never,
      res as never,
      next
    );
    expect(res.statusCode).toBe(status);
    expect(res.body).toEqual({ error: message });
    // Nothing is passed on, so Express logs nothing.
    expect(next).toHaveBeenCalledWith();
  });

  it('answers an API error thrown by the verify callback as that error', () => {
    const res = fakeResponse();
    const thrown = new CustomApiCompliantException(
      413,
      'CMS agent request is too large',
      'cms_agent_request_too_large'
    );
    // body-parser adds these to whatever the verify callback threw.
    Object.assign(thrown, { type: 'entity.verify.failed', body: rawBody });
    customErrorMiddleware()(
      passedOnByParser(thrown),
      {} as never,
      res as never,
      jest.fn()
    );
    expect(res.statusCode).toBe(413);
    expect(res.body).toEqual({
      error: 'CMS agent request is too large',
      code: 'cms_agent_request_too_large'
    });
  });

  it.each<[string, Error]>([
    [
      'a verify callback that threw',
      parserError(403, 'entity.verify.failed', rawBody)
    ],
    ['a parser server error', parserError(500, 'stream.not.readable', '')]
  ])('answers %s with 500 and passes it on', (_, error) => {
    const res = fakeResponse();
    const next = jest.fn();
    const passedOn = passedOnByParser(error);
    customErrorMiddleware()(passedOn, {} as never, res as never, next);
    expect(res.statusCode).toBe(500);
    expect(next).toHaveBeenCalledWith(passedOn);
  });

  it('answers a parser-shaped error from anywhere else as before', () => {
    const res = fakeResponse();
    const next = jest.fn();
    const error = parserError(400, 'entity.parse.failed', rawBody);
    customErrorMiddleware()(error, {} as never, res as never, next);
    expect(res.statusCode).toBe(500);
    expect(next).toHaveBeenCalledWith(error);
  });

  it('passes a parsed body on unchanged', () => {
    const next = jest.fn();
    markBodyParserErrors((_req, _res, parsed) => parsed())(
      {} as never,
      {} as never,
      next
    );
    expect(next).toHaveBeenCalledWith(undefined);
  });
});

describe('bodyParserClientStatus', () => {
  it.each<[string, unknown, number | null]>([
    [
      'a rejected body',
      passedOnByParser(parserError(415, 'charset.unsupported', '')),
      415
    ],
    [
      'a rejected body without a type',
      passedOnByParser(parserError(400, undefined, '')),
      400
    ],
    [
      'a verify callback that threw',
      passedOnByParser(parserError(403, 'entity.verify.failed', '')),
      null
    ],
    [
      'a parser server error',
      passedOnByParser(parserError(500, 'stream.not.readable', '')),
      null
    ],
    [
      'a parser-shaped error from anywhere else',
      parserError(415, 'charset.unsupported', ''),
      null
    ],
    ['no error', undefined, null]
  ])('gives %s the status %p', (_, error, status) => {
    expect(bodyParserClientStatus(error)).toBe(status);
  });
});

describe('customErrorMiddleware behind the JSON body parser', () => {
  let server: http.Server;
  let port: number;
  let consoleError: jest.SpyInstance;

  beforeAll(async () => {
    const app = express();
    // Outside 'test', Express logs every error that reaches its final handler.
    app.set('env', 'production');
    app.use(markBodyParserErrors(express.json({ limit: '1kb' })));
    app.post('/echo', (req, res) => {
      res.json(req.body);
    });
    app.use(customErrorMiddleware());
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    const logged = consoleError.mock.calls;
    jest.restoreAllMocks();
    expect(logged).toEqual([]);
  });

  function post(
    body: string | Buffer,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: unknown }> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/echo',
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers }
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
            })
          );
        }
      );
      request.on('error', reject);
      request.end(body);
    });
  }

  it.each<[string, number, string | Buffer, Record<string, string>, string]>([
    [
      'malformed JSON',
      400,
      `{'nonce': 1}`,
      {},
      'Request body is not valid JSON'
    ],
    [
      'JSON that is not an object or array',
      400,
      '"text"',
      {},
      'Request body is not valid JSON'
    ],
    [
      'a body over the limit',
      413,
      JSON.stringify({ text: 'x'.repeat(2048) }),
      {},
      'Request body is too large'
    ],
    [
      'an unsupported charset',
      415,
      '{}',
      { 'content-type': 'application/json; charset=latin1' },
      'Unsupported request body charset'
    ],
    [
      'an unsupported content encoding',
      415,
      '{}',
      { 'content-encoding': 'compress' },
      'Unsupported request body encoding'
    ],
    [
      'corrupt gzip data',
      400,
      'not gzip',
      { 'content-encoding': 'gzip' },
      'Request body could not be read'
    ],
    [
      'truncated gzip data',
      400,
      zlib.gzipSync('{"nonce":1}').subarray(0, 12),
      { 'content-encoding': 'gzip' },
      'Request body could not be read'
    ]
  ])('answers %s with %i', async (_, status, body, headers, message) => {
    await expect(post(body, headers)).resolves.toEqual({
      status,
      body: { error: message }
    });
  });

  it('still parses valid JSON', async () => {
    await expect(post('{"nonce":1}')).resolves.toEqual({
      status: 200,
      body: { nonce: 1 }
    });
  });

  it('answers any malformed JSON without echoing it', async () => {
    const isObjectOrArray = (text: string) => {
      try {
        const value: unknown = JSON.parse(text);
        return typeof value === 'object' && value !== null;
      } catch {
        return false;
      }
    };
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1 }), async (text) => {
        fc.pre(!isObjectOrArray(text));
        await expect(post(text)).resolves.toEqual({
          status: 400,
          body: { error: 'Request body is not valid JSON' }
        });
      }),
      { numRuns: 50 }
    );
  });
});

describe('customErrorMiddleware provider credentials', () => {
  const secret = 'PlantedExpressKey0123456789abcde';
  const providerError = () =>
    Object.assign(
      new Error(
        `server response 429 (info={ "requestUrl": "https://eth-mainnet.g.alchemy.com/v2/${secret}" })`
      ),
      { info: { requestUrl: `https://eth-mainnet.g.alchemy.com/v2/${secret}` } }
    );

  afterEach(() => jest.restoreAllMocks());

  it('passes unexpected errors on without provider credentials', () => {
    const res = fakeResponse();
    const next = jest.fn();
    const error = providerError();
    customErrorMiddleware()(error, {} as never, res as never, next);
    expect(next).toHaveBeenCalledWith(error);
    expect(error.message).toContain('/v2/[redacted]');
    expect(JSON.stringify({ ...error, stack: error.stack })).not.toContain(
      secret
    );
    expect(JSON.stringify(res.body)).not.toContain(secret);
  });

  it('keeps provider credentials out of the Express error log', async () => {
    const app = express();
    app.set('env', 'production');
    app.get('/rpc', () => {
      throw providerError();
    });
    app.use(customErrorMiddleware());
    const logged = new Promise<string>((resolve) => {
      jest
        .spyOn(console, 'error')
        .mockImplementation((...args: unknown[]) =>
          resolve(args.map(String).join(' '))
        );
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const status = await new Promise<number | undefined>((resolve) => {
        http
          .get({ host: '127.0.0.1', port, path: '/rpc' }, (response) => {
            response.resume();
            resolve(response.statusCode);
          })
          // Express closes the socket after logging an error sent as a 500.
          .on('error', () => resolve(undefined));
      });
      expect([500, undefined]).toContain(status);
      const output = await logged;
      expect(output).toContain('/v2/[redacted]');
      expect(output).not.toContain(secret);
    } finally {
      server.close();
    }
  });
});
