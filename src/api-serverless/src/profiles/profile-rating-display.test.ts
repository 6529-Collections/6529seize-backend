import { totalKeyOf } from '@/identity-chain-mirror/rating-events';
import {
  ContributorScores,
  ProfileRatingDisplay,
  profileRatingDisplay
} from './profile-rating-display';

const mockState = jest.fn();
const mockBlocks = jest.fn();
const mockMapped = jest.fn();
const mockExecute = jest.fn();

jest.mock('@/identity-freeze/identity-freeze', () => ({
  isIdentityOnChain: () => true
}));
jest.mock('@/identity-chain-mirror/identity-chain-mirror.db', () => ({
  identityChainMirrorDb: { getState: () => mockState() }
}));
jest.mock('@/identity-chain-mirror/completed-ratings', () => ({
  completedRatingBlocks: () => mockBlocks(),
  mappedChanges: () => mockMapped()
}));
jest.mock('@/sql-executor', () => ({
  dbSupplier: () => ({ execute: mockExecute })
}));

const row = (profile_id: string, rating: number, category = 'Art') => ({
  profile_id,
  rating,
  category,
  modified: 1
});
const base = [row('a', 11), row('b', -9), row('a', 4, 'Culture')];
describe('completed profile display', () => {
  it('replaces before grouping, removes zero, deduplicates and ranks', () => {
    const view = new ProfileRatingDisplay(base, [
      row('a', 0),
      row('b', 8),
      row('b', 8),
      row('c', -6)
    ]);
    expect(view.getRepOverviewStats({ authenticatedProfileId: 'b' })).toEqual({
      total_rep: 6,
      authenticated_user_contribution: 8,
      contributor_count: 3
    });
    expect(
      view.getRepContributorsPage({ category: null, page: 1, page_size: 1 })
    ).toMatchObject({
      next: true,
      data: [{ profile_id: 'b', contribution: 8 }]
    });
    expect(
      view.getRepCategoriesPage({
        authenticatedProfileId: null,
        page: 1,
        page_size: 2
      }).data
    ).toMatchObject([
      {
        category: 'Culture',
        total_rep: 4,
        authenticated_user_contribution: null
      },
      { category: 'Art', total_rep: 2 }
    ]);
    expect(view.received('c')).toContainEqual({
      category: 'Art',
      rating: 2,
      contributor_count: 2,
      rater_contribution: -6
    });
    expect(view.total('a', 'Art')).toBe(0);
    expect(
      view.getTopRepContributorsByCategories({
        categories: ['Art'],
        topContributorsLimit: 1
      })
    ).toMatchObject([{ category: 'Art', profile_id: 'b' }]);
  });
  it('keeps differently cased category keys separate through removal', () => {
    const view = new ProfileRatingDisplay(
      [row('a', 4, 'Art'), row('a', 8, 'art'), row('b', 3, 'Art')],
      [row('a', 0, 'Art'), row('a', 9, 'art')]
    );
    expect(view.total('a', 'Art')).toBe(0);
    expect(view.total('a', 'art')).toBe(9);
    expect(view.total(null, 'ART')).toBe(0);
    expect(view.categories('a')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'Art', total_rep: 3 }),
        expect.objectContaining({ category: 'art', total_rep: 9 })
      ])
    );
    expect(
      view.getTopRepContributorsByCategories({
        categories: ['Art', 'art'],
        topContributorsLimit: 1
      })
    ).toMatchObject([
      { category: 'Art', profile_id: 'b', contribution: 3 },
      { category: 'art', profile_id: 'a', contribution: 9 }
    ]);
  });
  it('discards a reorged suffix and never mutates finalized data', () => {
    const cic = [row('a', 10, 'CIC')];
    const viewer = { authenticatedProfileId: 'a' };
    expect(
      new ProfileRatingDisplay(cic, [row('a', -4, 'CIC')]).getCicOverviewStats(
        viewer
      ).total_cic
    ).toBe(-4);
    expect(
      new ProfileRatingDisplay(cic, []).getCicOverviewStats(viewer).total_cic
    ).toBe(10);
  });
});

it('copies nested contributor totals without changing the shared profile', () => {
  const scores = new ContributorScores();
  const profile = {
    id: 'a',
    cic: 1,
    rep: 25,
    tdh: 0,
    level: 1
  } as Parameters<ContributorScores['display']>[0];
  scores.capture(new Map([['a', 0]]), new Map([['a', -8]]));
  expect(scores.display(profile)).toEqual({
    ...profile,
    cic: 0,
    rep: -8,
    level: 0
  });
  expect(profile).toMatchObject({ rep: 25, level: 1 });
  expect(scores.display({ ...profile, is_anonymous: true }).cic).toBe(1);
});

