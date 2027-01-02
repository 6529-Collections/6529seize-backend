// The retired reads must be refused before authentication and before any
// service runs: auth and the services are mocks, so the test can check they
// are never reached.
const mockAuthentication = jest.fn();
const mockGetAuthenticationContext = jest.fn(async () => ({}));
jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (req: unknown, res: unknown, next: () => void) => {
      mockAuthentication(req, res);
      next();
    },
  getAuthenticationContext: mockGetAuthenticationContext
}));

jest.mock('@/api/request-cache', () => ({
  cacheRequest: () => (_req: unknown, _res: unknown, next: () => void) => next()
}));

const mockGrantsFinder = {
  searchForPage: jest.fn(),
  getGrantByIdOrThrow: jest.fn(),
  searchForTokens: jest.fn()
};
jest.mock('@/xtdh/xtdh-grants.finder', () => ({
  xTdhGrantsFinder: mockGrantsFinder
}));

const mockGrantConverter = {
  prepApiSearchRequest: jest.fn(),
  fromXTdhGrantModelsToApiXTdhGrants: jest.fn(),
  fromXTdhGrantModelToApiXTdhGrant: jest.fn()
};
jest.mock('@/api/xtdh/grants/xtdh-grant.api-converter', () => ({
  xTdhGrantApiConverter: mockGrantConverter
}));

import express from 'express';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import {
  ApiXTdhDisabledError,
  ApiXTdhDisabledErrorCodeEnum
} from '@/api/generated/models/ApiXTdhDisabledError';
import xTdhRoutes from '@/api/xtdh/xtdh.routes';
import {
  XTDH_DISABLED_CODE,
  XTDH_READ_DISABLED_MESSAGE
} from '@/xtdh/xtdh-disabled';

const SERVICE_MOCKS = [
  ...Object.values(mockGrantsFinder),
  ...Object.values(mockGrantConverter)
];

describe('xTDH read routes', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use('/api/xtdh', xTdhRoutes);
    app.use(customErrorMiddleware());
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  async function get(path: string): Promise<{ status: number; body: any }> {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: 'Bearer not-a-valid-token' }
    });
    return { status: response.status, body: await response.json() };
  }

  it('keeps cached collection pages working without serving archived tokens', async () => {
    expect(await get('/api/xtdh/tokens?identity=alice&page=2')).toEqual({
      status: 200,
      body: { data: [], page: 2, next: false }
    });
    expect(await get('/api/xtdh/tokens?page=bad')).toMatchObject({
      status: 200,
      body: { page: 1, data: [], next: false }
    });
    expect(mockAuthentication).not.toHaveBeenCalled();
    expect(mockGetAuthenticationContext).not.toHaveBeenCalled();
    for (const mock of SERVICE_MOCKS) expect(mock).not.toHaveBeenCalled();
  });

  it.each([
    ['identity stats', '/api/xtdh/stats/alice'],
    ['collections', '/api/xtdh/collections?identity=alice'],
    ['grant list', '/api/xtdh/grants'],
    ['grant', '/api/xtdh/grants/grant-1'],
    ['the global stats', '/api/xtdh/stats'],
    ['the global stats, trailing slash', '/api/xtdh/stats/'],
    ["a grant's tokens", '/api/xtdh/grants/grant-1/tokens'],
    [
      "a grant's tokens, with a query",
      '/api/xtdh/grants/grant-1/tokens?page=2&page_size=5000'
    ],
    [
      "a token's contributors",
      '/api/xtdh/tokens/0x0000000000000000000000000000000000000001/1/contributors'
    ],
    [
      "a token's contributors, with an invalid query",
      '/api/xtdh/tokens/not-a-contract/x/contributors?group_by=nothing'
    ],
    ['the grantee list', '/api/xtdh/grantees'],
    ['the grantee list, with a query', '/api/xtdh/grantees?page_size=20']
  ])(
    'refuses %s with 423 XTDH_DISABLED, before authentication',
    async (_name, path) => {
      const response = await get(path);

      expect(response.status).toBe(423);
      const expected: ApiXTdhDisabledError = {
        error: XTDH_READ_DISABLED_MESSAGE,
        code: ApiXTdhDisabledErrorCodeEnum.XtdhDisabled
      };
      expect(response.body).toEqual(expected);
      expect(response.body.code).toBe(XTDH_DISABLED_CODE);
      expect(mockAuthentication).not.toHaveBeenCalled();
      expect(mockGetAuthenticationContext).not.toHaveBeenCalled();
      for (const service of SERVICE_MOCKS) {
        expect(service).not.toHaveBeenCalled();
      }
    }
  );
});
