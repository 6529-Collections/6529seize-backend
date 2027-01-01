import { Server } from 'node:http';

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));
jest.mock('@/redis', () => ({
  redisGet: jest.fn(async () => null),
  redisSetJson: jest.fn(async () => undefined)
}));

import express, { NextFunction, Request, Response } from 'express';
import { sendApiError } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { ApiWavesOverviewType } from '@/api/generated/models/ApiWavesOverviewType';
import { waveApiService } from '@/api/waves/wave.api.service';
import { AuthenticationContext } from '@/auth-context';
import { ApiCompliantException } from '@/exceptions';
import { redisGet } from '@/redis';

const anonymous = AuthenticationContext.notAuthenticated();

function createTestApp() {
  const app = express();
  app.use('/api', generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      sendApiError(err, res);
      return;
    }
    next(err);
  });
  return app;
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const server = await new Promise<Server>((resolve) => {
    const listening = createTestApp().listen(0, '127.0.0.1', () =>
      resolve(listening)
    );
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/waves-overview${path}`
    );
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('waves overview reads on the generated router', () => {
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  it('passes the overview query on with its defaults', async () => {
    const overview = jest
      .spyOn(waveApiService, 'getWavesOverview')
      .mockResolvedValue([]);

    await expect(
      get('?type=MOST_SUBSCRIBED&direct_message=true')
    ).resolves.toEqual({
      status: 200,
      body: []
    });
    expect(overview).toHaveBeenCalledWith(
      {
        limit: 10,
        offset: 0,
        type: ApiWavesOverviewType.MostSubscribed,
        only_waves_followed_by_authenticated_user: false,
        direct_message: true,
        pinned: null
      },
      expect.objectContaining({ authenticationContext: anonymous })
    );
    await expect(get('')).resolves.toMatchObject({ status: 400 });
  });

  it('reads the hot waves through the viewer-keyed cache', async () => {
    const hot = jest.spyOn(waveApiService, 'getHotWaves').mockResolvedValue([]);
    jest.mocked(redisGet).mockClear();

    await expect(get('/hot?exclude_followed=false')).resolves.toEqual({
      status: 200,
      body: []
    });
    expect(hot).toHaveBeenCalledWith(
      { exclude_followed: false },
      expect.objectContaining({ authenticationContext: anonymous })
    );
    expect(redisGet).toHaveBeenCalledWith(expect.stringContaining('__AUTH__'));
  });

  it('merges the identity key and paging into one set of params', async () => {
    const favourites = jest
      .spyOn(waveApiService, 'getFavouriteWavesOfIdentity')
      .mockResolvedValue([]);

    await get('/favourites-of-identity/%20punk6529%20?limit=5');
    expect(favourites).toHaveBeenCalledWith(
      { identityKey: 'punk6529', limit: 5, offset: 0 },
      expect.objectContaining({ authenticationContext: anonymous })
    );
  });
});
