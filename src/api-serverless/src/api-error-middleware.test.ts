import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { WriteBusyException } from '@/api/write-transaction-budget';
import { BadRequestException } from '@/exceptions';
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
