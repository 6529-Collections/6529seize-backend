import { HELP_BOT_CREDIT_CATEGORY } from '@/help-bot/help-bot.config';
import {
  CHAIN_RATING_LOG_ID_PREFIX,
  chainRatingLogId,
  MAX_RATING,
  RatingEventForLog,
  ratingLogOf
} from './rating-activity-logs';

const RATER = '0x' + 'a1'.repeat(32);
const TARGET = '0x' + 'b2'.repeat(32);
const RATER_PROFILE = '00000000-0000-4000-8000-00000000aaaa';
const TARGET_PROFILE = '00000000-0000-4000-8000-00000000bbbb';
const BLOCK_TIME = 1_764_633_600_000;

function event(other: Partial<RatingEventForLog> = {}): RatingEventForLog {
  return {
    height: 48822,
    block_time_ms: BLOCK_TIME,
    rater_principal: RATER,
    rater_profile_id: RATER_PROFILE,
    target_principal: TARGET,
    target_profile_id: TARGET_PROFILE,
    matter: 'REP',
    matter_category: 'Kind',
    old_rating: 0,
    new_rating: 1739,
    origin: 'OPERATION',
    ...other
  };
}

describe('chainRatingLogId', () => {
  it('is the height, then 40 hex of the sha256 of the height, rater, target, matter and category', () => {
    // Pinned: a changed id would log every event a second time.
    expect(chainRatingLogId(event())).toBe(
      'chain-rating:48822:2b7294f4f15b15b8f51badd7d859a757322e89c4'
    );
    expect(
      chainRatingLogId(event()).startsWith(CHAIN_RATING_LOG_ID_PREFIX)
    ).toBe(true);
  });

  it('is the same for the same event, however the database returns its height', () => {
    expect(chainRatingLogId(event({ height: '48822' }))).toBe(
      chainRatingLogId(event())
    );
  });

  it('differs for each part of the event', () => {
    const ids = [
      event(),
      event({ height: 48823 }),
      event({ rater_principal: TARGET, target_principal: RATER }),
      event({ matter_category: 'Brave' }),
      event({ matter: 'CIC', matter_category: '' })
    ].map(chainRatingLogId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("uses CIC's category as stored (''), not the logged 'CIC'", () => {
    const cic = event({ matter: 'CIC', matter_category: '' });
    expect(chainRatingLogId(cic)).not.toBe(
      chainRatingLogId({ ...cic, matter_category: 'CIC' })
    );
    expect(ratingLogOf(cic)).toMatchObject({
      log: { id: chainRatingLogId(cic) }
    });
  });

  it('fits the log id column (100 characters) at any height a bigint holds', () => {
    expect(
      chainRatingLogId(event({ height: '9223372036854775807' })).length
    ).toBeLessThanOrEqual(100);
  });
});

describe('ratingLogOf', () => {
  it("logs a rater's own rating set as 6529.io's rating writes did", () => {
    expect(ratingLogOf(event({ old_rating: 5 }))).toEqual({
      log: {
        id: chainRatingLogId(event()),
        profile_id: RATER_PROFILE,
        target_id: TARGET_PROFILE,
        contents: JSON.stringify({
          old_rating: 5,
          new_rating: 1739,
          rating_matter: 'REP',
          rating_category: 'Kind',
          change_reason: 'USER_EDIT'
        }),
        type: 'RATING_EDIT',
        proxy_id: null,
        additional_data_1: 'REP',
        additional_data_2: 'Kind',
        created_at: new Date(BLOCK_TIME)
      }
    });
  });

  it('logs a cap cut as LOST_TDH, as the over rates loop did', () => {
    const it = ratingLogOf(
      event({ origin: 'CAP_CUT', old_rating: 10, new_rating: 4 })
    );
    expect('log' in it && JSON.parse(it.log.contents)).toEqual({
      old_rating: 10,
      new_rating: 4,
      rating_matter: 'REP',
      rating_category: 'Kind',
      change_reason: 'LOST_TDH'
    });
  });

  it('logs a removal with its new rating 0', () => {
    const it = ratingLogOf(event({ old_rating: 7, new_rating: 0 }));
    expect('log' in it && JSON.parse(it.log.contents)).toMatchObject({
      old_rating: 7,
      new_rating: 0
    });
  });

  it("logs CIC with 6529.io's category, 'CIC'", () => {
    const it = ratingLogOf(
      event({ matter: 'CIC', matter_category: '', new_rating: -3 })
    );
    expect(it).toMatchObject({
      log: { additional_data_1: 'CIC', additional_data_2: 'CIC' }
    });
    expect('log' in it && JSON.parse(it.log.contents)).toMatchObject({
      rating_matter: 'CIC',
      rating_category: 'CIC',
      new_rating: -3
    });
  });

  it("takes the database's numbers as strings", () => {
    const it = ratingLogOf(
      event({
        height: '48822',
        block_time_ms: String(BLOCK_TIME),
        old_rating: '2',
        new_rating: '-4'
      })
    );
    expect(it).toMatchObject({
      log: { id: chainRatingLogId(event()), created_at: new Date(BLOCK_TIME) }
    });
    expect('log' in it && JSON.parse(it.log.contents)).toMatchObject({
      old_rating: 2,
      new_rating: -4
    });
  });

  it.each([
    ['the import', { origin: 'IMPORT' }, 'import'],
    ['an UNKNOWN origin', { origin: 'UNKNOWN' }, 'unknown'],
    ['an origin the log does not know', { origin: 'SOMETHING' }, 'unknown'],
    ['an unmapped rater', { rater_profile_id: null }, 'unmapped'],
    ['an unmapped target', { target_profile_id: null }, 'unmapped'],
    [
      "the help bot's credit category",
      { matter_category: HELP_BOT_CREDIT_CATEGORY },
      'help_bot_credit'
    ],
    [
      "the help bot's credit category, in another case",
      { matter_category: HELP_BOT_CREDIT_CATEGORY.toUpperCase() },
      'help_bot_credit'
    ],
    ['REP without a category', { matter_category: '' }, 'matter'],
    ['another matter', { matter: 'WAVE_REP' }, 'matter'],
    [
      'a new value past ratings.rating',
      { new_rating: MAX_RATING + 1 },
      'out_of_range'
    ],
    [
      'an old value past ratings.rating',
      { old_rating: -MAX_RATING - 1 },
      'out_of_range'
    ],
    ['a value that is not a number', { new_rating: 'x' }, 'out_of_range']
  ] as [string, Partial<RatingEventForLog>, string][])(
    'leaves out %s',
    (_name, other, skipped) => {
      expect(ratingLogOf(event(other))).toEqual({ skipped });
    }
  );

  it('keeps the bounds of ratings.rating', () => {
    expect(
      ratingLogOf(event({ old_rating: -MAX_RATING, new_rating: MAX_RATING }))
    ).toHaveProperty('log');
  });
});
