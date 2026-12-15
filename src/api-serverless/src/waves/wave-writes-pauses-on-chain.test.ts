import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { AuthenticationContext } from '@/auth-context';
import { ForbiddenException } from '@/exceptions';
import { Time, Timer } from '@/time';
import { WAVES_ON_CHAIN_CODE } from '@/waves-freeze/waves-freeze';
import { stubWavesScope } from '@/tests/fixtures/waves-scope.fixture';
import { waveApiService } from './wave.api.service';

jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getAuthenticationContext: jest.fn(),
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next()
}));

jest.mock('@/api/api-helpers', () => ({
  ...jest.requireActual('@/api/api-helpers'),
  giveReadReplicaTimeToCatchUp: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('./wave.api.service', () => ({
  ...jest.requireActual('./wave.api.service'),
  waveApiService: {
    updateWaveHub: jest.fn(),
    findWaveByIdOrThrow: jest.fn()
  }
}));

jest.mock('@/api/community-members/user-groups.service', () => ({
  ...jest.requireActual('@/api/community-members/user-groups.service'),
  userGroupsService: {
    getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
  }
}));

const NAMES = [
  'FEATURE_WAVES_ON_CHAIN',
  'WAVES_SWITCH_ON_AT',
  'WAVES_FREEZE_AT'
];
const SWITCH_ON = Date.UTC(2026, 10, 28);
const WAVE = { id: 'a wave as shown' };

/** The two legacy decision pause routes, for one wave. */
const PAUSES = [
  ['POST', (waveId: string) => `/waves/${waveId}/pauses`],
  ['DELETE', (waveId: string) => `/waves/${waveId}/pauses/1`]
] as const;

let server: Server;
let baseUrl: string;

async function call(method: string, path: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'POST' ? '{}' : undefined
  });
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).timer = new Timer(`${req.method} ${req.url}`);
    next();
  });
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe('legacy decision pause routes from the switch-on', () => {
  const original: Record<string, string | undefined> = {};
  let now: jest.SpyInstance;
  beforeAll(() => {
    for (const name of NAMES) original[name] = process.env[name];
  });
  beforeEach(() => {
    jest.clearAllMocks();
    for (const name of NAMES) delete process.env[name];
    process.env.WAVES_SWITCH_ON_AT = new Date(SWITCH_ON).toISOString();
    now = jest.spyOn(Time, 'currentMillis').mockReturnValue(SWITCH_ON + 1);
    stubWavesScope({ staying: ['staying-wave'] });
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId('admin'));
    jest.mocked(waveApiService.updateWaveHub).mockResolvedValue({} as any);
    jest
      .mocked(waveApiService.findWaveByIdOrThrow)
      .mockResolvedValue(WAVE as any);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => {
    for (const name of NAMES) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  });

  it.each(PAUSES)(
    'answers %s in a moved wave with 423 WAVES_ON_CHAIN, after the admin check',
    async (method, path) => {
      const answer = await call(method, path('moved-wave'));
      expect(answer.status).toBe(423);
      expect((answer.body as { code: string }).code).toBe(WAVES_ON_CHAIN_CODE);
      expect(waveApiService.updateWaveHub).toHaveBeenCalledWith(
        'moved-wave',
        {},
        expect.anything()
      );
      expect(waveApiService.findWaveByIdOrThrow).not.toHaveBeenCalled();
    }
  );

  it.each(PAUSES)(
    'keeps the admin check first for %s',
    async (method, path) => {
      jest
        .mocked(waveApiService.updateWaveHub)
        .mockRejectedValue(
          new ForbiddenException('Only wave administrators can edit a wave')
        );
      await expect(call(method, path('moved-wave'))).resolves.toEqual({
        status: 403,
        body: { error: 'Only wave administrators can edit a wave' }
      });
    }
  );

  it.each(PAUSES)(
    'answers %s with 200 and the wave as before in a staying wave, and before the switch-on',
    async (method, path) => {
      await expect(call(method, path('staying-wave'))).resolves.toEqual({
        status: 200,
        body: WAVE
      });
      now.mockReturnValue(SWITCH_ON - 1);
      await expect(call(method, path('moved-wave'))).resolves.toEqual({
        status: 200,
        body: WAVE
      });
    }
  );
});
