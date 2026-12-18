import express from 'express';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Router } from 'express';
import * as apiHelpers from '@/api/api-helpers';
import * as auth from '@/api/auth/auth';
import { profileWavesApiService } from '@/api/profiles/profile-waves.api.service';
import { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import {
  IDENTITY_FROZEN_CODE,
  IdentityFrozenException
} from '@/identity-freeze/identity-freeze';
import { Logger } from '@/logging';
import { ProfileWaveConflictException } from '@/profiles/profile-waves.db';

// The validator files are build output that the CI test job does not
// generate; build these operations' validators from openapi.yaml instead.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .specValidatorSet(['setProfileWave', 'clearProfileWave'])
}));

const TOKEN = 'Bearer profile-wave-writer';
const WALLET = `0x${'7'.repeat(40)}`;

// Passport as the JWT strategy behaves: a valid token sets req.user, no token
// answers 401 "Unauthorized" before the route's handler.
jest.mock('passport', () => ({
  authenticate: jest.fn(
    () =>
      (
        req: { headers: Record<string, string | undefined>; user?: unknown },
        res: { statusCode: number; end: (body: string) => void },
        next: () => void
      ) => {
        if (req.headers.authorization === 'Bearer profile-wave-writer') {
          req.user = { wallet: `0x${'7'.repeat(40)}`, role: null };
          next();
          return;
        }
        res.statusCode = 401;
        res.end('Unauthorized');
      }
  ),
  use: jest.fn()
}));

const NATIVE_WAVE = `0x${'ab'.repeat(32)}`;
const IMPORTED_WAVE = '842962c6-1996-4e1e-816b-033c6b562205';

/**
 * The body the web app sends to select a curation on a native wave: the four
 * fields of 6529seize-frontend services/api/profile-wave-api.ts (setProfileWave,
 * lines 77-86), with `expected` taken from the last profile wave GET.
 */
const WEB_APP_NATIVE_CURATION = {
  wave_id: NATIVE_WAVE,
  profile_curation_id: 'network-picks',
  expected_profile_wave_id: null,
  expected_profile_curation_id: null
};

const OPEN_CURATIONS: Record<string, string> = {
  FEATURE_IDENTITY_FROZEN: 'false',
  FEATURE_IDENTITY_ON_CHAIN: 'true',
  FEATURE_WAVES_FROZEN: 'false',
  FEATURE_WAVES_ON_CHAIN: 'true',
  WAVES_SWITCH_ON_AT: '',
  IDENTITY_FREEZE_AT: '',
  IDENTITY_SWITCH_ON_AT: ''
};

const AUTH_CONTEXT = { sentinel: 'authentication context' };
// This stack has no timing middleware, so Timer.getFromRequest finds none.
const NO_TIMER = undefined;

function identity(): ApiIdentity {
  return {
    id: 'profile-1',
    chain_id: null,
    handle: 'Owner_Handle',
    normalised_handle: 'owner_handle',
    pfp: null,
    cic: 0,
    rep: 0,
    level: 0,
    tdh: 0,
    tdh_rate: 0,
    xtdh: 0,
    xtdh_rate: 0,
    consolidation_key: WALLET,
    display: 'Owner_Handle',
    primary_wallet: WALLET,
    banner1: null,
    banner2: null,
    classification: ApiProfileClassification.Pseudonym,
    sub_classification: null,
    active_main_stage_submission_ids: [],
    winner_main_stage_drop_ids: [],
    artist_of_prevote_cards: [],
    profile_wave_id: NATIVE_WAVE,
    is_wave_creator: false
  };
}

function mismatches(operationId: string, direction: 'request' | 'response') {
  const warn = jest.spyOn(Logger.prototype, 'warn');
  return () =>
    warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('openapi_contract_mismatch '))
      .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
      .filter(
        (fields) =>
          fields.operationId === operationId && fields.direction === direction
      );
}

