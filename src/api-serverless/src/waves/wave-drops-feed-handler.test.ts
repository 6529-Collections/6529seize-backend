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
import { ApiDropSearchStrategy } from '@/api/generated/models/ApiDropSearchStrategy';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { ApiWaveCreditScope } from '@/api/generated/models/ApiWaveCreditScope';
import { ApiWaveCreditType } from '@/api/generated/models/ApiWaveCreditType';
import { ApiWaveDropsFeed } from '@/api/generated/models/ApiWaveDropsFeed';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { handleGetDropsOfWave } from '@/api/waves/wave-drops-feed.handler';
import { AuthenticationContext } from '@/auth-context';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  NotFoundException
} from '@/exceptions';
import express from 'express';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

failOnResponseMismatches();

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

const feed: ApiWaveDropsFeed = {
  wave: {
    id: 'wave-1',
    chain_id: null,
    name: 'Example wave',
    picture: null,
    description_drop_id: 'description-drop-1',
    last_drop_time: 1_700_000_000_000,
    submission_type: null,
    authenticated_user_eligible_to_vote: false,
    authenticated_user_eligible_to_participate: false,
    authenticated_user_eligible_to_chat: false,
    authenticated_user_admin: false,
    visibility_group_id: null,
    participation_group_id: null,
    chat_group_id: null,
    voting_group_id: null,
    admin_group_id: null,
    voting_period_start: null,
    voting_period_end: null,
    voting_credit_type: ApiWaveCreditType.Tdh,
    voting_credit_scope: ApiWaveCreditScope.Wave,
    voting_credit_nfts: null,
    admin_drop_deletion_enabled: false,
    forbid_negative_votes: false,
    pinned: false,
    identity_wave: false,
    stays_on_site: false
  },
  drops: []
};

const defaults = {
  wave_id: 'wave-1',
  drop_id: null,
  amount: 50,
  serial_no_limit: null,
  search_strategy: ApiDropSearchStrategy.Older,
  drop_type: null,
  curation_id: null
};

function request(query: Record<string, string>, id = 'wave-1') {
  return { params: { id }, query } as never;
}

describe('wave drops feed read', () => {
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

  it('reads the wave with the old defaults and the request context', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await expect(handleGetDropsOfWave(request({}))).resolves.toBe(feed);
    expect(find).toHaveBeenCalledWith(defaults, {
      timer: undefined,
      authenticationContext: anonymous
    });
  });

  // The legacy DM export's request.
  it('pages older drops below serial_no_less_than', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await handleGetDropsOfWave(
      request({ limit: '50', serial_no_less_than: '100' })
    );
    expect(find).toHaveBeenCalledWith(
      { ...defaults, amount: 50, serial_no_limit: 100 },
      expect.anything()
    );
  });

  it.each([
    {
      query: { serial_no_limit: '9', search_strategy: 'FIND_NEWER' },
      serial_no_limit: 9,
      search_strategy: ApiDropSearchStrategy.Newer
    },
    {
      query: { serial_no_limit: '9', search_strategy: 'FIND_BOTH' },
      serial_no_limit: 9,
      search_strategy: ApiDropSearchStrategy.Both
    },
    {
      query: { serial_no_limit: '9', search_strategy: 'sideways' },
      serial_no_limit: 9,
      search_strategy: ApiDropSearchStrategy.Older
    },
    {
      query: {
        serial_no_less_than: '5',
        serial_no_limit: '9',
        search_strategy: 'FIND_NEWER'
      },
      serial_no_limit: 5,
      search_strategy: ApiDropSearchStrategy.Older
    }
  ])(
    'reads $query as limit $serial_no_limit, $search_strategy',
    async ({ query, serial_no_limit, search_strategy }) => {
      const find = jest
        .spyOn(dropsService, 'findWaveDropsFeed')
        .mockResolvedValue(feed);

      await handleGetDropsOfWave(request(query as Record<string, string>));
      expect(find).toHaveBeenCalledWith(
        { ...defaults, serial_no_limit, search_strategy },
        expect.anything()
      );
    }
  );

  // Missing, 200 and above, and below 1 all fall back to 50.
  it.each([
    { limit: '20', amount: 20 },
    { limit: '199', amount: 199 },
    { limit: '200', amount: 50 },
    { limit: '500', amount: 50 },
    { limit: '0', amount: 50 },
    { limit: '-1', amount: 50 },
    { limit: 'abc', amount: 50 }
  ])('reads limit $limit as $amount', async ({ limit, amount }) => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await handleGetDropsOfWave(request({ limit }));
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({ amount }),
      expect.anything()
    );
  });

  it('passes the reply thread, drop type and curation filters', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await handleGetDropsOfWave(
      request({
        drop_id: 'drop-1',
        drop_type: 'WINNER',
        curation_id: 'curation-1'
      })
    );
    expect(find).toHaveBeenCalledWith(
      {
        ...defaults,
        drop_id: 'drop-1',
        drop_type: ApiDropType.Winner,
        curation_id: 'curation-1'
      },
      expect.anything()
    );
  });

  it('drops a drop type it does not know', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await handleGetDropsOfWave(request({ drop_type: 'POLL' }));
    expect(find).toHaveBeenCalledWith(defaults, expect.anything());
  });

  it("reads with a signed-in caller's context", async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await handleGetDropsOfWave(request({}));
    expect(find).toHaveBeenCalledWith(defaults, {
      timer: undefined,
      authenticationContext: signedIn
    });
  });

  // Request validation coerces a copy and only logs, so a limit outside the
  // spec's 1..200 still reaches the old fallback.
  it('serves the same URL through the generated router with the raw query', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await expect(
      get('/waves/wave-1/drops?limit=500&serial_no_less_than=100')
    ).resolves.toEqual({ status: 200, body: feed });
    expect(find).toHaveBeenCalledWith(
      { ...defaults, serial_no_limit: 100 },
      expect.anything()
    );
  });

  it('refuses a repeated search_strategy with 400 instead of failing', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await expect(
      get(
        '/waves/wave-1/drops?search_strategy=FIND_OLDER&search_strategy=FIND_NEWER'
      )
    ).resolves.toEqual({
      status: 400,
      body: { error: 'search_strategy must be a single value' }
    });
    expect(find).not.toHaveBeenCalled();
  });

  it('still ignores a repeated search_strategy when serial_no_less_than is set', async () => {
    const find = jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockResolvedValue(feed);

    await expect(
      get(
        '/waves/wave-1/drops?serial_no_less_than=9&search_strategy=FIND_OLDER&search_strategy=FIND_NEWER'
      )
    ).resolves.toEqual({ status: 200, body: feed });
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        serial_no_limit: 9,
        search_strategy: ApiDropSearchStrategy.Older
      }),
      expect.anything()
    );
  });

  it('answers 404 with the old message for a wave that is not visible', async () => {
    jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockRejectedValue(new NotFoundException('Wave no-such-wave not found'));

    await expect(get('/waves/no-such-wave/drops')).resolves.toEqual({
      status: 404,
      body: { error: 'Wave no-such-wave not found' }
    });
  });

  it('answers 503 to a signed-in caller when membership eligibility is temporarily unavailable', async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    jest
      .spyOn(dropsService, 'findWaveDropsFeed')
      .mockRejectedValue(membershipEligibilityUnavailable('timeout'));

    const response = await get('/waves/wave-1/drops');
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      error: 'Membership eligibility is temporarily unavailable'
    });
  });
});