it('updates contributor level with REP and TDH only when REP changes', () => {
  const scores = new ContributorScores();
  const profile = {
    id: 'a',
    cic: 1,
    rep: 24,
    tdh: 0,
    xtdh: 100,
    level: 0
  } as Parameters<ContributorScores['display']>[0];
  scores.capture(new Map(), new Map([['a', 25]]));
  expect(scores.display(profile)).toMatchObject({ rep: 25, level: 1 });
  expect(scores.display({ ...profile, tdh: 25 }).level).toBe(2);
  scores.capture(new Map([['a', 8]]), new Map());
  expect(scores.display({ ...profile, level: 3 })).toMatchObject({
    cic: 8,
    rep: 24,
    level: 3
  });
  expect(scores.display(profile)).toEqual({ ...profile, cic: 8 });
});

describe('completed rating input bounds', () => {
  const state = {
    chain_id: 'network',
    next_height: 7,
    sync_phase: null,
    events_rebuild_height: null
  };
  const capture = jest.fn();
  const read = () => profileRatingDisplay('target', 'incoming', 'REP', capture);
  const rows = (length: number) =>
    Array.from({ length }, (_, i) => row(String(i), 1));

  beforeEach(() => {
    jest.resetAllMocks();
    mockState.mockResolvedValue(state);
    mockBlocks.mockResolvedValue([{ records: [{}] }]);
    mockMapped.mockResolvedValue({
      changes: [
        {
          matter: 'REP',
          rater: 'a',
          target: 'b',
          categoryId: 'art',
          height: 7,
          blockTimeMs: 1,
          value: 0
        }
      ],
      mapped: new Map([
        ['a', '0'],
        ['b', 'target']
      ]),
      categoryNames: new Map([['art', 'Art']]),
      totals: new Map()
    });
  });

  it('does not read a branch during an active rebuild', async () => {
    mockState.mockResolvedValue({ ...state, events_rebuild_height: 0 });
    expect(await read()).toBeNull();
    expect(mockBlocks).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('discards the overlay if a rebuild starts during the read', async () => {
    mockState.mockResolvedValueOnce(state).mockResolvedValueOnce({
      ...state,
      events_rebuild_height: 6
    });
    mockExecute.mockResolvedValue(base);
    expect(await read()).toBeNull();
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
  });

  it('uses the overall REP badge for two categories in one block', async () => {
    const target = { targetKind: 1, target: 'b', matterCode: 1 };
    const key = (category: string) => totalKeyOf({ ...target, category });
    const block = new Map([
      [key('art'), 3],
      [key('music'), 8],
      [key('0x' + 'ff'.repeat(32)), 25]
    ]);
    mockMapped.mockResolvedValue({
      changes: ['art', 'music'].map((category) => ({
        ...target,
        matter: 'REP',
        rater: 'a',
        category,
        categoryId: category,
        height: 7,
        blockTimeMs: 1,
        value: 1
      })),
      mapped: new Map([['b', 'contributor']]),
      totals: new Map([[7, block]])
    });
    await read();
    expect(capture).toHaveBeenCalledWith(
      new Map(),
      new Map([['contributor', 25]])
    );
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('removes a rating from an exactly full base before counting', async () => {
    mockBlocks.mockResolvedValue([{ records: Array.from({ length: 10_000 }) }]);
    mockExecute.mockResolvedValue(rows(10_000));
    const display = await read();
    expect(mockExecute).toHaveBeenCalledWith(
      expect.stringContaining('limit :limitPlusOne'),
      { profileId: 'target', matter: 'REP', limitPlusOne: 10_001 }
    );
    expect(display?.total(null, null)).toBe(9999);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('keeps large outgoing REP complete across categories', async () => {
    mockExecute.mockResolvedValue([row('target', 1), ...rows(24_999)]);
    const display = await profileRatingDisplay('0', 'outgoing', 'REP', capture);
    expect(display?.total(null, null)).toBe(24_999);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('falls back before merging a deletion into an oversized base', async () => {
    mockExecute.mockResolvedValue([row('target', 1), ...rows(25_000)]);
    await expect(
      profileRatingDisplay('0', 'outgoing', 'REP', capture)
    ).resolves.toBeNull();
    expect(mockExecute).toHaveBeenCalledWith(
      expect.stringContaining('rater_profile_id=:profileId'),
      { profileId: '0', matter: 'REP', limitPlusOne: 25_001 }
    );
    expect(capture).not.toHaveBeenCalled();
  });

  it('bounds combined records across blocks before mapping principals', async () => {
    mockBlocks.mockResolvedValue([
      { records: Array.from({ length: 10_000 }) },
      { records: [{}] }
    ]);
    await expect(read()).resolves.toBeNull();
    expect(mockMapped).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('rechecks the cursor even for badge-only changes', async () => {
    mockState.mockResolvedValueOnce(state).mockResolvedValueOnce({
      ...state,
      next_height: 8
    });
    await expect(
      profileRatingDisplay('target', 'incoming', 'CIC', capture)
    ).resolves.toBeNull();
    expect(mockState).toHaveBeenCalledTimes(2);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });
});
