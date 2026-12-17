import express, { NextFunction, Request, Response } from 'express';
import { createServer, Server } from 'node:http';
import { sendApiError } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { AuthenticationContext } from '@/auth-context';
import { ApiCompliantException } from '@/exceptions';
import { waveQuickVoteApiService } from './wave-quick-vote.api.service';

jest.mock('@/api/auth/auth', () => {
  const { UnauthorisedException } = jest.requireActual('@/exceptions');
  return {
    getAuthenticationContext: jest.fn(),
    needsAuthenticatedUser:
      () =>
      (
        req: { headers: Record<string, string> },
        _res: unknown,
        next: (err?: unknown) => void
      ) => {
        if (req.headers['x-test-anonymous']) {
          next(new UnauthorisedException('Needs authentication'));
          return;
        }
        next();
      },
    maybeAuthenticatedUser:
      () => (_req: Request, _res: Response, next: NextFunction) =>
        next()
  };
});
jest.mock('./wave-quick-vote.api.service', () => ({
  waveQuickVoteApiService: { findUndiscoveredDrop: jest.fn() }
}));

describe('GET /waves/:id/undiscovered-drop on the generated router', () => {
  let server: Server;
  let baseUrl: string;
  beforeAll(async () => {
    const app = express();
    app.use('/api', generatedOpenApiRoutes);
    app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
      if (err instanceof ApiCompliantException) {
        sendApiError(err, res);
        return;
      }
      next(err);
    });
    server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing test port');
    baseUrl = `http://127.0.0.1:${address.port}/api/waves/wave/undiscovered-drop`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId('viewer'));
    jest
      .mocked(waveQuickVoteApiService.findUndiscoveredDrop)
      .mockResolvedValue({
        drop: null,
        total_count: 0,
        left_to_vote_in_current_round: 0
      });
  });

  it('answers the service result as JSON', async () => {
    const response = await fetch(baseUrl);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      drop: null,
      total_count: 0,
      left_to_vote_in_current_round: 0
    });
    expect(waveQuickVoteApiService.findUndiscoveredDrop).toHaveBeenCalledWith(
      { waveId: 'wave', identityId: 'viewer', skip: undefined },
      { authenticationContext: expect.anything(), timer: undefined }
    );
  });

  it('coerces a query-string offset to a numeric native bind value', async () => {
    expect((await fetch(`${baseUrl}?skip=2`)).status).toBe(200);
    expect(waveQuickVoteApiService.findUndiscoveredDrop).toHaveBeenCalledWith(
      { waveId: 'wave', identityId: 'viewer', skip: 2 },
      expect.anything()
    );
  });

  it.each(['-1', '1.5', 'bad', '9007199254740992'])(
    'rejects invalid offset %s',
    async (skip) => {
      expect((await fetch(`${baseUrl}?skip=${skip}`)).status).toBe(400);
      expect(
        waveQuickVoteApiService.findUndiscoveredDrop
      ).not.toHaveBeenCalled();
    }
  );

  it('refuses a caller without a profile with 403', async () => {
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.notAuthenticated());
    const response = await fetch(baseUrl);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Please create a profile first'
    });
  });

  it('refuses an anonymous caller with 401 before the handler', async () => {
    const response = await fetch(baseUrl, {
      headers: { 'x-test-anonymous': '1' }
    });
    expect(response.status).toBe(401);
    expect(getAuthenticationContext).not.toHaveBeenCalled();
  });
});
