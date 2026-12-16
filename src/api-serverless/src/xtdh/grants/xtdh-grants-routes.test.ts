// The writes must be refused before any authentication: the auth helpers are
// mocks, so the test can check they are never reached.
const mockAuthentication = jest.fn();
const mockGetAuthenticationContext = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (req: unknown, res: unknown, next: () => void) => {
      mockAuthentication(req, res);
      next();
    },
  getAuthenticationContext: mockGetAuthenticationContext
}));

import express from 'express';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import {
  ApiXTdhDisabledError,
  ApiXTdhDisabledErrorCodeEnum
} from '@/api/generated/models/ApiXTdhDisabledError';
import xTdhGrantsRoutes from '@/api/xtdh/grants/xtdh-grants.routes';
import { createXTdhGrantUseCase } from '@/xtdh/create-xtdh-grant.use-case';
import { xTdhGrantsFinder } from '@/xtdh/xtdh-grants.finder';
import {
  XTDH_DISABLED_CODE,
  XTDH_DISABLED_MESSAGE
} from '@/xtdh/xtdh-disabled';

describe('xTDH grant write routes', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/xtdh/grants', xTdhGrantsRoutes);
    app.use(customErrorMiddleware());
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockAuthentication.mockClear();
    mockGetAuthenticationContext.mockClear();
  });

  function post(
    path: string,
    body: unknown
  ): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path,
          headers: {
            authorization: 'Bearer not-a-valid-token',
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload)
          }
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: data ? JSON.parse(data) : null
            })
          );
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  it.each([
    [
      'create',
      '/api/xtdh/grants',
      {
        target_chain: 1,
        target_contract: '0x0000000000000000000000000000000000000001',
        target_tokens: ['1'],
        valid_to: null,
        rate: 1
      }
    ],
    ['create, invalid body', '/api/xtdh/grants', {}],
    ['update', '/api/xtdh/grants/grant-1', { valid_to: null }],
    ['update, invalid body', '/api/xtdh/grants/grant-1', { valid_to: 'x' }]
  ])(
    'refuses %s with 423 XTDH_DISABLED, before authentication',
    async (_name, path, body) => {
      const create = jest.spyOn(createXTdhGrantUseCase, 'handle');
      const update = jest.spyOn(xTdhGrantsFinder, 'updateXTdhGrant');

      const response = await post(path, body);

      expect(response.status).toBe(423);
      const expected: ApiXTdhDisabledError = {
        error: XTDH_DISABLED_MESSAGE,
        code: ApiXTdhDisabledErrorCodeEnum.XtdhDisabled
      };
      expect(response.body).toEqual(expected);
      expect(response.body.code).toBe(XTDH_DISABLED_CODE);
      expect(mockAuthentication).not.toHaveBeenCalled();
      expect(mockGetAuthenticationContext).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    }
  );
});
