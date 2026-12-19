import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';

const mockAuthenticationContext = jest.fn();
const mockProfileIdOfWallet = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: mockAuthenticationContext,
  getAuthenticatedProfileIdOrNull: mockProfileIdOfWallet,
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  // A signed-in wallet passes, with or without a profile.
  needsAuthenticatedUser:
    () => async (_req: Request, res: Response, next: NextFunction) => {
      const auth = await mockAuthenticationContext();
      if (
        auth.authenticatedWallet === null &&
        !auth.isUserFullyAuthenticated()
      ) {
        res.status(401).send({ error: 'Authentication required' });
        return;
      }
      next();
    }
}));
import type { MentionAlias } from '@/mention-aliases/mention-aliases.db';
import { mentionAliasesService } from '@/mention-aliases/mention-aliases.service';

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const anonymous = AuthenticationContext.notAuthenticated();
const member = AuthenticationContext.fromProfileId('member');
const proxy = new AuthenticationContext({
  authenticatedWallet: '0xproxy',
  authenticatedProfileId: 'proxy-profile',
  roleProfileId: 'grantor-profile',
  activeProxyActions: Object.values(ProfileProxyActionType).map(
    (type, index) => ({
      id: `action-${index}`,
      type,
      credit_amount: null,
      credit_spent: null
    })
  )
});
const noProfile = new AuthenticationContext({
  authenticatedWallet: '0xnoprofile',
  authenticatedProfileId: null,
  roleProfileId: null,
  activeProxyActions: []
});

const validationEnv = {
  OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
  OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
};
beforeAll(() => {
  process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
});
afterAll(() => {
  for (const [name, value] of Object.entries(validationEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(() => {
  jest.clearAllMocks();
  mockAuthenticationContext.mockResolvedValue(member);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /mention-aliases on the generated router', () => {
  it('refuses without sign-in', async () => {
    mockAuthenticationContext.mockResolvedValue(anonymous);

    await expect(get('/mention-aliases')).resolves.toEqual({
      status: 401,
      body: { error: 'Authentication required' }
    });
  });

  it.each([
    [noProfile, 'A profile is required.'],
    [proxy, 'Mention shortcuts are unavailable while acting as a proxy.']
  ])('refuses %#', async (context, error) => {
    mockAuthenticationContext.mockResolvedValue(context);
    const list = jest.spyOn(mentionAliasesService, 'list');

    await expect(get('/mention-aliases')).resolves.toEqual({
      status: 403,
      body: { error }
    });
    expect(list).not.toHaveBeenCalled();
  });

  it('lists the caller shortcuts in the API shape', async () => {
    const alias: MentionAlias = {
      id: '00000000-0000-4000-8000-0000000000a1',
      alias: 'crew',
      members: [{ profile_id: 'p1', handle: 'example_member', pfp: null }]
    };
    const list = jest
      .spyOn(mentionAliasesService, 'list')
      .mockResolvedValue([
        { ...alias, owner_profile_id: 'member' } as MentionAlias
      ]);

    await expect(get('/mention-aliases')).resolves.toEqual({
      status: 200,
      body: [alias]
    });
    expect(list).toHaveBeenCalledWith('member');
  });
});
