import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import { Timer } from '@/time';

jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getWalletOrThrow: () => '0xwallet',
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next()
}));
jest.mock('@/api/identities/identity.fetcher', () => ({
  identityFetcher: { getProfileIdByIdentityKey: jest.fn() }
}));
jest.mock('@/api/proxies/proxy.api.service', () => ({
  profileProxyApiService: {
    createProfileProxy: jest.fn(),
    getProfileProxyByIdOrThrow: jest.fn(),
    createProfileProxyAction: jest.fn(),
    changeProfileProxyActionStatus: jest.fn(),
    updateProfileProxyAction: jest.fn()
  }
}));

const profileId = jest.mocked(identityFetcher.getProfileIdByIdentityKey);
const service = jest.mocked(profileProxyApiService);
const ACTION = { id: 'action-1', proxy_id: 'proxy-1', is_active: true };

let server: Server;
let baseUrl: string;

async function call(method: string, path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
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

beforeEach(() => {
  jest.clearAllMocks();
  profileId.mockResolvedValue('grantor');
  service.getProfileProxyByIdOrThrow.mockResolvedValue({
    id: 'proxy-1',
    created_by: { id: 'grantor' }
  } as any);
  service.createProfileProxyAction.mockResolvedValue(ACTION as any);
  service.changeProfileProxyActionStatus.mockResolvedValue(ACTION as any);
  service.updateProfileProxyAction.mockResolvedValue(ACTION as any);
});

describe('POST /proxies', () => {
  it('creates the proxy for the caller with 200', async () => {
    service.createProfileProxy.mockResolvedValue({ id: 'proxy-1' } as any);
    await expect(
      call('POST', '/proxies', { target_id: 'target' })
    ).resolves.toEqual({ status: 200, body: { id: 'proxy-1' } });
    expect(service.createProfileProxy).toHaveBeenCalledWith({
      params: { target_id: 'target' },
      grantorProfileId: 'grantor'
    });
  });

  it('checks the body before the profile', async () => {
    profileId.mockResolvedValue(null);
    expect((await call('POST', '/proxies', {})).status).toBe(400);
    expect(profileId).not.toHaveBeenCalled();
  });

  it('answers a caller without a profile with 400', async () => {
    profileId.mockResolvedValue(null);
    await expect(
      call('POST', '/proxies', { target_id: 'target' })
    ).resolves.toEqual({
      status: 400,
      body: {
        error: 'You need to create a profile before you can manage a proxy'
      }
    });
    expect(service.createProfileProxy).not.toHaveBeenCalled();
  });
});

describe('POST /proxies/:proxyId/actions', () => {
  const READ_WAVE = { action_type: 'READ_WAVE', end_time: null };

  it('adds the action to the proxy the caller created with 200', async () => {
    await expect(
      call('POST', '/proxies/proxy-1/actions', READ_WAVE)
    ).resolves.toEqual({ status: 200, body: ACTION });
    expect(service.getProfileProxyByIdOrThrow).toHaveBeenCalledWith({
      proxy_id: 'proxy-1'
    });
    expect(service.createProfileProxyAction).toHaveBeenCalledWith({
      proxy: expect.objectContaining({ id: 'proxy-1' }),
      action: READ_WAVE
    });
  });

  it.each([
    [
      'a caller without a profile',
      () => profileId.mockResolvedValue(null),
      READ_WAVE,
      'You need to create a profile before you can create a proxy'
    ],
    [
      'a caller who did not create the proxy',
      () => profileId.mockResolvedValue('someone-else'),
      READ_WAVE,
      'You are not the creator of this proxy'
    ],
    ['a missing action type', () => undefined, {}, 'Action type is required']
  ])('answers %s with 400', async (_case, arrange, body, error) => {
    arrange();
    await expect(
      call('POST', '/proxies/proxy-1/actions', body)
    ).resolves.toEqual({ status: 400, body: { error } });
    expect(service.createProfileProxyAction).not.toHaveBeenCalled();
  });

  it('answers an unknown action type with 500, as the old route did', async () => {
    // assertUnreachable throws before the 400 the switch's default names.
    expect(
      (await call('POST', '/proxies/proxy-1/actions', { action_type: 'NOPE' }))
        .status
    ).toBe(500);
    expect(service.createProfileProxyAction).not.toHaveBeenCalled();
  });
});

describe('POST /proxies/:proxyId/actions/:actionId/acceptance', () => {
  const PATH = '/proxies/proxy-1/actions/action-1/acceptance';

  it('changes the action status with 200', async () => {
    await expect(call('POST', PATH, { action: 'ACCEPT' })).resolves.toEqual({
      status: 200,
      body: ACTION
    });
    expect(service.changeProfileProxyActionStatus).toHaveBeenCalledWith({
      proxy_id: 'proxy-1',
      action_id: 'action-1',
      acceptance_type: 'ACCEPT',
      profile_id: 'grantor'
    });
  });

  it('answers a caller without a profile, then a bad action, with 400', async () => {
    profileId.mockResolvedValueOnce(null);
    expect((await call('POST', PATH, { action: 'ACCEPT' })).body).toEqual({
      error: 'You need to create a profile before you can manage a proxy'
    });
    expect((await call('POST', PATH, { action: 'MAYBE' })).status).toBe(400);
    expect(service.changeProfileProxyActionStatus).not.toHaveBeenCalled();
  });
});

describe('PUT /proxies/:proxyId/actions/:actionId', () => {
  const PATH = '/proxies/proxy-1/actions/action-1';

  it.each([0, 1, 250])('accepts the credit amount %s', async (amount) => {
    await expect(call('PUT', PATH, { credit_amount: amount })).resolves.toEqual(
      { status: 200, body: ACTION }
    );
    expect(service.updateProfileProxyAction).toHaveBeenCalledWith({
      proxy_id: 'proxy-1',
      action_id: 'action-1',
      credit_amount: amount,
      end_time: undefined,
      profile_id: 'grantor'
    });
  });

  it.each([-1, 1.5, -0.5])(
    'requires a non-negative integer credit amount, not %s',
    async (amount) => {
      expect((await call('PUT', PATH, { credit_amount: amount })).status).toBe(
        400
      );
      expect(service.updateProfileProxyAction).not.toHaveBeenCalled();
    }
  );

  it('answers a caller without a profile with 400', async () => {
    profileId.mockResolvedValue(null);
    expect((await call('PUT', PATH, { credit_amount: 1 })).status).toBe(400);
    expect(service.updateProfileProxyAction).not.toHaveBeenCalled();
  });
});
