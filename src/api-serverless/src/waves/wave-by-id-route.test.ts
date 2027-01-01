const mockRedis = new Map<string, unknown>();

jest.mock('passport', () => ({
  // A bad or missing token falls through to the anonymous strategy, so the
  // request reaches the handler with no user, as in production.
  authenticate: jest.fn(
    () => (_req: unknown, _res: unknown, next: () => void) => next()
  ),
  use: jest.fn()
}));
jest.mock('@/redis', () => ({
  redisGet: jest.fn(async (key: string) => mockRedis.get(key) ?? null),
  redisSetJson: jest.fn(async (key: string, value: unknown) => {
    mockRedis.set(key, value);
  })
}));
jest.mock('@/api/auth/auth', () => {
  const actual = jest.requireActual('@/api/auth/auth');
  return {
    ...actual,
    getAuthenticationContext: jest.fn(actual.getAuthenticationContext)
  };
});

import { get as httpGet, Server } from 'node:http';
import express from 'express';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import type { ApiWave } from '@/api/generated/models/ApiWave';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { waveApiService } from '@/api/waves/wave.api.service';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import wavesRoutes from '@/api/waves/waves.routes';
import { AuthenticationContext } from '@/auth-context';
import { redisGet, redisSetJson } from '@/redis';
import { aWave } from '@/tests/fixtures/wave.fixture';

// Mounted as in production: the hand-wired waves router first.
function createTestApp() {
  const app = express();
  app.use('/api/waves', wavesRoutes);
  app.use('/api', generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

type Answer = { status: number; headers: Headers; text: string };

// node:http rather than fetch: fetch adds Cache-Control: no-cache to a
// request with If-None-Match, and Express never answers 304 to that.
function request(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    httpGet({ host: '127.0.0.1', port, path, headers }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (text += chunk));
      response.on('end', () => {
        const answerHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value === 'string') answerHeaders.set(name, value);
        }
        resolve({
          status: response.statusCode ?? 0,
          headers: answerHeaders,
          text
        });
      });
    }).on('error', reject);
  });
}

async function get(
  paths: { path: string; headers?: Record<string, string> }[]
): Promise<Answer[]> {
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
    const answers: Answer[] = [];
    for (const { path, headers } of paths) {
      answers.push(await request(address.port, path, headers));
      // The cache stores on 'finish'; let it land before the next request.
      await new Promise((resolve) => setImmediate(resolve));
    }
    return answers;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const PUBLIC_WAVE = { id: 'w-public', name: 'Public wave' } as ApiWave;

describe('GET /api/waves/:id on the generated router', () => {
  beforeEach(() => {
    mockRedis.clear();
    jest.clearAllMocks();
  });
  afterEach(() => jest.restoreAllMocks());

  it('answers 404 to an anonymous reader of a group-restricted wave, and stores nothing', async () => {
    const wave = aWave({ visibility_group_id: 'viewers' });
    jest
      .spyOn(wavesApiDb, 'findWaveById')
      .mockResolvedValue({ ...wave, last_drop_time: 0 });
    const groups = jest.spyOn(userGroupsService, 'getGroupsUserIsEligibleFor');

    const [anonymous, badToken] = await get([
      { path: `/api/waves/${wave.id}` },
      {
        path: `/api/waves/${wave.id}`,
        headers: { Authorization: 'Bearer not-a-token' }
      }
    ]);

    for (const answer of [anonymous, badToken]) {
      expect(answer.status).toBe(404);
      expect(JSON.parse(answer.text)).toEqual({
        error: `Wave ${wave.id} not found`
      });
    }
    expect(anonymous.headers.get('x-cache')).toBe('MISS');
    expect(badToken.headers.get('x-cache')).toBeNull();
    expect(groups).not.toHaveBeenCalled();
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('shares a public wave with anonymous readers: miss, then hit, then 304', async () => {
    const find = jest
      .spyOn(waveApiService, 'findWaveByIdOrThrow')
      .mockResolvedValue(PUBLIC_WAVE);

    const [miss, hit] = await get([
      { path: '/api/waves/w-public' },
      { path: '/api/waves/w-public' }
    ]);
    const [notModified] = await get([
      {
        path: '/api/waves/w-public',
        headers: { 'If-None-Match': miss.headers.get('etag')! }
      }
    ]);

    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith('w-public', [], expect.anything());
    expect([miss.status, hit.status, notModified.status]).toEqual([
      200, 200, 304
    ]);
    expect([
      miss.headers.get('x-cache'),
      hit.headers.get('x-cache'),
      notModified.headers.get('x-cache')
    ]).toEqual(['MISS', 'HIT', 'HIT']);
    expect(miss.text).toBe(JSON.stringify(PUBLIC_WAVE));
    expect(hit.text).toBe(miss.text);
    expect(hit.headers.get('etag')).toBe(miss.headers.get('etag'));
    expect(miss.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
  });

  it('reads past the shared cache when the request carries a token, valid or not', async () => {
    const find = jest
      .spyOn(waveApiService, 'findWaveByIdOrThrow')
      .mockResolvedValue(PUBLIC_WAVE);

    const [badToken] = await get([
      {
        path: '/api/waves/w-public',
        headers: { Authorization: 'Bearer not-a-token' }
      }
    ]);

    expect(badToken.status).toBe(200);
    expect(badToken.text).toBe(JSON.stringify(PUBLIC_WAVE));
    expect(badToken.headers.get('x-cache')).toBeNull();
    expect(find).toHaveBeenCalledWith('w-public', [], expect.anything());
    expect(redisGet).not.toHaveBeenCalled();
    expect(redisSetJson).not.toHaveBeenCalled();
  });

  it('reads with the signed-in profile groups and never shares the answer', async () => {
    jest.mocked(getAuthenticationContext).mockResolvedValueOnce(
      new AuthenticationContext({
        authenticatedWallet: '0xabc',
        authenticatedProfileId: 'profile-1',
        roleProfileId: null,
        activeProxyActions: []
      })
    );
    jest
      .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
      .mockResolvedValue(['viewers']);
    const find = jest
      .spyOn(waveApiService, 'findWaveByIdOrThrow')
      .mockResolvedValue(PUBLIC_WAVE);

    const [signedIn] = await get([
      {
        path: '/api/waves/w-public',
        headers: { Authorization: 'Bearer signed-in' }
      }
    ]);

    expect(signedIn.status).toBe(200);
    expect(find).toHaveBeenCalledWith(
      'w-public',
      ['viewers'],
      expect.anything()
    );
    expect(redisSetJson).not.toHaveBeenCalled();
  });
});
