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
import { membershipEligibilityUnavailable } from '@/api/community-members/eligibility-unavailable';
import { dropsService } from '@/api/drops/drops.api.service';
import { handleGetLatestDrops } from '@/api/drops/latest-drops.handlers';
import { ApiDrop } from '@/api/generated/models/ApiDrop';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { AuthenticationContext } from '@/auth-context';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  NotFoundException
} from '@/exceptions';
import express from 'express';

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

const drop = { id: 'drop-1', serial_no: 41 } as unknown as ApiDrop;

const noFilters = {
  group_id: null,
  serial_no_less_than: null,
  wave_id: null,
  curation_id: null,
  curation_name: null,
  author_id: null,
  include_replies: false,
  drop_type: null,
  ids: null,
  serial_nos: null,
  contains_media: false,
  public_only: false
};

function request(query: Record<string, string>) {
  return { query } as never;
}

describe('latest drops read', () => {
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

  // The profile page's request: author, replies, public only, paging, and a
  // context_profile key the route does not read.
  it("passes the profile page's filters and the request context", async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
      .mockResolvedValue('author-id');
    const find = jest
      .spyOn(dropsService, 'findLatestDrops')
      .mockResolvedValue([drop]);

    await expect(
      handleGetLatestDrops(
        request({
          limit: '20',
          author: 'punk6529',
          include_replies: 'true',
          public_only: 'true',
          serial_no_less_than: '100',
          context_profile: 'punk6529'
        })
      )
    ).resolves.toEqual([drop]);
    expect(find).toHaveBeenCalledWith(
      {
        ...noFilters,
        amount: 20,
        serial_no_less_than: 100,
        author_id: 'author-id',
        include_replies: true,
        public_only: true
      },
      { timer: undefined, authenticationContext: anonymous }
    );
  });

  it('parses ids, serial numbers, drop type and media the old way', async () => {
    const find = jest
      .spyOn(dropsService, 'findLatestDrops')
      .mockResolvedValue([]);

    await handleGetLatestDrops(
      request({
        ids: ' drop-1, ,drop-2 ',
        serial_nos: '41,42',
        drop_type: 'PARTICIPATORY',
        contains_media: 'true',
        wave_id: 'wave-1',
        group_id: 'group-1',
        curation_name: '  Best of  '
      })
    );
    expect(find).toHaveBeenCalledWith(
      {
        ...noFilters,
        amount: 10,
        ids: ['drop-1', 'drop-2'],
        serial_nos: [41, 42],
        drop_type: ApiDropType.Participatory,
        contains_media: true,
        wave_id: 'wave-1',
        group_id: 'group-1',
        curation_name: 'Best of'
      },
      expect.anything()
    );
  });

  // limit outside 0..20 falls back to 10; 0 stays 0, as before.
  it.each([
    { limit: undefined, amount: 10 },
    { limit: '5', amount: 5 },
    { limit: '50', amount: 10 },
    { limit: '-1', amount: 10 },
    { limit: '0', amount: 0 },
    { limit: 'abc', amount: 10 }
  ])('reads limit $limit as $amount', async ({ limit, amount }) => {
    const find = jest
      .spyOn(dropsService, 'findLatestDrops')
      .mockResolvedValue([]);

    await handleGetLatestDrops(request(limit === undefined ? {} : { limit }));
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({ amount }),
      expect.anything()
    );
  });

  it("reads with a signed-in caller's context", async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    const find = jest
      .spyOn(dropsService, 'findLatestDrops')
      .mockResolvedValue([]);

    await handleGetLatestDrops(request({}));
    expect(find).toHaveBeenCalledWith(expect.anything(), {
      timer: undefined,
      authenticationContext: signedIn
    });
  });

  // Request validation coerces a copy; the handler still sees "true" as text.
  it('serves the same URL through the generated router with the raw query', async () => {
    const find = jest
      .spyOn(dropsService, 'findLatestDrops')
      .mockResolvedValue([drop]);

    await expect(
      get(
        '/drops?limit=5&include_replies=true&public_only=true&contains_media=true'
      )
    ).resolves.toEqual({ status: 200, body: [drop] });
    expect(find).toHaveBeenCalledWith(
      {
        ...noFilters,
        amount: 5,
        include_replies: true,
        public_only: true,
        contains_media: true
      },
      expect.anything()
    );
  });

  // Outside the spec's 1..20, but request validation only logs (`off` and
  // `log` are its only modes), so the old fallback still decides.
  it.each([
    { limit: '50', amount: 10 },
    { limit: '0', amount: 0 }
  ])(
    'serves limit $limit through the generated router as $amount',
    async ({ limit, amount }) => {
      const find = jest
        .spyOn(dropsService, 'findLatestDrops')
        .mockResolvedValue([]);

      await expect(get(`/drops?limit=${limit}`)).resolves.toEqual({
        status: 200,
        body: []
      });
      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({ amount }),
        expect.anything()
      );
    }
  );

  it('answers 400 with the old message for serial numbers that are not valid', async () => {
    const find = jest.spyOn(dropsService, 'findLatestDrops');

    const response = await get('/drops?serial_nos=abc');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: '"serial_nos" must be a comma-separated list of positive integers'
    });
    expect(find).not.toHaveBeenCalled();
  });

  it('answers 404 for an author that names no identity', async () => {
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
      .mockRejectedValue(new NotFoundException('Identity nobody not found'));
    const find = jest.spyOn(dropsService, 'findLatestDrops');

    await expect(get('/drops?author=nobody')).resolves.toEqual({
      status: 404,
      body: { error: 'Identity nobody not found' }
    });
    expect(find).not.toHaveBeenCalled();
  });

  it('answers 503 to a signed-in caller when membership eligibility is temporarily unavailable', async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    jest
      .spyOn(dropsService, 'findLatestDrops')
      .mockRejectedValue(membershipEligibilityUnavailable('timeout'));

    const response = await get('/drops');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      error: 'Membership eligibility is temporarily unavailable'
    });
  });
});
