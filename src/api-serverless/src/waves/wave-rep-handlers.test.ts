import {
  displayRepCategories,
  displayRepCategoryContributors
} from './wave-completed-rep';
import { getAuthenticationContext } from '@/api/auth/auth';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import {
  assertWaveAndParentVisibleOrThrow,
  getGroupsUserIsEligibleForReadContext
} from '@/api/waves/wave-access.helpers';
import { waveRepOverviewApiService } from '@/api/waves/wave-rep-overview.api.service';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { AuthenticationContext } from '@/auth-context';
import { RateMatter } from '@/entities/IRating';
import { BadRequestException, NotFoundException } from '@/exceptions';
import { repService } from '@/api/profiles/rep.service';
import { calculateLevel } from '@/profiles/profile-level';
import { creditTdh } from '@/rates/rating-credit';
import { ratingsDb } from '@/rates/ratings.db';
import {
  handleGetWaveRepCategories,
  handleGetWaveRepCategoryContributors,
  handleGetWaveRepOverview,
  handleGetWaveRepRating,
  handleGetWaveRepRatingsByRater
} from './wave-rep.handlers';

jest.mock('./wave-completed-rep', () => ({
  ...jest.requireActual('./wave-completed-rep'),
  displayRepCategories: jest.fn(),
  displayRepCategoryContributors: jest.fn()
}));

jest.mock('@/api/auth/auth', () => ({ getAuthenticationContext: jest.fn() }));
jest.mock('@/api/waves/wave-access.helpers', () => ({
  assertWaveAndParentVisibleOrThrow: jest.fn(),
  getGroupsUserIsEligibleForReadContext: jest.fn()
}));

const anonymous = AuthenticationContext.notAuthenticated();
const ctx = { authenticationContext: anonymous, timer: undefined };

function request<T>(
  params: Record<string, string>,
  query: Record<string, unknown> = {}
): T {
  return { params, query } as unknown as T;
}

function waveExists() {
  jest
    .spyOn(wavesApiDb, 'findWaveById')
    .mockResolvedValue({ id: 'wave-1' } as never);
}

