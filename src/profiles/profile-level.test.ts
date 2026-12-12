import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  calculateLevel,
  getLevelComponentsBorderByLevel,
  getLevelFromScore,
  LAST_SAFE_LEVEL
} from './profile-level';

type GoldenLevels = {
  readonly borders: { readonly level: number; readonly score: string }[];
  readonly cases: {
    readonly score: string;
    readonly level: number;
    readonly why?: string;
  }[];
};

const golden: GoldenLevels = JSON.parse(
  readFileSync(path.join(__dirname, 'profile-level-golden.json'), 'utf8')
);

const LAST_SAFE_BORDER = 8885382734061690;

describe('Profile Level', () => {
  it('resolves when tdh is negative', () => {
    expect(calculateLevel({ tdh: -1, rep: 0 })).toBe(0);
  });

  it('resolves when tdh is 0', () => {
    expect(calculateLevel({ tdh: 0, rep: 0 })).toBe(0);
  });

  it('resolves when tdh is 24', () => {
    expect(calculateLevel({ tdh: 24, rep: 0 })).toBe(0);
  });

  it('resolves when tdh is 10000', () => {
    expect(calculateLevel({ tdh: 10000, rep: 0 })).toBe(11);
  });

  it('resolves when tdh is 25', () => {
    expect(calculateLevel({ tdh: 25, rep: 0 })).toBe(1);
  });

  it('keeps counting levels above 100', () => {
    expect(calculateLevel({ tdh: 25000000, rep: 0 })).toBe(100);
    expect(calculateLevel({ tdh: 25999999, rep: 0 })).toBe(100);
    expect(calculateLevel({ tdh: 26000000, rep: 0 })).toBe(101);
    expect(calculateLevel({ tdh: 99999999999, rep: 0 })).toBe(311);
  });

  it('positive rep is added to TDH', () => {
    expect(calculateLevel({ tdh: 10000, rep: 50000 })).toBe(20);
  });

  it('negative rep is subtracted from TDH', () => {
    expect(calculateLevel({ tdh: 10000, rep: -9900 })).toBe(3);
  });
});

describe('getLevelFromScore', () => {
  // JS numbers hold scores exactly only as safe integers (up to 2^53 - 1).
  const isSafe = (score: string) => Number.isSafeInteger(Number(score));
  const safeCases = golden.cases.filter((it) => isSafe(it.score));
  const unsafeCases = golden.cases.filter((it) => !isSafe(it.score));

  it('covers the golden cases', () => {
    // Every border to 300, one below each, and the named cases.
    expect(golden.cases).toHaveLength(610);
    expect(safeCases).toHaveLength(606);
  });

  it.each(safeCases.map((it) => [it.score, it.level] as const))(
    'score %s is level %d',
    (score, level) => {
      expect(getLevelFromScore(Number(score))).toBe(level);
    }
  );

  it('differs from the golden cases only past the safe integers', () => {
    // A score past 2^53 - 1 reads as level 602; a negative one as level 0.
    expect(
      unsafeCases.map((it) => ({
        score: it.score,
        golden: it.level,
        level: getLevelFromScore(Number(it.score))
      }))
    ).toEqual([
      { score: '9223372036854775807', golden: 779, level: LAST_SAFE_LEVEL },
      { score: '18446744073709551615', golden: 796, level: LAST_SAFE_LEVEL },
      {
        score: '170141183460469231731687303715884105727',
        golden: 1910,
        level: LAST_SAFE_LEVEL
      },
      {
        score: '-170141183460469231731687303715884105728',
        golden: 0,
        level: 0
      }
    ]);
  });

  it('reads every score from 2^53 - 1 up as level 602', () => {
    for (const score of [
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
      1e20,
      Number.MAX_VALUE,
      Number.POSITIVE_INFINITY
    ]) {
      expect(getLevelFromScore(score)).toBe(LAST_SAFE_LEVEL);
    }
    expect(getLevelFromScore(LAST_SAFE_BORDER)).toBe(LAST_SAFE_LEVEL);
    expect(getLevelFromScore(LAST_SAFE_BORDER - 1)).toBe(LAST_SAFE_LEVEL - 1);
  });

  it('reads NaN and negative infinity as level 0', () => {
    expect(getLevelFromScore(Number.NaN)).toBe(0);
    expect(getLevelFromScore(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('places a fractional score by its whole part', () => {
    expect(getLevelFromScore(25999999.5)).toBe(100);
    expect(getLevelFromScore(26000000.5)).toBe(101);
  });

  it('never goes down as the score goes up', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1000, max: Number.MAX_SAFE_INTEGER }),
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        (score, step) => {
          const higher = Math.min(score + step, Number.MAX_SAFE_INTEGER);
          expect(getLevelFromScore(higher)).toBeGreaterThanOrEqual(
            getLevelFromScore(score)
          );
        }
      )
    );
  });
});

