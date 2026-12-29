import type { APIGatewayProxyResult, Context, Handler } from 'aws-lambda';

/**
 * Sends request bodies the shared JSON parser rejects through the Lambda
 * handler and the real API's middleware (no config, database, secrets or
 * Redis), as API Gateway delivers them.
 */

const VERIFY_BUG_PATH = '/api/verify-callback-bug';

// Under ts-jest, `import * as passport` drops the instance's methods.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));
jest.mock('@/api/app-initialization', () => ({
  ...jest.requireActual('@/api/app-initialization'),
  createRetryableInitializer: ({ wire }: { wire: () => void }) => {
    let wiring: Promise<void> | null = null;
    return () => (wiring ??= Promise.resolve().then(wire));
  }
}));
// The OpenAPI documents are read relative to the API package directory.
jest.mock('@/api/openapi-spec-loader', () => {
  const document = { openapi: '3.0.3', info: { title: 'test' }, paths: {} };
  return {
    parseOpenApiDocument: () => document,
    loadOpenApiSpec: () => ({ raw: '', document })
  };
});
jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs');
  return {
    ...actual,
    readFileSync: (file: unknown, ...rest: unknown[]) =>
      file === 'openapi.yaml'
        ? 'openapi: 3.0.3\n'
        : actual.readFileSync(file, ...rest)
  };
});
// The parser's verify callback calls this for every body: a bug in it must
// stay an unexpected error.
jest.mock('@/api/raw-body-paths', () => {
  const actual = jest.requireActual('@/api/raw-body-paths');
  return {
    ...actual,
    shouldCaptureRawBody: (url: string) => {
      if (url === '/api/verify-callback-bug') {
        throw new TypeError('verify callback bug');
      }
      return actual.shouldCaptureRawBody(url);
    }
  };
});

const OPS_ERROR_EVENT = '6529.ops.error.v1';
const STACK_FRAME = /^\s+at /m;

interface Invocation {
  readonly response: APIGatewayProxyResult;
  /** What stdout and console.error received while the request ran. */
  readonly output: string;
}

describe('request bodies the API cannot parse', () => {
  const saved = {
    nodeEnv: process.env.NODE_ENV,
    lambdaName: process.env.AWS_LAMBDA_FUNCTION_NAME
  };
  let handler: Handler;
  let listen: jest.SpyInstance;

  beforeAll(async () => {
    // Outside local mode wireApp calls app.listen; the test never serves.
    // Outside 'test', Express also logs errors that reach its final handler.
    process.env.NODE_ENV = 'request-body-errors-test';
    const express = require('express');
    listen = jest
      .spyOn(express.application, 'listen')
      .mockImplementation(() => undefined);
    await require('@/api/app').ensureInitialized();
    handler = require('@/api/handler').handler;
  });

  afterAll(() => {
    process.env.NODE_ENV = saved.nodeEnv;
    listen.mockRestore();
  });

  /** Invokes the handler as API Gateway (REST) would, capturing output. */
  async function invoke(
    path: string,
    body: string | Buffer,
    headers: Record<string, string> = {}
  ): Promise<Invocation> {
    // Ops error events are written only inside a Lambda.
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'seizeAPI';
    const written: string[] = [];
    const stdout = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(' '));
      });
    try {
      const response = (await handler(
        {
          httpMethod: 'POST',
          path,
          headers: { 'content-type': 'application/json', ...headers },
          multiValueHeaders: {},
          queryStringParameters: null,
          multiValueQueryStringParameters: null,
          body: Buffer.isBuffer(body) ? body.toString('base64') : body,
          isBase64Encoded: Buffer.isBuffer(body),
          requestContext: {
            requestId: 'gateway-request',
            identity: { sourceIp: '203.0.113.7' }
          }
        },
        { awsRequestId: 'lambda-request' } as Context,
        () => undefined
      )) as APIGatewayProxyResult;
      // Express logs an error that reaches its final handler on a later
      // tick, after the response has been sent.
      for (let tick = 0; tick < 3; tick++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return { response, output: written.join('\n') };
    } finally {
      stdout.mockRestore();
      consoleError.mockRestore();
      if (saved.lambdaName === undefined) {
        delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      } else {
        process.env.AWS_LAMBDA_FUNCTION_NAME = saved.lambdaName;
      }
    }
  }

  it.each<[string, number, string | Buffer, Record<string, string>, string]>([
    [
      'malformed JSON',
      400,
      `{'nonce': 'PlantedRequestBody0123'}`,
      {},
      'Request body is not valid JSON'
    ],
    [
      'a body over the 5 MB limit',
      413,
      JSON.stringify({ text: 'x'.repeat(5 * 1024 * 1024) }),
      {},
      'Request body is too large'
    ],
    [
      'corrupt gzip data',
      400,
      Buffer.from('not gzip'),
      { 'content-encoding': 'gzip' },
      'Request body could not be read'
    ]
  ])(
    'answers %s on /api/auth/login with %i and reports nothing',
    async (_, status, body, headers, message) => {
      const { response, output } = await invoke(
        '/api/auth/login',
        body,
        headers
      );
      expect(response.statusCode).toBe(status);
      expect(JSON.parse(response.body)).toEqual({ error: message });
      expect(output).not.toContain(OPS_ERROR_EVENT);
      expect(output).not.toMatch(STACK_FRAME);
      expect(output).not.toContain('PlantedRequestBody0123');
    }
  );

  it.each<[string, number, Record<string, string>]>([
    ['malformed JSON', 400, {}],
    // Answered 503 MARKET_UNAVAILABLE before the route kept the parser status.
    [
      'an unsupported charset',
      415,
      { 'content-type': 'application/json; charset=latin1' }
    ]
  ])(
    "answers %s on /api/market/orders with the route's own code and %i",
    async (_, status, headers) => {
      const { response, output } = await invoke(
        '/api/market/orders',
        `{'nonce': 1}`,
        headers
      );
      expect(response.statusCode).toBe(status);
      expect(JSON.parse(response.body)).toEqual({
        error: 'Invalid trade JSON.',
        code: 'INVALID_JSON'
      });
      expect(output).not.toContain(OPS_ERROR_EVENT);
      expect(output).not.toMatch(STACK_FRAME);
    }
  );

  it('still answers and reports a failing verify callback as a 500', async () => {
    const { response, output } = await invoke(VERIFY_BUG_PATH, '{}');
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body)).toEqual({
      error: 'Something went wrong...'
    });
    expect(output).toContain(OPS_ERROR_EVENT);
    expect(output).toMatch(STACK_FRAME);
  });
});
