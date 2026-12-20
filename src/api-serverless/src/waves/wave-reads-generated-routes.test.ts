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
jest.mock('@/api/waves/wave-access.helpers', () => ({
  ...jest.requireActual('@/api/waves/wave-access.helpers'),
  assertWaveAndParentVisibleOrThrow: jest.fn(),
  getGroupsUserIsEligibleForReadContext: jest.fn()
}));

import { getAuthenticationContext } from '@/api/auth/auth';
import { dropsService } from '@/api/drops/drops.api.service';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import {
  assertWaveAndParentVisibleOrThrow,
  getGroupsUserIsEligibleForReadContext
} from '@/api/waves/wave-access.helpers';
import { waveApiService } from '@/api/waves/wave.api.service';
import { waveDecisionsApiService } from '@/api/waves/wave-decisions-api.service';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { AuthenticationContext } from '@/auth-context';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import { ratingsDb } from '@/rates/ratings.db';
import express from 'express';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const guard = failOnResponseMismatches();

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

async function get(
  path: string,
  checkHeaders?: (headers: Headers) => void
): Promise<{ status: number; body: unknown }> {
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
    const body = await response.json();
    checkHeaders?.(response.headers);
    return { status: response.status, body };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// The same requests through the generated router, with request and
// response validation in `log` mode, as production runs them.
describe('wave reads on the generated router', () => {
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
    jest.mocked(getGroupsUserIsEligibleForReadContext).mockResolvedValue([]);
    jest
      .mocked(assertWaveAndParentVisibleOrThrow)
      .mockImplementation(async ({ wave }) => wave as never);
    jest
      .spyOn(wavesApiDb, 'findWaveById')
      .mockResolvedValue({ id: 'wave-1' } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('does not cache provisional Wave REP routes even on a fallback', async () => {
    const result = await get('/waves/wave-1/rep/rating', (headers) => {
      expect(headers.get('cache-control')).toBe('private, no-store');
    });
    expect(result).toEqual({ status: 200, body: { rating: 0 } });
  });

  it('serves an order_by the spec does not list but the route accepts', async () => {
    const page = { page: 1, next: false, count: 0, data: [] };
    const ratings = jest
      .spyOn(ratingsDb, 'getRatingsByRatersForMatter')
      .mockResolvedValue(page as never);

    await expect(
      get('/waves/wave-1/rep/ratings/by-rater?order_by=tdh')
    ).resolves.toEqual({ status: 200, body: page });
    expect(ratings).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'wave-1', order_by: 'tdh' })
    );
  });

  it('reads the wave and outcome from the renamed path parameters', async () => {
    const distribution = jest
      .spyOn(waveDecisionsApiService, 'getOutcomeDistribution')
      .mockResolvedValue({ page: 3, count: 0, data: [], next: false });

    const response = await get('/waves/wave-1/outcomes/2/distribution?page=3');
    expect(response.status).toBe(200);
    expect(distribution).toHaveBeenCalledWith(
      expect.objectContaining({ wave_id: 'wave-1', outcome_index: 2, page: 3 }),
      expect.anything()
    );
  });

  it('answers 400 with the old message for outcome 0', async () => {
    const distribution = jest.spyOn(
      waveDecisionsApiService,
      'getOutcomeDistribution'
    );

    await expect(get('/waves/wave-1/outcomes/0/distribution')).resolves.toEqual(
      {
        status: 400,
        body: { error: '"outcome_index" must be greater than or equal to 1' }
      }
    );
    expect(distribution).not.toHaveBeenCalled();
  });

  it('searches the wave named in the renamed path parameter', async () => {
    const search = jest
      .spyOn(dropsService, 'searchDropsContainingPhraseInWave')
      .mockResolvedValue({ page: 1, next: false, data: [] });

    const response = await get('/waves/wave-1/search?term=gm');
    expect(response.status).toBe(200);
    expect(search).toHaveBeenCalledWith(
      { term: 'gm', page: 1, size: 20, wave_id: 'wave-1' },
      expect.anything()
    );
  });

  it('keeps the curation drops paging defaults', async () => {
    const drops = jest
      .spyOn(dropsService, 'findWaveCurationDrops')
      .mockResolvedValue({ page: 1, next: false, data: [] });

    const response = await get('/waves/wave-1/curations/curation-1/drops');
    expect(response.status).toBe(200);
    expect(drops).toHaveBeenCalledWith(
      { wave_id: 'wave-1', curation_id: 'curation-1', page: 1, page_size: 50 },
      expect.anything()
    );
  });

  // The route has always taken up to 50, as the spec now says.
  it('serves a wave search with a limit of 50', async () => {
    const search = jest
      .spyOn(waveApiService, 'searchWaves')
      .mockResolvedValue([]);

    await expect(
      get('/waves?limit=50&direct_message=true&name=memes')
    ).resolves.toEqual({ status: 200, body: [] });
    expect(search).toHaveBeenCalledWith(
      { limit: 50, direct_message: true, name: 'memes' },
      expect.anything()
    );
    expect(guard.requestVerdicts()).toEqual([
      { operationId: 'getWaves', status: 200, outcome: undefined }
    ]);
  });

  it('answers 400 with the old message for a limit above 50', async () => {
    const search = jest.spyOn(waveApiService, 'searchWaves');

    await expect(get('/waves?limit=51')).resolves.toEqual({
      status: 400,
      body: { error: '"limit" must be less than or equal to 50' }
    });
    expect(search).not.toHaveBeenCalled();
    expect(guard.requestVerdicts()).toEqual([
      expect.objectContaining({
        operationId: 'getWaves',
        status: 400,
        outcome: 'request_invalid_rejected'
      })
    ]);
  });

  it('reads the voters of a drop in the wave', async () => {
    const page = { page: 2, next: false, count: 0, data: [] };
    const voters = jest
      .spyOn(dropsService, 'findVotersInfo')
      .mockResolvedValue(page);

    await expect(
      get('/waves/wave-1/voters?drop_id=drop-1&page=2&sort=POSITIVE')
    ).resolves.toEqual({ status: 200, body: page });
    expect(voters).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        drop_id: 'drop-1',
        page: 2,
        page_size: 50,
        sort: 'POSITIVE',
        sort_direction: 'DESC'
      },
      expect.anything()
    );
  });
});
