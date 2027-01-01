import express, { type ErrorRequestHandler } from 'express';
import { deleteCookiesConsent, saveCookiesConsent } from './policies.db';
import policiesRouter from './policies.routes';

jest.mock('./policies.db');
jest.mock('@/logging', () => ({
  Logger: { get: () => ({ error: jest.fn(), info: jest.fn() }) }
}));

const serverlessHttp = require('serverless-http');

describe('cookie consent routes through serverless-http', () => {
  const app = express();
  app.use('/api/policies', policiesRouter);
  const errors: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.status(500).json({ error: 'failed' });
  };
  app.use(errors);
  const handler = serverlessHttp(app);

  function gatewayEvent(httpMethod: 'POST' | 'DELETE') {
    return {
      httpMethod,
      path: '/api/policies/cookies-consent',
      headers: {},
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      body: null,
      isBase64Encoded: false,
      requestContext: {
        requestId: 'cookies-consent-request',
        identity: { sourceIp: '203.0.113.10' }
      }
    };
  }

  beforeEach(() => {
    jest.mocked(saveCookiesConsent).mockReset().mockResolvedValue(undefined);
    jest.mocked(deleteCookiesConsent).mockReset().mockResolvedValue(undefined);
  });

  it('answers after the consent is saved', async () => {
    const response = await handler(gatewayEvent('POST'), {});
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      message: 'Cookies consent saved'
    });
    expect(saveCookiesConsent).toHaveBeenCalledWith('203.0.113.10');
  });

  it('answers after the consent is deleted', async () => {
    const response = await handler(gatewayEvent('DELETE'), {});
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      message: 'Cookies consent deleted'
    });
    expect(deleteCookiesConsent).toHaveBeenCalledWith('203.0.113.10');
  });

  it.each([
    ['POST', () => jest.mocked(saveCookiesConsent)],
    ['DELETE', () => jest.mocked(deleteCookiesConsent)]
  ] as const)(
    'passes a failed %s write to the error handler',
    async (method, write) => {
      write().mockRejectedValue(new Error('db down'));
      const response = await handler(gatewayEvent(method), {});
      expect(response.statusCode).toBe(500);
      expect(JSON.parse(response.body)).toEqual({ error: 'failed' });
    }
  );
});