describe('getLevelComponentsBorderByLevel', () => {
  it('has the golden borders for levels 0 to 300', () => {
    expect(golden.borders).toHaveLength(301);
  });

  it.each(golden.borders.map((it) => [it.level, it.score] as const))(
    'level %d starts at %s',
    (level, score) => {
      expect(getLevelComponentsBorderByLevel(level)).toBe(Number(score));
    }
  );

  it('ends at level 602, the last border that is a safe integer', () => {
    expect(LAST_SAFE_LEVEL).toBe(602);
    expect(getLevelComponentsBorderByLevel(LAST_SAFE_LEVEL)).toBe(
      LAST_SAFE_BORDER
    );
    expect(getLevelComponentsBorderByLevel(LAST_SAFE_LEVEL + 1)).toBe(
      Number.MAX_SAFE_INTEGER
    );
    expect(getLevelComponentsBorderByLevel(100000)).toBe(
      Number.MAX_SAFE_INTEGER
    );
  });

  it('returns negative levels unchanged', () => {
    expect(getLevelComponentsBorderByLevel(-1)).toBe(-1);
    expect(getLevelComponentsBorderByLevel(-100)).toBe(-100);
  });

  it('is the inverse of getLevelFromScore at every border', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: LAST_SAFE_LEVEL }), (level) => {
        const border = getLevelComponentsBorderByLevel(level);
        expect(getLevelFromScore(border)).toBe(level);
        expect(getLevelFromScore(border - 1)).toBe(level - 1);
      })
    );
  });
});

/**
 * The chain's level rule, crates/chain-exec/src/levels.rs on the validator's
 * release/0.31.11: the table to level 100, then
 * minScore(L) = minScore(L - 1) + floor(minScore(L - 1) / 25), with no top.
 */
describe('agreement with the chain level rule', () => {
  // minScore of levels 100 to 140, from the chain's rule.
  const CHAIN_MIN_SCORES: readonly (readonly [number, number])[] = [
    [100, 25_000_000],
    [101, 26_000_000],
    [102, 27_040_000],
    [103, 28_121_600],
    [104, 29_246_464],
    [105, 30_416_322],
    [106, 31_632_974],
    [107, 32_898_292],
    [108, 34_214_223],
    [109, 35_582_791],
    [110, 37_006_102],
    [111, 38_486_346],
    [112, 40_025_799],
    [113, 41_626_830],
    [114, 43_291_903],
    [115, 45_023_579],
    [116, 46_824_522],
    [117, 48_697_502],
    [118, 50_645_402],
    [119, 52_671_218],
    [120, 54_778_066],
    [121, 56_969_188],
    [122, 59_247_955],
    [123, 61_617_873],
    [124, 64_082_587],
    [125, 66_645_890],
    [126, 69_311_725],
    [127, 72_084_194],
    [128, 74_967_561],
    [129, 77_966_263],
    [130, 81_084_913],
    [131, 84_328_309],
    [132, 87_701_441],
    [133, 91_209_498],
    [134, 94_857_877],
    [135, 98_652_192],
    [136, 102_598_279],
    [137, 106_702_210],
    [138, 110_970_298],
    [139, 115_409_109],
    [140, 120_025_473]
  ];

  it('steps each level above 100 by a 25th of the one before, rounded down', () => {
    for (let i = 1; i < CHAIN_MIN_SCORES.length; i++) {
      const [level, minScore] = CHAIN_MIN_SCORES[i];
      const [previousLevel, previous] = CHAIN_MIN_SCORES[i - 1];
      expect(level).toBe(previousLevel + 1);
      expect(minScore).toBe(previous + Math.floor(previous / 25));
    }
  });

  it.each(CHAIN_MIN_SCORES)(
    'level %d starts at the chain minScore %d',
    (level, minScore) => {
      expect(getLevelComponentsBorderByLevel(level)).toBe(minScore);
      expect(getLevelFromScore(minScore)).toBe(level);
      expect(getLevelFromScore(minScore - 1)).toBe(level - 1);
      expect(getLevelFromScore(minScore + 1)).toBe(level);
    }
  );

  it('places the first borders above 100', () => {
    expect(getLevelFromScore(24_999_999)).toBe(99);
    expect(getLevelFromScore(25_000_000)).toBe(100);
    expect(getLevelFromScore(25_999_999)).toBe(100);
    expect(getLevelFromScore(26_000_000)).toBe(101);
    expect(getLevelFromScore(27_039_999)).toBe(101);
    expect(getLevelFromScore(27_040_000)).toBe(102);
  });

  it('gives level 134 for TDH 91,020,040 and REP 4,952,055', () => {
    // A real identity's TDH and REP on 12 Dec, the same on 6529.io and the
    // chain; the chain gives it level 134.
    expect(calculateLevel({ tdh: 91_020_040, rep: 4_952_055 })).toBe(134);
    expect(getLevelFromScore(95_972_095)).toBe(134);
  });

  it('matches the chain test vectors for every safe integer score', () => {
    // levels.rs `the_borders_above_100`, (score, level).
    for (const [score, level] of [
      [24_999_999, 99],
      [25_000_000, 100],
      [25_999_999, 100],
      [26_000_000, 101],
      [27_039_999, 101],
      [27_040_000, 102],
      [30_416_321, 104],
      [30_416_322, 105],
      [37_006_101, 109],
      [37_006_102, 110],
      [50_645_402, 118],
      [177_667_015, 150],
      [250_000_000, 158],
      [1_000_000_000, 194],
      [1_262_623_143, 199],
      [1_262_623_144, 200],
      [63_768_715_854, 300],
      [1_000_000_000_000, 370],
      [Number.MAX_SAFE_INTEGER, 602],
      [8_885_382_734_061_690, 602]
    ]) {
      expect(getLevelFromScore(score)).toBe(level);
    }
  });

  it('reads a score past 2^53 - 1 as level 602, below the chain level', () => {
    // The chain counts on in 128-bit integers (2^63 - 1 is its level 779).
    // A JS number holds no such score exactly, and none comes near it.
    expect(getLevelFromScore(Number('9223372036854775807'))).toBe(602);
    expect(getLevelFromScore(1e30)).toBe(602);
  });
});
