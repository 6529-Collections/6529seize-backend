import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { MODERATION_DEVELOPER_GROUP_ID } from '@/content-moderation/moderation-developer-access';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';

const mockAuthenticationContext = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: mockAuthenticationContext,
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  needsAuthenticatedUser:
    () => async (_req: Request, res: Response, next: NextFunction) => {
      // A signed-in wallet passes, with or without a profile.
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

type Answer = {
  status: number;
  cacheControl: string | null;
  body: unknown;
};

async function get(path: string): Promise<Answer> {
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
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: await response.json()
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const anonymous = AuthenticationContext.notAuthenticated();
const member = AuthenticationContext.fromProfileId('member');
const moderator = AuthenticationContext.fromProfileId('dev');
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

const PRIVATE = 'private, no-store';
const READS = [
  '/content-moderation/blocked-profiles',
  '/content-moderation/moderator-access',
  '/content-moderation/reports/mine',
  '/content-moderation/reports',
  '/content-moderation/profiles/suspended'
];

describe('content moderation reads on the generated router', () => {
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
    mockAuthenticationContext.mockResolvedValue(member);
    jest
      .spyOn(userGroupsService, 'getGroupsUserIsEligibleForByIds')
      .mockImplementation(async (profileId) =>
        profileId === 'dev' ? [MODERATION_DEVELOPER_GROUP_ID] : []
      );
  });
  afterEach(() => jest.restoreAllMocks());

  // The hand-wired router set it for every route before authentication.
  it.each(READS)('refuses %s without sign-in, still private', async (path) => {
    mockAuthenticationContext.mockResolvedValue(anonymous);

    await expect(get(path)).resolves.toEqual({
      status: 401,
      cacheControl: PRIVATE,
      body: { error: 'Authentication required' }
    });
  });

  it.each(READS)('refuses %s through a proxy', async (path) => {
    mockAuthenticationContext.mockResolvedValue(proxy);

    await expect(get(path)).resolves.toEqual({
      status: 403,
      cacheControl: PRIVATE,
      body: {
        error: 'Content moderation actions cannot be performed through a proxy'
      }
    });
  });

  it.each(READS)('refuses %s without a profile', async (path) => {
    mockAuthenticationContext.mockResolvedValue(noProfile);

    await expect(get(path)).resolves.toEqual({
      status: 403,
      cacheControl: PRIVATE,
      body: { error: 'Please create a profile first' }
    });
  });

  it('lists the caller blocks, private', async () => {
    const list = jest
      .spyOn(contentModerationDb, 'listBlockedProfiles')
      .mockResolvedValue([]);

    await expect(get('/content-moderation/blocked-profiles')).resolves.toEqual({
      status: 200,
      cacheControl: PRIVATE,
      body: []
    });
    expect(list).toHaveBeenCalledWith('member');
  });

  it('answers moderator access for a member without counting', async () => {
    const counts = jest.spyOn(contentModerationDb, 'getModerationCounts');

    await expect(get('/content-moderation/moderator-access')).resolves.toEqual({
      status: 200,
      cacheControl: PRIVATE,
      body: {
        moderator: false,
        needs_review_count: 0,
        has_open_reports: false,
        open_report_count: 0,
        resolved_report_count: 0,
        suspended_profile_count: 0
      }
    });
    expect(counts).not.toHaveBeenCalled();
  });

  it('lists the caller reports with the limit and cursor', async () => {
    const reports = jest
      .spyOn(contentModerationDb, 'getReportsForProfile')
      .mockResolvedValue([]);

    await expect(
      get('/content-moderation/reports/mine?limit=5&before=%20c1%20')
    ).resolves.toMatchObject({ status: 200, body: [] });
    expect(reports).toHaveBeenCalledWith(
      'member',
      { limit: 5, before: 'c1' },
      undefined
    );
  });

  it.each([
    '/content-moderation/reports/mine',
    '/content-moderation/reports',
    '/content-moderation/profiles/suspended'
  ])('refuses %s with a limit over 100', async (path) => {
    mockAuthenticationContext.mockResolvedValue(moderator);

    await expect(get(`${path}?limit=101`)).resolves.toEqual({
      status: 400,
      cacheControl: PRIVATE,
      body: { error: 'Limit must be between 1 and 100' }
    });
  });

  it.each([
    '/content-moderation/reports',
    '/content-moderation/profiles/suspended'
  ])('refuses %s to a member who is not a moderator', async (path) => {
    const queue = jest.spyOn(contentModerationDb, 'getModerationQueue');
    const suspended = jest.spyOn(contentModerationDb, 'getSuspendedProfiles');

    await expect(get(path)).resolves.toEqual({
      status: 403,
      cacheControl: PRIVATE,
      body: { error: 'Moderator access is required' }
    });
    expect(queue).not.toHaveBeenCalled();
    expect(suspended).not.toHaveBeenCalled();
  });

  it.each([
    ['view=closed', 'View must be OPEN or RESOLVED'],
    ['case_id=abc', 'Invalid review case']
  ])('refuses the queue with %s', async (query, error) => {
    mockAuthenticationContext.mockResolvedValue(moderator);

    await expect(get(`/content-moderation/reports?${query}`)).resolves.toEqual({
      status: 400,
      cacheControl: PRIVATE,
      body: { error }
    });
  });

  // The spec lists OPEN and RESOLVED; the route has always read the view
  // case-insensitively.
  it('reads a lowercase view for a moderator', async () => {
    mockAuthenticationContext.mockResolvedValue(moderator);
    const queue = jest
      .spyOn(contentModerationDb, 'getModerationQueue')
      .mockResolvedValue([]);
    jest.spyOn(contentModerationDb, 'getPresentations').mockResolvedValue({});
    jest
      .spyOn(contentModerationDb, 'getAuditHistoryForDrops')
      .mockResolvedValue({});

    await expect(
      get('/content-moderation/reports?view=resolved')
    ).resolves.toEqual({ status: 200, cacheControl: PRIVATE, body: [] });
    expect(queue).toHaveBeenCalledWith(
      { limit: 50, before: undefined, view: 'RESOLVED' },
      undefined
    );
  });

  it('lists suspended profiles for a moderator', async () => {
    mockAuthenticationContext.mockResolvedValue(moderator);
    const suspended = jest
      .spyOn(contentModerationDb, 'getSuspendedProfiles')
      .mockResolvedValue([]);

    await expect(
      get('/content-moderation/profiles/suspended')
    ).resolves.toEqual({ status: 200, cacheControl: PRIVATE, body: [] });
    expect(suspended).toHaveBeenCalledWith(
      { limit: 50, before: undefined },
      undefined
    );
  });
});
