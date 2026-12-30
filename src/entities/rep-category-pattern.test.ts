import * as fc from 'fast-check';
import { REP_CATEGORY_PATTERN } from './IAbusivenessDetectionResult';

const matches = (text: string): boolean => REP_CATEGORY_PATTERN.test(text);

// The full allowed alphabet, and the subset allowed in first position.
const TAIL_CHARS = [
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split(''),
  '?',
  '!',
  ',',
  '.',
  "'",
  '(',
  ')',
  ' ',
  '-',
  'é',
  'Ω',
  '木'
];
const HEAD_CHARS = TAIL_CHARS.filter((c) => c !== '-');

describe('REP_CATEGORY_PATTERN', () => {
  describe('dashes are allowed anywhere except first position', () => {
    it.each([
      'Solidity-Dev',
      'web3-native builder',
      'E-mail wizardry',
      'state-of-the-art',
      'A-',
      'trailing dash-',
      'double--dash',
      'a - b'
    ])('accepts "%s"', (text) => {
      expect(matches(text)).toBe(true);
    });

    it.each([
      '-Unreliable',
      '- padded start',
      '-',
      '--',
      '-- SQL comment lookalike',
      '-1000 fake negative rep'
    ])('rejects leading dash "%s"', (text) => {
      expect(matches(text)).toBe(false);
    });
  });

  describe('spreadsheet formula-injection triggers are rejected in first position', () => {
    // A leading -, =, +, @ or tab makes spreadsheet software treat an
    // exported cell as a formula. The dash is the one we newly allow
    // mid-string, so first position must stay closed; the others are
    // outside the alphabet entirely.
    it.each(['-2+3', '=SUM(A1:A9)', '+1234', '@handle', '\t=cmd'])(
      'rejects "%s"',
      (text) => {
        expect(matches(text)).toBe(false);
      }
    );
  });

  describe('separator and structure characters stay banned', () => {
    it.each([
      'web3:expert', // colon: emoji-token / key-separator collisions
      'art/photography', // slash: URL path-segment hazards
      'a\\b',
      'semi;colon',
      'ang<le>',
      'quote"double',
      'back`tick',
      'pipe|char',
      'null\0byte',
      'new\nline',
      'under_score'
    ])('rejects "%s"', (text) => {
      expect(matches(text)).toBe(false);
    });
  });

  describe('unicode dash homoglyphs stay banned', () => {
    // Only the ASCII hyphen-minus is allowed; typographic dashes would
    // create visually identical but distinct category identities.
    it.each(['en–dash', 'em—dash', 'minus−sign', 'non‑breaking'])(
      'rejects "%s"',
      (text) => {
        expect(matches(text)).toBe(false);
      }
    );
  });

  describe('length bounds still hold with dashes in play', () => {
    it('accepts a single allowed character', () => {
      expect(matches('a')).toBe(true);
    });

    it('accepts exactly 100 characters including dashes', () => {
      expect(matches(`a${'-'.repeat(99)}`)).toBe(true);
    });

    it('rejects 101 characters', () => {
      expect(matches(`a${'-'.repeat(100)}`)).toBe(false);
    });

    it('rejects the empty string', () => {
      expect(matches('')).toBe(false);
    });
  });

  describe('properties', () => {
    it('every category valid under the old pattern is still valid', () => {
      // Backward compatibility: relaxing must never invalidate existing
      // category names, which are aggregated identity keys.
      const oldPattern = new RegExp("^[\\p{L}\\p{N}?!,.'() ]{1,100}$", 'u');
      fc.assert(
        fc.property(
          fc
            .array(fc.constantFrom(...HEAD_CHARS), {
              minLength: 1,
              maxLength: 100
            })
            .map((chars) => chars.join('')),
          (text) => oldPattern.test(text) && matches(text)
        )
      );
    });

    it('no accepted string starts with a dash', () => {
      fc.assert(
        fc.property(fc.string({ minLength: 1, maxLength: 100 }), (text) => {
          if (matches(text)) {
            return !text.startsWith('-');
          }
          return true;
        })
      );
    });

    it('accepts any head char followed by any tail chars within bounds', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...HEAD_CHARS),
          fc
            .array(fc.constantFrom(...TAIL_CHARS), { maxLength: 99 })
            .map((chars) => chars.join('')),
          (head, tail) => matches(`${head}${tail}`)
        )
      );
    });
  });
});
