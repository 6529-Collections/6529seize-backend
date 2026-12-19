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
import { curationsApiService } from '@/api/curations/curations.api.service';
import { handleListWaveCurations } from '@/api/curations/wave-curations.handlers';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { ApiWaveCuration } from '@/api/generated/models/ApiWaveCuration';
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

const curation: ApiWaveCuration = {
  id: 'curation-1',
  name: 'Best of',
  wave_id: 'wave-1',
  group_id: 'group-1',
  created_at: 1,
  updated_at: 2,
  priority_order: 1
};

describe('wave curations read', () => {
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

  it('reads the curations of the wave named by id', async () => {
    const find = jest
      .spyOn(curationsApiService, 'findWaveCurations')
      .mockResolvedValue([curation]);

    await expect(
      handleListWaveCurations({
        params: { id: 'wave-1' },
        query: {}
      } as never)
    ).resolves.toEqual([curation]);
    expect(find).toHaveBeenCalledWith('wave-1', {
      authenticationContext: anonymous,
      timer: undefined
    });
  });

  // A private wave is visible only to members of its groups, so the
  // caller's context goes to the read.
  it("reads with a signed-in caller's context", async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    const find = jest
      .spyOn(curationsApiService, 'findWaveCurations')
      .mockResolvedValue([curation]);

    await handleListWaveCurations({
      params: { id: 'wave-1' },
      query: {}
    } as never);
    expect(find).toHaveBeenCalledWith('wave-1', {
      authenticationContext: signedIn,
      timer: undefined
    });
  });

  it('serves the same URL through the generated router', async () => {
    const find = jest
      .spyOn(curationsApiService, 'findWaveCurations')
      .mockResolvedValue([curation]);

    await expect(get('/waves/wave-1/curations')).resolves.toEqual({
      status: 200,
      body: [curation]
    });
    expect(find).toHaveBeenCalledWith('wave-1', expect.anything());
  });

  it('answers 404 with the old message for a wave the caller cannot see', async () => {
    jest
      .spyOn(curationsApiService, 'findWaveCurations')
      .mockRejectedValue(new NotFoundException('Wave wave-9 not found'));

    await expect(get('/waves/wave-9/curations')).resolves.toEqual({
      status: 404,
      body: { error: 'Wave wave-9 not found' }
    });
  });

  // Eligibility is read only for a signed-in caller; the spec declares the 503.
  it('answers 503 to a signed-in caller when membership eligibility is temporarily unavailable', async () => {
    const signedIn = AuthenticationContext.fromProfileId('profile-1');
    jest.mocked(getAuthenticationContext).mockResolvedValue(signedIn);
    const read = jest
      .spyOn(curationsApiService, 'findWaveCurations')
      .mockRejectedValue(membershipEligibilityUnavailable('timeout'));

    const response = await get('/waves/wave-1/curations');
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
