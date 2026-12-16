import {
  ContributorScores,
  ProfileRatingDisplay
} from './profile-rating-display';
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
  const profile = { id: 'a', cic: 1, rep: 2 } as Parameters<
    ContributorScores['display']
  >[0];
  scores.capture(new Map([['a', 0]]), new Map([['a', -8]]));
  expect(scores.display(profile)).toEqual({ ...profile, cic: 0, rep: -8 });
  expect(profile.rep).toBe(2);
  expect(scores.display({ ...profile, is_anonymous: true }).cic).toBe(1);
});