/**
 * The API's own routes (registerApiRoutes) behind the app's JSON body parser
 * and error middleware, so the identity freeze runs where it runs in the app:
 * on the API router, before every route, hand-wired or generated. The same
 * assertions pass on the hand-wired registration these routes had before.
 */
describe('profile wave writes through the API router', () => {
  let server: http.Server;
  let port: number;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    const { asyncRouter } = require('@/api/async.router');
    const { registerApiRoutes } = require('@/api/api-routes');
    const { customErrorMiddleware } = require('@/api/api-error-middleware');
    const app = express();
    app.use(express.json());
    const apiRouter: Router = asyncRouter();
    registerApiRoutes(apiRouter);
    app.use('/api', apiRouter);
    app.use(customErrorMiddleware());
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    for (const [name, value] of Object.entries(OPEN_CURATIONS)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    jest
      .spyOn(auth, 'getAuthenticationContext')
      .mockResolvedValue(AUTH_CONTEXT as never);
    jest
      .spyOn(apiHelpers, 'giveReadReplicaTimeToCatchUp')
      .mockResolvedValue(undefined);
    jest
      .spyOn(profileWavesApiService, 'setProfileWave')
      .mockResolvedValue(identity());
    jest
      .spyOn(profileWavesApiService, 'clearProfileWave')
      .mockResolvedValue({ ...identity(), profile_wave_id: null });
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    jest.restoreAllMocks();
  });

  function send(
    method: 'POST' | 'DELETE',
    path: string,
    { body, token }: { body?: unknown; token?: string } = {}
  ) {
    return new Promise<{
      status: number;
      contentType: string | undefined;
      text: string;
    }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: {
            ...(token ? { authorization: token } : {}),
            ...(payload === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload)
                })
          }
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              contentType: res.headers['content-type'],
              text: data
            })
          );
        }
      );
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  const PATH = '/api/profiles/Owner_Handle/wave';

  describe('with native profile curations open', () => {
    it("sets the web app's native curation: 200 with the identity, the lower-cased identity and body to the service", async () => {
      const requestDrift = mismatches('setProfileWave', 'request');
      const responseDrift = mismatches('setProfileWave', 'response');
      const response = await send('POST', PATH, {
        body: WEB_APP_NATIVE_CURATION,
        token: TOKEN
      });
      expect(response.status).toBe(200);
      expect(response.contentType).toBe('application/json; charset=utf-8');
      expect(JSON.parse(response.text)).toEqual(identity());
      expect(profileWavesApiService.setProfileWave).toHaveBeenCalledTimes(1);
      expect(profileWavesApiService.setProfileWave).toHaveBeenCalledWith(
        'owner_handle',
        WEB_APP_NATIVE_CURATION,
        { authenticationContext: AUTH_CONTEXT, timer: NO_TIMER }
      );
      expect(apiHelpers.giveReadReplicaTimeToCatchUp).toHaveBeenCalledTimes(1);
      expect(requestDrift()).toEqual([]);
      expect(responseDrift()).toEqual([]);
    });

    it('clears the profile wave: the DELETE passes the freeze, 200 with the identity', async () => {
      const responseDrift = mismatches('clearProfileWave', 'response');
      const response = await send('DELETE', PATH, { token: TOKEN });
      expect(response.status).toBe(200);
      expect(response.contentType).toBe('application/json; charset=utf-8');
      expect(JSON.parse(response.text)).toEqual({
        ...identity(),
        profile_wave_id: null
      });
      expect(profileWavesApiService.clearProfileWave).toHaveBeenCalledWith(
        'owner_handle',
        { authenticationContext: AUTH_CONTEXT, timer: NO_TIMER }
      );
      expect(apiHelpers.giveReadReplicaTimeToCatchUp).toHaveBeenCalledTimes(1);
      expect(responseDrift()).toEqual([]);
    });

    it.each([
      [
        'an imported wave',
        { ...WEB_APP_NATIVE_CURATION, wave_id: IMPORTED_WAVE }
      ],
      [
        'a native wave with no curation',
        { ...WEB_APP_NATIVE_CURATION, profile_curation_id: null }
      ],
      ['no body', undefined]
    ])(
      'refuses a POST of %s with 423 before auth and the service',
      async (_label, body) => {
        for (const token of [TOKEN, undefined]) {
          const response = await send('POST', PATH, { body, token });
          expect(response.status).toBe(423);
          expect(JSON.parse(response.text)).toMatchObject({
            code: IDENTITY_FROZEN_CODE
          });
        }
        expect(auth.getAuthenticationContext).not.toHaveBeenCalled();
        expect(profileWavesApiService.setProfileWave).not.toHaveBeenCalled();
      }
    );

    it('answers 401 to a bodiless DELETE with no token (the production probe)', async () => {
      const response = await send(
        'DELETE',
        '/api/profiles/no-such-identity-0/wave'
      );
      expect(response.status).toBe(401);
      expect(response.text).toBe('Unauthorized');
      expect(profileWavesApiService.clearProfileWave).not.toHaveBeenCalled();
    });

    it('answers 401 to the native curation POST with no token', async () => {
      const response = await send('POST', PATH, {
        body: WEB_APP_NATIVE_CURATION
      });
      expect(response.status).toBe(401);
      expect(response.text).toBe('Unauthorized');
      expect(profileWavesApiService.setProfileWave).not.toHaveBeenCalled();
    });

    it("refuses a native curation that fails the handler's Joi with 400", async () => {
      const response = await send('POST', PATH, {
        body: { ...WEB_APP_NATIVE_CURATION, expected_profile_wave_id: 5 },
        token: TOKEN
      });
      expect(response.status).toBe(400);
      expect(JSON.parse(response.text)).toEqual({
        error: '"expected_profile_wave_id" must be a string'
      });
      expect(profileWavesApiService.setProfileWave).not.toHaveBeenCalled();
    });

    it.each([
      [
        403,
        new ForbiddenException('You can only change your own profile wave')
      ],
      [404, new NotFoundException('Identity owner_handle not found')],
      [409, new ProfileWaveConflictException()],
      [423, new IdentityFrozenException()]
    ])(
      "passes the service's %s through for both writes",
      async (status, error) => {
        jest
          .spyOn(profileWavesApiService, 'setProfileWave')
          .mockRejectedValue(error);
        jest
          .spyOn(profileWavesApiService, 'clearProfileWave')
          .mockRejectedValue(error);
        const set = await send('POST', PATH, {
          body: WEB_APP_NATIVE_CURATION,
          token: TOKEN
        });
        const clear = await send('DELETE', PATH, { token: TOKEN });
        for (const response of [set, clear]) {
          expect(response.status).toBe(status);
          expect(JSON.parse(response.text)).toMatchObject({
            error: error.message
          });
        }
        expect(apiHelpers.giveReadReplicaTimeToCatchUp).not.toHaveBeenCalled();
      }
    );
  });

  describe('with native profile curations closed', () => {
    beforeEach(() => {
      process.env.FEATURE_WAVES_ON_CHAIN = 'false';
    });

    it.each([
      ['POST', WEB_APP_NATIVE_CURATION],
      ['DELETE', undefined]
    ] as const)(
      'refuses the %s with 423 before auth and the service',
      async (method, body) => {
        for (const token of [TOKEN, undefined]) {
          const response = await send(method, PATH, { body, token });
          expect(response.status).toBe(423);
          expect(JSON.parse(response.text)).toMatchObject({
            code: IDENTITY_FROZEN_CODE
          });
        }
        expect(auth.getAuthenticationContext).not.toHaveBeenCalled();
        expect(profileWavesApiService.setProfileWave).not.toHaveBeenCalled();
        expect(profileWavesApiService.clearProfileWave).not.toHaveBeenCalled();
      }
    );
  });
});
