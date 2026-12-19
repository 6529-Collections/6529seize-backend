import { Server } from 'node:http';
import { NextFunction, Request, Response } from 'express';

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

import { getAuthenticationContext } from '@/api/auth/auth';
import { handleGetIdentityGroupIdentities } from '@/api/community-members/user-groups.handlers';
import { membershipEligibilityUnavailable } from '@/api/community-members/eligibility-unavailable';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { ApiGroupFull } from '@/api/generated/models/ApiGroupFull';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { AuthenticationContext } from '@/auth-context';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  NotFoundException
} from '@/exceptions';
import express from 'express';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

const anonymous = AuthenticationContext.notAuthenticated();

function createTestApp() {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  return app;
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const app = createTestApp();
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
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

const group = {
  id: 'group-1',
  group: {
    identity_group_id: 'included-1',
    excluded_identity_group_id: 'excluded-1'
  }
} as unknown as ApiGroupFull;

const addresses = ['0x1111111111111111111111111111111111111111'];

describe('identity group identities read', () => {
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
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(['included-1', 'excluded-1'])(
    "reads the addresses of the group's %s list",
    async (identityGroupId) => {
      const getGroup = jest
        .spyOn(userGroupsService, 'getByIdOrThrow')
        .mockResolvedValue(group);
      const find = jest
        .spyOn(userGroupsService, 'findUserGroupsIdentityGroupIdentities')
        .mockResolvedValue(addresses);

      await expect(
        handleGetIdentityGroupIdentities({
          params: { id: 'group-1', identity_group_id: identityGroupId },
          query: {}
        } as never)
      ).resolves.toEqual(addresses);
      expect(getGroup).toHaveBeenCalledWith('group-1', {
        timer: undefined,
        authenticationContext: anonymous
      });
      expect(find).toHaveBeenCalledWith(identityGroupId);
    }
  );

  // A private group is found only for its creator or an eligible member,
  // so the caller's context goes to the group lookup.
  it("looks the group up with a signed-in caller's context", async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    const getGroup = jest
      .spyOn(userGroupsService, 'getByIdOrThrow')
      .mockResolvedValue(group);
    jest
      .spyOn(userGroupsService, 'findUserGroupsIdentityGroupIdentities')
      .mockResolvedValue(addresses);

    await handleGetIdentityGroupIdentities({
      params: { id: 'group-1', identity_group_id: 'included-1' },
      query: {}
    } as never);
    expect(getGroup).toHaveBeenCalledWith('group-1', {
      timer: undefined,
      authenticationContext: signedIn
    });
  });

  it("refuses a list that is not one of the group's, without reading it", async () => {
    jest.spyOn(userGroupsService, 'getByIdOrThrow').mockResolvedValue(group);
    const find = jest.spyOn(
      userGroupsService,
      'findUserGroupsIdentityGroupIdentities'
    );

    await expect(
      get('/groups/group-1/identity_groups/other-list')
    ).resolves.toEqual({
      status: 404,
      body: { error: 'Group does not have identity group with id other-list' }
    });
    expect(find).not.toHaveBeenCalled();
  });

  // The generated router names the group parameter id; the URL is unchanged.
  it('serves the same URL through the generated router', async () => {
    const getGroup = jest
      .spyOn(userGroupsService, 'getByIdOrThrow')
      .mockResolvedValue(group);
    jest
      .spyOn(userGroupsService, 'findUserGroupsIdentityGroupIdentities')
      .mockResolvedValue(addresses);

    await expect(
      get('/groups/group-1/identity_groups/included-1')
    ).resolves.toEqual({ status: 200, body: addresses });
    expect(getGroup).toHaveBeenCalledWith('group-1', expect.anything());
  });

  it('answers 404 with the old message for a group the caller cannot read', async () => {
    jest
      .spyOn(userGroupsService, 'getByIdOrThrow')
      .mockRejectedValue(
        new NotFoundException('Group with id group-9 not found')
      );

    await expect(
      get('/groups/group-9/identity_groups/included-1')
    ).resolves.toEqual({
      status: 404,
      body: { error: 'Group with id group-9 not found' }
    });
  });

  // Eligibility is read only for a signed-in caller; the spec declares the 503.
  it('answers 503 to a signed-in caller when membership eligibility is temporarily unavailable', async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    const read = jest
      .spyOn(userGroupsService, 'getByIdOrThrow')
      .mockRejectedValue(membershipEligibilityUnavailable('timeout'));

    const response = await get('/groups/group-1/identity_groups/included-1');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      error: 'Membership eligibility is temporarily unavailable'
    });
    expect(read).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ authenticationContext: signedIn })
    );
  });
});
