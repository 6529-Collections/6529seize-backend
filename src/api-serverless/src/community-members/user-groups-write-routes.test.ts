import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import { toNewUserGroupInput } from '@/api/community-members/new-user-group-input';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { Timer } from '@/time';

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
jest.mock('@/api/community-members/user-groups.service', () => ({
  ...jest.requireActual('@/api/community-members/user-groups.service'),
  userGroupsService: {
    changeVisibility: jest.fn(),
    save: jest.fn()
  }
}));
jest.mock('@/api/community-members/new-user-group-input', () => ({
  toNewUserGroupInput: jest.fn()
}));
jest.mock('@/api/waves/wave.api.service', () => ({
  ...jest.requireActual('@/api/waves/wave.api.service'),
  waveApiService: {
    assertGroupReplacementPreservesWaveViewAccess: jest.fn()
  }
}));

const authContext = jest.mocked(getAuthenticationContext);
const GROUP = {
  name: 'A group',
  group: {
    tdh: { min: null, max: null },
    rep: {
      min: null,
      max: null,
      direction: null,
      user_identity: null,
      category: null
    },
    cic: { min: null, max: null, direction: null, user_identity: null },
    level: { min: null, max: null },
    owns_nfts: [],
    identity_addresses: null,
    excluded_identity_addresses: null
  },
  is_private: false
};

let server: Server;
let baseUrl: string;

function proxyContext(actions: ProfileProxyActionType[]) {
  return new AuthenticationContext({
    authenticatedWallet: '0xproxy',
    authenticatedProfileId: 'proxy-profile',
    roleProfileId: 'grantor-profile',
    activeProxyActions: actions.map((type, index) => ({
      id: `action-${index}`,
      type,
      credit_amount: null,
      credit_spent: null
    }))
  });
}

async function post(path: string, body: unknown, headers = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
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
  authContext.mockResolvedValue(AuthenticationContext.fromProfileId('member'));
});

describe('POST /groups/:id/visible', () => {
  const VISIBLE = { visible: true, old_version_id: null };

  it('lets a direct session change visibility with 200', async () => {
    jest
      .mocked(userGroupsService.changeVisibility)
      .mockResolvedValue({ id: 'group-1' } as any);

    await expect(
      post('/groups/group-1/visible', VISIBLE, { 'Idempotency-Key': 'key-1' })
    ).resolves.toEqual({ status: 200, body: { id: 'group-1' } });
    expect(userGroupsService.changeVisibility).toHaveBeenCalledWith(
      {
        visible: true,
        group_id: 'group-1',
        old_version_id: null,
        profile_id: 'member',
        idempotencyKey: 'key-1'
      },
      expect.anything(),
      expect.any(Function)
    );
  });

  it.each([
    [
      'a caller without a profile',
      AuthenticationContext.notAuthenticated(),
      'Please create a profile first.'
    ],
    [
      'a proxy session even with every proxy action',
      proxyContext(Object.values(ProfileProxyActionType)),
      'Proxies cannot change group visibility'
    ]
  ])('refuses %s with 403', async (_case, context, error) => {
    authContext.mockResolvedValue(context);
    await expect(post('/groups/group-1/visible', VISIBLE)).resolves.toEqual({
      status: 403,
      body: { error }
    });
    expect(userGroupsService.changeVisibility).not.toHaveBeenCalled();
  });

  it('answers a body without visible with 400', async () => {
    expect((await post('/groups/group-1/visible', {})).status).toBe(400);
    expect(userGroupsService.changeVisibility).not.toHaveBeenCalled();
  });
});

describe('POST /groups', () => {
  it('saves the group for the caller with 200', async () => {
    jest.mocked(toNewUserGroupInput).mockResolvedValue({ name: 'A' } as any);
    jest.mocked(userGroupsService.save).mockResolvedValue({ id: 'g' } as any);

    await expect(post('/groups', GROUP)).resolves.toEqual({
      status: 200,
      body: { id: 'g' }
    });
    expect(userGroupsService.save).toHaveBeenCalledWith(
      { name: 'A' },
      'member',
      expect.anything()
    );
  });

  it.each([
    [
      'a caller without a profile',
      AuthenticationContext.notAuthenticated(),
      'Please create a profile first.'
    ],
    [
      'a proxy session even with every proxy action',
      proxyContext(Object.values(ProfileProxyActionType)),
      'Proxies cannot create groups'
    ]
  ])('refuses %s with 403', async (_case, context, error) => {
    authContext.mockResolvedValue(context);
    await expect(post('/groups', {})).resolves.toEqual({
      status: 403,
      body: { error }
    });
    expect(userGroupsService.save).not.toHaveBeenCalled();
  });

  it('answers an invalid group with 400', async () => {
    expect((await post('/groups', { ...GROUP, name: '\u0000' })).status).toBe(
      400
    );
    expect(userGroupsService.save).not.toHaveBeenCalled();
  });
});
