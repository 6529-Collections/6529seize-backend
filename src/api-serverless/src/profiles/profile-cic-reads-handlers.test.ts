import express from 'express';
import { Server } from 'node:http';

// The validator files are build output that the CI test job does not
// generate; build these operations' validators from openapi.yaml instead.
jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .specValidatorSet([
        'getProfileCicOverview',
        'getProfileCicContributors',
        'getProfileCicRatingByRater',
        'getProfileCicRatingsByRater',
        'getProfileRepRatingsByRater'
      ])
}));

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));
jest.mock('@/api/profiles/profile-rating-display', () => ({
  profileRatingDisplay: jest.fn()
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { profileCicOverviewApiService } from '@/api/profiles/profile-cic-overview.api.service';
import { profileRatingDisplay } from '@/api/profiles/profile-rating-display';
import { RateMatter } from '@/entities/IRating';
import { NotFoundException } from '@/exceptions';
import { Logger } from '@/logging';
import { ratingsService } from '@/rates/ratings.service';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

// The four CIC reads are raw generated routes: the generated route sets
// `X-6529-Display: finalized` before the handler, and the handler turns it
// into `completed` when the display read completes. Their JSON success
// bodies are still checked against the contract.

const profile = {
  id: '6c8ad0f8-4bd1-4e0d-9a3a-1f4c6a0d2b11',
  chain_id: null,
  handle: 'rater',
  pfp: null,
  banner1_color: null,
  banner2_color: null,
  cic: 1,
  rep: 2,
  tdh: 3.5,
  tdh_rate: 0.5,
  xtdh: 0,
  xtdh_rate: 0,
  level: 4,
  classification: 'PSEUDONYM',
  sub_classification: null,
  primary_address: '0x0000000000000000000000000000000000000001',
  subscribed_actions: [],
  archived: false,
  active_main_stage_submission_ids: [],
  winner_main_stage_drop_ids: [],
  artist_of_prevote_cards: [],
  profile_wave_id: null,
  is_wave_creator: false
};
const contributorsPage = () => ({
  page: 1,
  next: false,
  data: [{ contribution: 7, profile: { ...profile } }]
});
const overview = () => ({
  total_cic: 7,
  authenticated_user_contribution: null,
  contributor_count: 1,
  contributors: contributorsPage()
});
const ratingsPage = () => ({
  count: 1,
  page: 1,
  next: false,
  data: [
    {
      profile_id: 'rater-id',
      handle: 'rater',
      consolidation_key: '0x0000000000000000000000000000000000000001',
      wallets: ['0x0000000000000000000000000000000000000001'],
      tdh: 10,
      xtdh: 0,
      rating: 5,
      cic: 1,
      last_modified: '2026-12-01T00:00:00.000Z',
      level: 3
    }
  ]
});
const display = {
  total: jest.fn(() => 9),
  received: jest.fn(),
  contributors: jest.fn()
};

let server: Server;
let baseUrl: string;
const validationEnv = {
  OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
  OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
};

beforeAll(async () => {
  process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
  const app = express();
  app.use('/api', generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing test port');
  }
  baseUrl = `http://127.0.0.1:${address.port}/api/profiles`;
});

afterAll(async () => {
  for (const [name, value] of Object.entries(validationEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

const authenticationContext = { kind: 'anonymous' };
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(getAuthenticationContext)
    .mockResolvedValue(authenticationContext as never);
  jest.mocked(profileRatingDisplay).mockResolvedValue(null);
  jest
    .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
    .mockImplementation(async ({ identityKey }) =>
      identityKey === 'unknown' ? null : `id-${identityKey}`
    );
  jest
    .spyOn(ratingsService, 'getAggregatedRatingOnMatter')
    .mockResolvedValue({ rating: 4 } as never);
  jest
    .spyOn(ratingsService, 'getRatesLeftOnMatterForProfile')
    .mockResolvedValue(100);
  jest
    .spyOn(ratingsService, 'getRatingsByRatersForMatter')
    .mockResolvedValue(ratingsPage() as never);
  jest
    .spyOn(profileCicOverviewApiService, 'getOverview')
    .mockImplementation(async () => overview() as never);
  jest
    .spyOn(profileCicOverviewApiService, 'getContributors')
    .mockImplementation(async () => contributorsPage() as never);
});
afterEach(() => jest.restoreAllMocks());

function responseMismatches(
  operationId: string,
  direction: 'request' | 'response' = 'response'
) {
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

const notFound = () => {
  throw new NotFoundException('Profile not found for identity unknown');
};

describe('GET /profiles/:identity/cic/rating/:raterIdentity', () => {
  it('answers the rater state with X-6529-Display: finalized', async () => {
    const response = await fetch(`${baseUrl}/Target/cic/rating/Rater`);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual({
      cic_rating_by_rater: 4,
      cic_ratings_left_to_give_by_rater: 100
    });
    expect(ratingsService.getAggregatedRatingOnMatter).toHaveBeenCalledWith({
      rater_profile_id: 'id-rater',
      matter: RateMatter.CIC,
      matter_category: RateMatter.CIC,
      matter_target_id: 'id-target'
    });
  });

  it('turns the header to completed when the display read completes', async () => {
    jest
      .mocked(profileRatingDisplay)
      .mockImplementation(async (_id, _direction, _matter, onCompleted) => {
        onCompleted?.(new Map(), new Map());
        return display as never;
      });
    const response = await fetch(`${baseUrl}/target/cic/rating/rater`);
    expect(response.headers.get('x-6529-display')).toBe('completed');
    expect(await response.json()).toEqual({
      cic_rating_by_rater: 9,
      cic_ratings_left_to_give_by_rater: 100
    });
    expect(ratingsService.getAggregatedRatingOnMatter).not.toHaveBeenCalled();
  });

  it('answers 0 for an unknown target without reading ratings', async () => {
    const response = await fetch(`${baseUrl}/unknown/cic/rating/rater`);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual({
      cic_rating_by_rater: 0,
      cic_ratings_left_to_give_by_rater: 100
    });
    expect(profileRatingDisplay).not.toHaveBeenCalled();
  });

  it('checks the JSON body against the contract', async () => {
    // Sends a wrong type on purpose to see the mismatch reported.
    responseContract.allowResponseMismatches();
    const mismatches = responseMismatches('getProfileCicRatingByRater');
    await fetch(`${baseUrl}/target/cic/rating/rater`);
    expect(mismatches()).toEqual([]);
    jest
      .spyOn(ratingsService, 'getRatesLeftOnMatterForProfile')
      .mockResolvedValue('many' as never);
    await fetch(`${baseUrl}/target/cic/rating/rater`);
    expect(mismatches()).toEqual([
      expect.objectContaining({
        status: 200,
        instancePath: '/cic_ratings_left_to_give_by_rater'
      })
    ]);
  });
});

describe('GET /profiles/:identity/cic/ratings/by-rater', () => {
  it('passes the raw query and identity to the ratings service', async () => {
    const response = await fetch(
      `${baseUrl}/Target/cic/ratings/by-rater?given=true&page=2&page_size=20&order=ASC&order_by=rating`
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual(ratingsPage());
    expect(ratingsService.getRatingsByRatersForMatter).toHaveBeenCalledWith({
      queryParams: {
        given: 'true',
        page: '2',
        page_size: '20',
        order: 'ASC',
        order_by: 'rating'
      },
      onCompleted: expect.any(Function),
      identity: 'Target',
      matter: RateMatter.CIC
    });
  });

  it.each([
    ['cic', 'getProfileCicRatingsByRater'],
    ['rep', 'getProfileRepRatingsByRater']
  ])(
    'takes any order, order_by, page and page_size on the %s list with no request drift',
    async (matter, operationId) => {
      const requestDrift = responseMismatches(operationId, 'request');
      for (const query of [
        'given=false&order=desc&order_by=rating&page=1&page_size=10',
        'order=Asc&order_by=RATING',
        'order=sideways&order_by=newest',
        'page=0&page_size=5000'
      ]) {
        const response = await fetch(
          `${baseUrl}/target/${matter}/ratings/by-rater?${query}`
        );
        expect(response.status).toBe(200);
      }
      expect(requestDrift()).toEqual([]);

      // given stays a boolean: the service reads only the literal "true", so
      // TRUE is answered as false, unlike a boolean.
      await fetch(`${baseUrl}/target/${matter}/ratings/by-rater?given=TRUE`);
      expect(requestDrift()).toEqual([
        expect.objectContaining({
          outcome: 'request_invalid_accepted',
          instancePath: '/given'
        })
      ]);
    }
  );

  it('turns the header to completed when the service says so', async () => {
    jest
      .spyOn(ratingsService, 'getRatingsByRatersForMatter')
      .mockImplementation(async ({ onCompleted }) => {
        onCompleted?.();
        return ratingsPage() as never;
      });
    const response = await fetch(`${baseUrl}/target/cic/ratings/by-rater`);
    expect(response.headers.get('x-6529-display')).toBe('completed');
  });

  it('keeps finalized on an error answer', async () => {
    jest
      .spyOn(ratingsService, 'getRatingsByRatersForMatter')
      .mockImplementation(notFound);
    const response = await fetch(`${baseUrl}/unknown/cic/ratings/by-rater`);
    expect(response.status).toBe(404);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual({ error: expect.any(String) });
  });

  it('checks the JSON body against the contract', async () => {
    // Sends a wrong type on purpose to see the mismatch reported.
    responseContract.allowResponseMismatches();
    const mismatches = responseMismatches('getProfileCicRatingsByRater');
    await fetch(`${baseUrl}/target/cic/ratings/by-rater`);
    expect(mismatches()).toEqual([]);
    const page = ratingsPage();
    page.data[0].rating = 'five' as never;
    jest
      .spyOn(ratingsService, 'getRatingsByRatersForMatter')
      .mockResolvedValue(page as never);
    await fetch(`${baseUrl}/target/cic/ratings/by-rater`);
    expect(mismatches()).toEqual([
      expect.objectContaining({ status: 200, instancePath: '/data/*/rating' })
    ]);
  });
});

describe.each([
  {
    route: 'overview',
    operationId: 'getProfileCicOverview',
    service: () => profileCicOverviewApiService.getOverview,
    defaultPageSize: 5,
    badBody: () => ({ ...overview(), total_cic: 'lots' }),
    badPath: '/total_cic'
  },
  {
    route: 'contributors',
    operationId: 'getProfileCicContributors',
    service: () => profileCicOverviewApiService.getContributors,
    defaultPageSize: 50,
    badBody: () => ({
      ...contributorsPage(),
      data: [{ contribution: 'lots', profile }]
    }),
    badPath: '/data/*/contribution'
  }
])(
  'GET /profiles/:identity/cic/$route',
  ({ route, operationId, service, defaultPageSize, badBody, badPath }) => {
    it('validates the query, then reads for the caller', async () => {
      const response = await fetch(`${baseUrl}/Target/cic/${route}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('x-6529-display')).toBe('finalized');
      expect(service()).toHaveBeenCalledWith(
        {
          identity: 'target',
          direction: 'incoming',
          page: 1,
          page_size: defaultPageSize
        },
        {
          timer: undefined,
          authenticationContext,
          onCompleted: expect.any(Function)
        }
      );
      await fetch(
        `${baseUrl}/target/cic/${route}?direction=outgoing&page=2&page_size=200`
      );
      expect(service()).toHaveBeenLastCalledWith(
        {
          identity: 'target',
          direction: 'outgoing',
          page: 2,
          page_size: 200
        },
        expect.anything()
      );
    });

    it('turns the header to completed when the service says so', async () => {
      const valid = jest.mocked(service()).getMockImplementation()!;
      jest
        .mocked(service())
        .mockImplementation(async (params: any, ctx: any) => {
          ctx.onCompleted();
          return (await valid(params, ctx)) as never;
        });
      const response = await fetch(`${baseUrl}/target/cic/${route}`);
      expect(response.headers.get('x-6529-display')).toBe('completed');
    });

    it.each(['direction=sideways', 'page=0', 'page_size=201'])(
      'answers 400 with finalized for %s',
      async (query) => {
        const response = await fetch(`${baseUrl}/target/cic/${route}?${query}`);
        expect(response.status).toBe(400);
        expect(response.headers.get('x-6529-display')).toBe('finalized');
        expect(await response.json()).toEqual({ error: expect.any(String) });
        expect(service()).not.toHaveBeenCalled();
      }
    );

    it('answers 404 with finalized for an unknown identity', async () => {
      jest.mocked(service()).mockImplementation(notFound);
      const response = await fetch(`${baseUrl}/unknown/cic/${route}`);
      expect(response.status).toBe(404);
      expect(response.headers.get('x-6529-display')).toBe('finalized');
      expect(await response.json()).toEqual({
        error: 'Profile not found for identity unknown'
      });
    });

    it('checks the JSON body against the contract', async () => {
      // Sends a wrong type on purpose to see the mismatch reported.
      responseContract.allowResponseMismatches();
      const mismatches = responseMismatches(operationId);
      await fetch(`${baseUrl}/target/cic/${route}`);
      expect(mismatches()).toEqual([]);
      jest.mocked(service()).mockResolvedValue(badBody() as never);
      await fetch(`${baseUrl}/target/cic/${route}`);
      expect(mismatches()).toEqual([
        expect.objectContaining({ status: 200, instancePath: badPath })
      ]);
    });
  }
);
