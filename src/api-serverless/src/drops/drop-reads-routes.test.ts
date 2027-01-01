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
import { dropBookmarksApiService } from '@/api/drops/drop-bookmarks.api.service';
import { dropsService } from '@/api/drops/drops.api.service';
import { feedApiService } from '@/api/feed/feed.api.service';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { ApiPageSortDirection } from '@/api/generated/models/ApiPageSortDirection';
import { AuthenticationContext } from '@/auth-context';
import { ApiCompliantException } from '@/exceptions';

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

async function get(
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: unknown; cacheControl: string | null }> {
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
      `http://127.0.0.1:${address.port}/api${path}`,
      { headers }
    );
    return {
      status: response.status,
      body: await response.json(),
      cacheControl: response.headers.get('cache-control')
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const signedIn = {
  'x-test-wallet': '0x00000000000000000000000000000000000000aa'
};

describe('drop reads on the generated router', () => {
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('GET /drops-bookmarked', () => {
    const empty = { page: 1, next: false, count: 0, data: [] };

    it.each(['/drops-bookmarked', '/drops-bookmarked/'])(
      'serves %s with Cache-Control private, no-store',
      async (path) => {
        const bookmarked = jest
          .spyOn(dropBookmarksApiService, 'getBookmarkedDrops')
          .mockResolvedValue(empty as never);

        await expect(
          get(`${path}?page_size=5&sort_direction=ASC`, signedIn)
        ).resolves.toEqual({
          status: 200,
          body: empty,
          cacheControl: 'private, no-store'
        });
        expect(bookmarked).toHaveBeenCalledWith(
          {
            wave_id: null,
            page_size: 5,
            page: 1,
            sort_direction: ApiPageSortDirection.Asc
          },
          expect.objectContaining({ authenticationContext: anonymous })
        );
      }
    );

    it('sends the header on a 400 after auth, as the handler set it first', async () => {
      const response = await get('/drops-bookmarked?page=0', signedIn);
      expect(response.status).toBe(400);
      expect(response.cacheControl).toBe('private, no-store');
    });

    it('does not send the header on the 401', async () => {
      const response = await get('/drops-bookmarked');
      expect(response).toEqual({
        status: 401,
        body: { error: 'Needs authentication' },
        cacheControl: null
      });
    });
  });

  it('passes the drop ID range on with the defaults applied', async () => {
    const ids = jest
      .spyOn(dropsService, 'findDropIdsInWaveRange')
      .mockResolvedValue([{ id: 'd1', serial_no: 3 }] as never);

    await expect(
      get('/drop-ids?wave_id=w1&min_serial_no=3')
    ).resolves.toMatchObject({
      status: 200,
      body: [{ id: 'd1', serial_no: 3 }]
    });
    expect(ids).toHaveBeenCalledWith(
      {
        wave_id: 'w1',
        min_serial_no: 3,
        max_serial_no: null,
        limit: 100,
        respect_drop_reply_collapse: false
      },
      expect.objectContaining({ authenticationContext: anonymous })
    );
    await expect(get('/drop-ids?min_serial_no=3')).resolves.toMatchObject({
      status: 400
    });
  });

  it('passes the light drops query on, and keeps its limit message', async () => {
    const light = jest
      .spyOn(dropsService, 'findLightDrops')
      .mockResolvedValue([] as never);

    await get('/light-drops?limit=20&min_serial_no=&max_serial_no=9');
    expect(light).toHaveBeenCalledWith(
      {
        waveId: null,
        limit: 20,
        max_serial_no: 9,
        min_serial_no: null,
        older_first: false
      },
      expect.objectContaining({ authenticationContext: anonymous })
    );
    await expect(get('/light-drops?limit=5000')).resolves.toMatchObject({
      status: 400,
      body: { error: 'parsedLimit must be between 1 and 2000' }
    });
  });

  it('reads the feed cursor as an integer or null', async () => {
    const feed = jest.spyOn(feedApiService, 'getFeed').mockResolvedValue([]);
    await get('/feed?serial_no_less_than=42');
    await get('/feed?serial_no_less_than=x');
    expect(feed).toHaveBeenNthCalledWith(
      1,
      { serial_no_less_than: 42 },
      anonymous
    );
    expect(feed).toHaveBeenNthCalledWith(
      2,
      { serial_no_less_than: null },
      anonymous
    );
  });
});
