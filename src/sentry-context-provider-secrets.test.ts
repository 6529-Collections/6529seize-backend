jest.mock('@sentry/serverless', () => ({
  AWSLambda: { wrapHandler: jest.fn() },
  captureException: jest.fn(),
  init: jest.fn()
}));

import type { Context } from 'aws-lambda';
import { wrapLambdaHandler } from './sentry.context';

const SECRET = 'PlantedLambdaKey0123456789abcdef';
const URL = `https://eth-mainnet.g.alchemy.com/v2/${SECRET}`;

/** Shaped like an ethers SERVER_ERROR: the URL is in the message and `info`. */
function providerError(): Error {
  return Object.assign(
    new Error(`server response 401 (info={ "requestUrl": "${URL}" })`),
    { code: 'SERVER_ERROR', info: { requestUrl: URL } }
  );
}

/** What the Node.js Lambda runtime prints for a failed invocation. */
function runtimeLog(error: unknown): string {
  return error instanceof Error
    ? JSON.stringify({
        ...error,
        errorType: error.name,
        errorMessage: error.message,
        stack: error.stack
      })
    : JSON.stringify(error);
}

describe('Lambda invocation errors', () => {
  const originalDsn = process.env.SENTRY_DSN;
  const originalFunction = process.env.AWS_LAMBDA_FUNCTION_NAME;
  const context = { awsRequestId: 'request-123' } as Context;

  beforeEach(() => {
    delete process.env.SENTRY_DSN;
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'worker';
    jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalFunction === undefined)
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    else process.env.AWS_LAMBDA_FUNCTION_NAME = originalFunction;
    if (originalDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = originalDsn;
  });

  it('rethrows a rejected handler error without provider credentials', async () => {
    const error = providerError();
    const wrapped = wrapLambdaHandler(async () => {
      throw error;
    });
    await expect(wrapped({}, context, jest.fn())).rejects.toBe(error);
    expect(runtimeLog(error)).not.toContain(SECRET);
    expect(error.message).toContain('/v2/[redacted]');
  });

  it('rethrows a synchronous throw and a thrown string without credentials', async () => {
    const error = providerError();
    const sync = wrapLambdaHandler(() => {
      throw error;
    });
    expect(() => sync({}, context, jest.fn())).toThrow(error);
    expect(runtimeLog(error)).not.toContain(SECRET);

    const text = wrapLambdaHandler(async () => {
      throw `request to ${URL} failed`;
    });
    const thrown = await Promise.resolve(text({}, context, jest.fn())).catch(
      (value: unknown) => value
    );
    expect(thrown).toBe(
      'request to https://eth-mainnet.g.alchemy.com/v2/[redacted] failed'
    );
  });

  it('passes callback errors on without credentials', () => {
    const error = providerError();
    const callback = jest.fn();
    const wrapped = wrapLambdaHandler((_event, _context, done) => done(error));
    wrapped({}, context, callback);
    expect(callback).toHaveBeenCalledWith(error, undefined);
    expect(runtimeLog(error)).not.toContain(SECRET);
  });

  it('rethrows the original error when it cannot be redacted', async () => {
    const { proxy, revoke } = Proxy.revocable(providerError(), {});
    revoke();
    const wrapped = wrapLambdaHandler(async () => {
      throw proxy;
    });
    // Wrapped: resolving a promise with a revoked proxy would read its `then`.
    const thrown = await Promise.resolve(wrapped({}, context, jest.fn())).catch(
      (value: unknown) => ({ value })
    );
    expect(thrown.value).toBe(proxy);
    const sync = wrapLambdaHandler(() => {
      throw proxy;
    });
    let syncThrown: unknown;
    try {
      sync({}, context, jest.fn());
    } catch (value) {
      syncThrown = value;
    }
    expect(syncThrown).toBe(proxy);
  });
});
