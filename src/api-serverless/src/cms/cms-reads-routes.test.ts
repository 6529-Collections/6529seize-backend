import { Server } from 'node:http';

jest.mock('@/api/auth/auth', () => {
  const { UnauthorisedException } = jest.requireActual('@/exceptions');
  return {
    needsAuthenticatedUser:
      () =>
      (
        req: { headers: Record<string, string> },
        _res: unknown,
        next: (err?: unknown) => void
      ) => {
        if (!req.headers['x-test-wallet']) {
          next(new UnauthorisedException('Needs authentication'));
          return;
        }
        next();
      },
    maybeAuthenticatedUser:
      () => (_req: unknown, _res: unknown, next: () => void) =>
        next(),
    getAuthenticationContext: jest.fn()
  };
});

import express, { NextFunction, Request, Response } from 'express';
import { sendApiError } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import { cmsApiService } from '@/api/cms/cms.api.service';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { AuthenticationContext } from '@/auth-context';
import { ApiCompliantException, NotFoundException } from '@/exceptions';

const anonymous = AuthenticationContext.notAuthenticated();
const HASH = `sha256:${'a'.repeat(64)}`;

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

async function get(
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: unknown }> {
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
      `http://127.0.0.1:${address.port}/api/cms${path}`,
      { headers }
    );
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('CMS reads on the generated router', () => {
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads the primary site by identity', async () => {
    const primary = jest
      .spyOn(cmsApiService, 'getPrimarySiteByIdentity')
      .mockResolvedValue({ slug: 'home' } as never);
    await expect(get('/profile/punk6529/primary')).resolves.toEqual({
      status: 200,
      body: { slug: 'home' }
    });
    // No timer middleware in this app: the handler passes what it finds.
    expect(primary).toHaveBeenCalledWith('punk6529', { timer: undefined });
  });

  it('keeps the 404 of a package that does not exist', async () => {
    jest
      .spyOn(cmsApiService, 'getPackageByHash')
      .mockRejectedValue(new NotFoundException('CMS package not found.'));
    await expect(get(`/packages/${HASH}`)).resolves.toEqual({
      status: 404,
      body: { error: 'CMS package not found.' }
    });
  });

  it('lists my sites only when signed in', async () => {
    const mine = jest.spyOn(cmsApiService, 'listMySites').mockResolvedValue([]);
    await expect(get('/my/sites')).resolves.toMatchObject({ status: 401 });
    expect(mine).not.toHaveBeenCalled();

    await expect(
      get('/my/sites', {
        'x-test-wallet': '0x00000000000000000000000000000000000000aa'
      })
    ).resolves.toEqual({ status: 200, body: [] });
    expect(mine).toHaveBeenCalledWith({
      authenticationContext: anonymous,
      timer: undefined
    });
  });
});
