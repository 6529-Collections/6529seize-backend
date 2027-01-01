import fc from 'fast-check';
import { participatoryDropRatings } from './drops.mappers';

const tallies = fc.record({
  tally: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  total_number_of_voters: fc.nat({ max: 1000 }),
  unboarded_rating: fc.integer({ min: -1_000_000, max: 1_000_000 })
});
const rates = fc.record({
  current: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  prediction: fc.integer({ min: -1_000_000, max: 1_000_000 })
});

describe('participatoryDropRatings', () => {
  it('takes the board rates when the drop has a board row', () => {
    fc.assert(
      fc.property(tallies, rates, (tally, rate) => {
        expect(participatoryDropRatings(tally, rate)).toEqual({
          realtime_rating: tally.tally,
          rating: rate.current,
          rating_prediction: rate.prediction
        });
      })
    );
  });

  it("takes the tally's rating for no board row, and its total as realtime", () => {
    fc.assert(
      fc.property(tallies, (tally) => {
        expect(participatoryDropRatings(tally, undefined)).toEqual({
          realtime_rating: tally.tally,
          rating: tally.unboarded_rating,
          rating_prediction: tally.unboarded_rating
        });
      })
    );
  });

  it('reads zero for a drop with no votes', () => {
    expect(participatoryDropRatings(undefined, undefined)).toEqual({
      realtime_rating: 0,
      rating: 0,
      rating_prediction: 0
    });
  });
});
