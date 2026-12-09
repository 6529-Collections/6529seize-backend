import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import * as Joi from 'joi';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import {
  getValidatedByJoiOrThrow,
  RequestValidationException
} from '@/api/validation';
import { apiCompliantErrorBody, BadRequestException } from '@/exceptions';
import { isExpectedClientError } from '@/operational-errors';

const schema = Joi.object({
  items: Joi.array().items(Joi.object({ code: Joi.string().max(3) }))
});
const input = { items: [{ code: 'value-not-for-logs' }] };

function rejection(): RequestValidationException {
  try {
    getValidatedByJoiOrThrow(input, schema);
  } catch (error) {
    return error as RequestValidationException;
  }
  throw new Error('expected a rejection');
}

async function errorResponse(error: Error) {
  const app = express();
  app.get('/', () => {
    throw error;
  });
  app.use(customErrorMiddleware());
  const server = http.createServer(app).listen(0);
  try {
    await once(server, 'listening');
    // Its own connection: no pooled socket from an earlier server on the port.
    const [response] = (await once(
      http.get({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        path: '/',
        agent: false
      }),
      'response'
    )) as [http.IncomingMessage];
    let body = '';
    for await (const chunk of response) body += String(chunk);
    return {
      status: response.statusCode,
      contentType: response.headers['content-type'],
      body
    };
  } finally {
    server.close();
  }
}

describe('getValidatedByJoiOrThrow', () => {
  it('returns the validated value', () => {
    expect(
      getValidatedByJoiOrThrow(
        { items: [] },
        schema.keys({ n: Joi.number().default(5) })
      )
    ).toEqual({ items: [], n: 5 });
  });

  it('throws a RequestValidationException that is a BadRequestException', () => {
    const error = rejection();
    expect(error).toBeInstanceOf(RequestValidationException);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.name).toBe('BadRequestException');
    expect(error.getStatusCode()).toBe(400);
    expect(isExpectedClientError(error)).toBe(true);
    expect(error.message).toBe(
      '"items[0].code" length must be less than or equal to 3 characters long'
    );
  });

  it('carries the Joi type and normalized path, never the value', () => {
    const error = rejection();
    expect(error.joiType).toBe('string.max');
    expect(error.joiPath).toBe('items.*.code');
  });

  it('serializes and answers exactly like a BadRequestException', async () => {
    const error = rejection();
    const plain = new BadRequestException(error.message);
    expect(JSON.stringify(error)).toBe(JSON.stringify(plain));
    expect(Object.keys(error)).toEqual(Object.keys(plain));
    expect(apiCompliantErrorBody(error)).toEqual(apiCompliantErrorBody(plain));
    expect(await errorResponse(error)).toEqual(await errorResponse(plain));
  });
});
