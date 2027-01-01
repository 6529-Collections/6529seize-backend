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
        'getProfileRepOverview',
        'getProfileRepCategories',
        'getProfileRepCategoryContributors',
        'getProfileRepRating',
        'getProfileRepRatingsByRater',
        'getProfileRepRatingsReceived'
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
import { profileRatingDisplay } from '@/api/profiles/profile-rating-display';
import { profileRepOverviewApiService } from '@/api/profiles/profile-rep-overview.api.service';
import { RateMatter } from '@/entities/IRating';
import { NotFoundException } from '@/exceptions';
import { HELP_BOT_CREDIT_CATEGORY } from '@/help-bot/help-bot.config';
import { Logger } from '@/logging';
import { ratingsService } from '@/rates/ratings.service';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

// The six REP reads are raw generated routes: the generated route sets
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
  total_rep: 7,
  authenticated_user_contribution: null,
  contributor_count: 1,
  contributors: contributorsPage()
});
const categoriesPage = () => ({
  page: 1,
  next: false,
  data: [
    {
      category: 'Art',
      total_rep: 7,
      contributor_count: 1,
      authenticated_user_contribution: null,
      top_contributors: [{ contribution: 7, profile: { ...profile } }]
    }
  ]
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
const stats = [
  { category: 'Art', rating: 6, contributor_count: 3, rater_contribution: 2 }
];
const display = {
  total: jest.fn(() => 9),
  received: jest.fn(() => [
    { category: 'Art', rating: 8, contributor_count: 2, rater_contribution: 1 }
  ]),
  contributors: jest.fn(() => [{ profile_id: 'x', contribution: 8 }])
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

const notFound = () => {
  throw new NotFoundException('Profile not found for identity unknown');
};
const completesDisplay = async (
  _id: string,
  _direction: unknown,
  _matter: string,
  onCompleted?: (cic: Map<string, number>, rep: Map<string, number>) => void
) => {
  onCompleted?.(new Map(), new Map());
  return display as never;
};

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
    .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
    .mockImplementation(async ({ identityKey }) =>
      identityKey === 'unknown' ? notFound() : `id-${identityKey}`
    );
  jest
    .spyOn(ratingsService, 'getRatesLeftOnMatterForProfile')
    .mockResolvedValue(100);
  jest
    .spyOn(ratingsService, 'getRatingsByRatersForMatter')
    .mockResolvedValue(ratingsPage() as never);
  jest
    .spyOn(ratingsService, 'getAllRatingsForMatterOnProfileGroupedByCategories')
    .mockResolvedValue(stats as never);
  jest
    .spyOn(ratingsService, 'getNumberOfRatersForMatterOnProfile')
    .mockResolvedValue(3);
  jest.spyOn(ratingsService, 'getRepRating').mockResolvedValue(4);
  jest
    .spyOn(profileRepOverviewApiService, 'getOverview')
    .mockImplementation(async () => overview() as never);
  jest
    .spyOn(profileRepOverviewApiService, 'getCategories')
    .mockImplementation(async () => categoriesPage() as never);
  jest
    .spyOn(profileRepOverviewApiService, 'getCategoryContributors')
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

describe('GET /profiles/:identity/rep/ratings/by-rater', () => {
  it('passes the raw query and identity to the ratings service', async () => {
    const response = await fetch(
      `${baseUrl}/Target/rep/ratings/by-rater?order=DESC&order_by=last_modified&page=1&page_size=50&category=Art`
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual(ratingsPage());
    expect(ratingsService.getRatingsByRatersForMatter).toHaveBeenCalledWith({
      queryParams: {
        order: 'DESC',
        order_by: 'last_modified',
        page: '1',
        page_size: '50',
        category: 'Art'
      },
      onCompleted: expect.any(Function),
      identity: 'Target',
      matter: RateMatter.REP
    });
  });

  it('turns the header to completed when the service says so', async () => {
    jest
      .spyOn(ratingsService, 'getRatingsByRatersForMatter')
      .mockImplementation(async ({ onCompleted }) => {
        onCompleted?.();
        return ratingsPage() as never;
      });
    const response = await fetch(`${baseUrl}/target/rep/ratings/by-rater`);
    expect(response.headers.get('x-6529-display')).toBe('completed');
  });

  it('keeps finalized on an error answer', async () => {
    jest
      .spyOn(ratingsService, 'getRatingsByRatersForMatter')
      .mockImplementation(notFound);
    const response = await fetch(`${baseUrl}/unknown/rep/ratings/by-rater`);
    expect(response.status).toBe(404);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual({ error: expect.any(String) });
  });

  it('checks the JSON body against the contract', async () => {
    // Sends a wrong type on purpose to see the mismatch reported.
    responseContract.allowResponseMismatches();
    const mismatches = responseMismatches('getProfileRepRatingsByRater');
    await fetch(`${baseUrl}/target/rep/ratings/by-rater`);
    expect(mismatches()).toEqual([]);
    const page = ratingsPage();
    page.data[0].level = 'high' as never;
    jest
      .spyOn(ratingsService, 'getRatingsByRatersForMatter')
      .mockResolvedValue(page as never);
    await fetch(`${baseUrl}/target/rep/ratings/by-rater`);
    expect(mismatches()).toEqual([
      expect.objectContaining({ status: 200, instancePath: '/data/*/level' })
    ]);
  });
});

describe.each([
  {
    route: 'overview',
    operationId: 'getProfileRepOverview',
    service: () => profileRepOverviewApiService.getOverview,
    defaults: { direction: 'incoming', page: 1, page_size: 5 },
    query: 'direction=outgoing&page=2&page_size=200',
    expected: { direction: 'outgoing', page: 2, page_size: 200 },
    invalid: ['direction=sideways', 'page=0', 'page_size=201'],
    badBody: () => ({ ...overview(), contributor_count: 'many' }),
    badPath: '/contributor_count'
  },
  {
    route: 'categories',
    operationId: 'getProfileRepCategories',
    service: () => profileRepOverviewApiService.getCategories,
    defaults: {
      direction: 'incoming',
      page: 1,
      page_size: 10,
      top_contributors_limit: 5
    },
    query: 'direction=outgoing&page=2&page_size=100&top_contributors_limit=10',
    expected: {
      direction: 'outgoing',
      page: 2,
      page_size: 100,
      top_contributors_limit: 10
    },
    invalid: ['page_size=101', 'top_contributors_limit=11', 'page=0'],
    badBody: () => {
      const page = categoriesPage();
      page.data[0].total_rep = 'lots' as never;
      return page;
    },
    badPath: '/data/*/total_rep'
  },
  {
    route: 'categories/Art%20Work/contributors',
    operationId: 'getProfileRepCategoryContributors',
    service: () => profileRepOverviewApiService.getCategoryContributors,
    defaults: {
      category: 'Art Work',
      direction: 'incoming',
      page: 1,
      page_size: 50
    },
    query: 'direction=outgoing&page=3&page_size=200',
    expected: {
      category: 'Art Work',
      direction: 'outgoing',
      page: 3,
      page_size: 200
    },
    invalid: ['page_size=201', 'direction=sideways'],
    badBody: () => ({
      ...contributorsPage(),
      data: [{ contribution: 7, profile: { ...profile, level: 'four' } }]
    }),
    badPath: '/data/*/profile/level'
  }
])(
  'GET /profiles/:identity/rep/$route',
  ({
    route,
    operationId,
    service,
    defaults,
    query,
    expected,
    invalid,
    badBody,
    badPath
  }) => {
    it('validates the query, then reads for the caller', async () => {
      const response = await fetch(`${baseUrl}/Target/rep/${route}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('x-6529-display')).toBe('finalized');
      expect(service()).toHaveBeenCalledWith(
        { identity: 'target', ...defaults },
        {
          timer: undefined,
          authenticationContext,
          onCompleted: expect.any(Function)
        }
      );
      await fetch(`${baseUrl}/target/rep/${route}?${query}`);
      expect(service()).toHaveBeenLastCalledWith(
        { identity: 'target', ...expected },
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
      const response = await fetch(`${baseUrl}/target/rep/${route}`);
      expect(response.headers.get('x-6529-display')).toBe('completed');
    });

    it.each(invalid)('answers 400 with finalized for %s', async (q) => {
      const response = await fetch(`${baseUrl}/target/rep/${route}?${q}`);
      expect(response.status).toBe(400);
      expect(response.headers.get('x-6529-display')).toBe('finalized');
      expect(await response.json()).toEqual({ error: expect.any(String) });
      expect(service()).not.toHaveBeenCalled();
    });

    it('answers 404 with finalized for an unknown identity', async () => {
      jest.mocked(service()).mockImplementation(notFound);
      const response = await fetch(`${baseUrl}/unknown/rep/${route}`);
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
      await fetch(`${baseUrl}/target/rep/${route}`);
      expect(mismatches()).toEqual([]);
      jest.mocked(service()).mockResolvedValue(badBody() as never);
      await fetch(`${baseUrl}/target/rep/${route}`);
      expect(mismatches()).toEqual([
        expect.objectContaining({ status: 200, instancePath: badPath })
      ]);
    });
  }
);

describe('GET /profiles/:identity/rep/categories/:category/contributors', () => {
  it.each([
    ['%3Cscript%3E', 'a character the pattern refuses'],
    ['a'.repeat(101), 'more than 100 characters']
  ])('answers 400 with finalized for %s (%s)', async (category) => {
    const response = await fetch(
      `${baseUrl}/target/rep/categories/${category}/contributors`
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(
      profileRepOverviewApiService.getCategoryContributors
    ).not.toHaveBeenCalled();
  });

  it.each([
    ["Builder's%20Club", "Builder's Club"],
    ['%C3%91and%C3%BA%202', 'Ñandú 2']
  ])(
    "takes %s as the code's pattern does, with no request drift",
    async (encoded, category) => {
      const requestDrift = responseMismatches(
        'getProfileRepCategoryContributors',
        'request'
      );
      const response = await fetch(
        `${baseUrl}/target/rep/categories/${encoded}/contributors`
      );
      expect(response.status).toBe(200);
      expect(
        profileRepOverviewApiService.getCategoryContributors
      ).toHaveBeenCalledWith(
        expect.objectContaining({ category }),
        expect.anything()
      );
      expect(requestDrift()).toEqual([]);
    }
  );
});

describe('GET /profiles/:identity/rep/ratings/received', () => {
  it('answers the stored totals for an anonymous read', async () => {
    const response = await fetch(`${baseUrl}/Target/rep/ratings/received`);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual({
      total_rep_rating: 6,
      total_rep_rating_by_rater: null,
      number_of_raters: 3,
      rep_rates_left_for_rater: null,
      rating_stats: stats
    });
    expect(
      ratingsService.getAllRatingsForMatterOnProfileGroupedByCategories
    ).toHaveBeenCalledWith({
      matter: RateMatter.REP,
      matter_target_id: 'id-target',
      rater_profile_id: null
    });
  });

  it('reads for a rater and turns the header to completed with the display read', async () => {
    jest.mocked(profileRatingDisplay).mockImplementation(completesDisplay);
    const response = await fetch(
      `${baseUrl}/target/rep/ratings/received?rater=Rater`
    );
    expect(response.headers.get('x-6529-display')).toBe('completed');
    expect(await response.json()).toEqual({
      total_rep_rating: 8,
      total_rep_rating_by_rater: 1,
      number_of_raters: 1,
      rep_rates_left_for_rater: 100,
      rating_stats: display.received()
    });
    expect(display.received).toHaveBeenCalledWith('id-rater');
  });

  it('answers 400 for two raters and 404 for an unknown identity, both finalized', async () => {
    const twoRaters = await fetch(
      `${baseUrl}/target/rep/ratings/received?rater=a&rater=b`
    );
    expect(twoRaters.status).toBe(400);
    expect(twoRaters.headers.get('x-6529-display')).toBe('finalized');
    const unknown = await fetch(`${baseUrl}/unknown/rep/ratings/received`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('x-6529-display')).toBe('finalized');
  });

  it('checks the JSON body against the contract', async () => {
    // Sends a wrong type on purpose to see the mismatch reported.
    responseContract.allowResponseMismatches();
    const mismatches = responseMismatches('getProfileRepRatingsReceived');
    await fetch(`${baseUrl}/target/rep/ratings/received`);
    expect(mismatches()).toEqual([]);
    jest
      .spyOn(ratingsService, 'getNumberOfRatersForMatterOnProfile')
      .mockResolvedValue('three' as never);
    await fetch(`${baseUrl}/target/rep/ratings/received`);
    expect(mismatches()).toEqual([
      expect.objectContaining({
        status: 200,
        instancePath: '/number_of_raters'
      })
    ]);
  });
});

describe('GET /profiles/:identity/rep/rating', () => {
  it('answers the stored rating with finalized', async () => {
    const response = await fetch(
      `${baseUrl}/Target/rep/rating?from_identity=Rater&category=Art`
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual({ rating: 4 });
    expect(ratingsService.getRepRating).toHaveBeenCalledWith({
      rater_profile_id: 'id-Rater',
      target_profile_id: 'id-Target',
      category: 'Art'
    });
  });

  it('turns the header to completed with the display read', async () => {
    jest.mocked(profileRatingDisplay).mockImplementation(completesDisplay);
    const response = await fetch(`${baseUrl}/target/rep/rating`);
    expect(response.headers.get('x-6529-display')).toBe('completed');
    expect(await response.json()).toEqual({ rating: 9 });
  });

  it("skips the display read for the help bot's old credit category", async () => {
    jest.mocked(profileRatingDisplay).mockImplementation(completesDisplay);
    const response = await fetch(
      `${baseUrl}/target/rep/rating?category=${encodeURIComponent(HELP_BOT_CREDIT_CATEGORY)}`
    );
    expect(response.headers.get('x-6529-display')).toBe('finalized');
    expect(await response.json()).toEqual({ rating: 4 });
    expect(profileRatingDisplay).not.toHaveBeenCalled();
  });

  it('answers 404 with finalized for an unknown rater', async () => {
    const response = await fetch(
      `${baseUrl}/target/rep/rating?from_identity=unknown`
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('x-6529-display')).toBe('finalized');
  });

  it('checks the JSON body against the contract', async () => {
    // Sends a wrong type on purpose to see the mismatch reported.
    responseContract.allowResponseMismatches();
    const mismatches = responseMismatches('getProfileRepRating');
    await fetch(`${baseUrl}/target/rep/rating`);
    expect(mismatches()).toEqual([]);
    jest.spyOn(ratingsService, 'getRepRating').mockResolvedValue(null as never);
    await fetch(`${baseUrl}/target/rep/rating`);
    expect(mismatches()).toEqual([
      expect.objectContaining({ status: 200, instancePath: '/rating' })
    ]);
  });
});