describe('wave REP read handlers', () => {
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
    jest.mocked(getGroupsUserIsEligibleForReadContext).mockResolvedValue([]);
    jest
      .mocked(assertWaveAndParentVisibleOrThrow)
      .mockImplementation(async ({ wave }) => wave as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('answers 0 for an anonymous caller without a rater', async () => {
    waveExists();
    const rating = jest.spyOn(ratingsDb, 'getRatingForMatterTarget');

    await expect(
      handleGetWaveRepRating(request({ id: 'wave-1' }))
    ).resolves.toEqual({ rating: 0 });
    expect(rating).not.toHaveBeenCalled();
  });

  it('reads the rating that from_identity gave in a category', async () => {
    waveExists();
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
      .mockResolvedValue('rater-id');
    const rating = jest
      .spyOn(ratingsDb, 'getRatingForMatterTarget')
      .mockResolvedValue(7);

    await expect(
      handleGetWaveRepRating(
        request(
          { id: 'wave-1' },
          { from_identity: ' punk6529 ', category: 'quality' }
        )
      )
    ).resolves.toEqual({ rating: 7 });
    expect(rating).toHaveBeenCalledWith({
      rater_profile_id: 'rater-id',
      matter_target_id: 'wave-1',
      matter: RateMatter.WAVE_REP,
      category: 'quality'
    });
  });

  it('answers 404 for a wave that does not exist', async () => {
    jest.spyOn(wavesApiDb, 'findWaveById').mockResolvedValue(null);

    await expect(
      handleGetWaveRepRating(request({ id: 'missing' }))
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps accepting every order_by the route accepted before', async () => {
    waveExists();
    const ratings = jest
      .spyOn(ratingsDb, 'getRatingsByRatersForMatter')
      .mockResolvedValue({ page: 1, next: false, data: [] } as never);

    await handleGetWaveRepRatingsByRater(
      request({ id: 'wave-1' }, { order_by: 'tdh', order: 'ASC' })
    );
    expect(ratings).toHaveBeenCalledWith({
      given: false,
      profileId: 'wave-1',
      matter: RateMatter.WAVE_REP,
      page: 1,
      page_size: 50,
      order: 'ASC',
      order_by: 'tdh',
      category: null
    });
  });

  it('adds each rater level the way the profile by-rater routes do', async () => {
    waveExists();
    const row = {
      profile_id: 'rater-1',
      handle: 'rater',
      consolidation_key: '0xabc',
      wallets: ['0xabc'],
      tdh: 120000,
      xtdh: 3000,
      rating: 7,
      cic: 2,
      last_modified: '2026-12-01T00:00:00.000Z'
    };
    jest
      .spyOn(ratingsDb, 'getRatingsByRatersForMatter')
      .mockResolvedValue({ page: 1, next: false, count: 1, data: [row] });
    const reps = jest
      .spyOn(repService, 'getRepForProfiles')
      .mockResolvedValue({ 'rater-1': 50000 });

    const page = await handleGetWaveRepRatingsByRater(
      request({ id: 'wave-1' }, {})
    );

    expect(reps).toHaveBeenCalledWith(['rater-1']);
    const level = calculateLevel({
      tdh: creditTdh(row.tdh, row.xtdh),
      rep: 50000
    });
    expect(level).toBeGreaterThan(0);
    expect(page).toEqual({
      page: 1,
      next: false,
      count: 1,
      data: [{ ...row, level }]
    });
  });

  it('refuses an unknown order_by', async () => {
    const ratings = jest.spyOn(ratingsDb, 'getRatingsByRatersForMatter');

    await expect(
      handleGetWaveRepRatingsByRater(
        request({ id: 'wave-1' }, { order_by: 'loudness' })
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(ratings).not.toHaveBeenCalled();
  });

  it('reads the overview with the old defaults', async () => {
    const overview = jest
      .spyOn(waveRepOverviewApiService, 'getOverview')
      .mockResolvedValue({} as never);

    await handleGetWaveRepOverview(request({ id: 'wave-1' }));
    expect(overview).toHaveBeenCalledWith(
      { waveId: 'wave-1', page: 1, page_size: 5 },
      ctx
    );
  });

  it('reads categories with the old defaults', async () => {
    const categories = jest
      .spyOn(waveRepOverviewApiService, 'getCategories')
      .mockResolvedValue({} as never);

    const setHeader = jest.fn();
    const args = request<Parameters<typeof handleGetWaveRepCategories>[0]>({
      id: 'wave-1'
    });
    await handleGetWaveRepCategories(
      Object.assign(args, { res: { setHeader } })
    );
    expect(setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store'
    );
    expect(displayRepCategories).toHaveBeenCalledWith({}, 'wave-1', ctx, {
      page: 1,
      page_size: 10,
      top_contributors_limit: 5
    });
    expect(categories).toHaveBeenCalledWith(
      { waveId: 'wave-1', page: 1, page_size: 10, top_contributors_limit: 5 },
      ctx
    );
  });

  it('reads the contributors of a category', async () => {
    const contributors = jest
      .spyOn(waveRepOverviewApiService, 'getCategoryContributors')
      .mockResolvedValue({} as never);

    await handleGetWaveRepCategoryContributors(
      request({ id: 'wave-1', category: 'Good taste' }, { page_size: '20' })
    );
    expect(displayRepCategoryContributors).toHaveBeenCalledWith({}, ctx, {
      id: 'wave-1',
      category: 'Good taste',
      page: 1,
      page_size: 20
    });
    expect(contributors).toHaveBeenCalledWith(
      { waveId: 'wave-1', category: 'Good taste', page: 1, page_size: 20 },
      ctx
    );
  });

  it('never requests a projection when site visibility rejects the read', async () => {
    jest.mocked(displayRepCategories).mockClear();
    jest.mocked(displayRepCategoryContributors).mockClear();
    jest
      .spyOn(waveRepOverviewApiService, 'getCategories')
      .mockRejectedValue(new NotFoundException('Hidden'));
    jest
      .spyOn(waveRepOverviewApiService, 'getCategoryContributors')
      .mockRejectedValue(new NotFoundException('Hidden'));
    await expect(
      handleGetWaveRepCategories(request({ id: 'wave-1' }))
    ).rejects.toThrow(NotFoundException);
    await expect(
      handleGetWaveRepCategoryContributors(
        request({ id: 'wave-1', category: 'Art' })
      )
    ).rejects.toThrow(NotFoundException);
    expect(displayRepCategories).not.toHaveBeenCalled();
    expect(displayRepCategoryContributors).not.toHaveBeenCalled();
  });

  it('refuses a category the REP rules do not allow', async () => {
    const contributors = jest.spyOn(
      waveRepOverviewApiService,
      'getCategoryContributors'
    );

    await expect(
      handleGetWaveRepCategoryContributors(
        request({ id: 'wave-1', category: '<script>' })
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(contributors).not.toHaveBeenCalled();
  });
});
