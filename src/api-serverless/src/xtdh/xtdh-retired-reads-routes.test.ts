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

const mockInfoService = {
  getXTdhCollections: jest.fn(),
  getXTdhTokens: jest.fn(),
  getXTdhContributors: jest.fn(),
  getXTdhGrantees: jest.fn()
};
jest.mock('@/api/xtdh/xtdh-info.service', () => ({
  xTdhInfoService: mockInfoService
}));

const mockStatsService = {
  getGlobalStats: jest.fn(),
  getIdentityStats: jest.fn()
};
jest.mock('@/api/xtdh/stats/xtdh-stats.service', () => ({
  xTdhStatsService: mockStatsService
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
  ...Object.values(mockInfoService),
  ...Object.values(mockStatsService),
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

  it.each([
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

  it("still serves an identity's stats next to the retired global stats", async () => {
    mockStatsService.getIdentityStats.mockResolvedValue({ xtdh: 1 });

    const response = await get('/api/xtdh/stats/alice');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ xtdh: 1 });
    expect(mockStatsService.getIdentityStats).toHaveBeenCalledWith(
      'alice',
      expect.anything()
    );
    expect(mockStatsService.getGlobalStats).not.toHaveBeenCalled();
  });

  it('still serves a grant next to its retired tokens read', async () => {
    mockGrantsFinder.getGrantByIdOrThrow.mockResolvedValue({ id: 'grant-1' });
    mockGrantConverter.fromXTdhGrantModelToApiXTdhGrant.mockResolvedValue({
      id: 'grant-1'
    });

    const response = await get('/api/xtdh/grants/grant-1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ id: 'grant-1' });
    expect(mockGrantsFinder.getGrantByIdOrThrow).toHaveBeenCalledWith(
      'grant-1',
      expect.anything()
    );
    expect(mockGrantsFinder.searchForTokens).not.toHaveBeenCalled();
  });

  it('still serves the token list next to the retired contributors read', async () => {
    mockInfoService.getXTdhTokens.mockResolvedValue({
      data: [],
      page: 1,
      next: false
    });

    const response = await get('/api/xtdh/tokens?page_size=20');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [], page: 1, next: false });
    expect(mockInfoService.getXTdhTokens).toHaveBeenCalledTimes(1);
    expect(mockInfoService.getXTdhContributors).not.toHaveBeenCalled();
  });
});
