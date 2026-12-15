// The read routes' authentication is not under test: the writes never reach it.
jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

import express from 'express';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import xTdhGrantsRoutes from '@/api/xtdh/grants/xtdh-grants.routes';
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
    'refuses %s with 423 XTDH_DISABLED, without authentication',
    async (_name, path, body) => {
      const update = jest.spyOn(xTdhGrantsFinder, 'updateXTdhGrant');

      const response = await post(path, body);

      expect(response.status).toBe(423);
      expect(response.body).toEqual({
        error: XTDH_DISABLED_MESSAGE,
        code: XTDH_DISABLED_CODE
      });
      expect(update).not.toHaveBeenCalled();
    }
  );
});
