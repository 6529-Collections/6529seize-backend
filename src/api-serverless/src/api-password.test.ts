import fc from 'fast-check';
import { timingSafeEqual } from 'node:crypto';
import {
  apiPasswords,
  MAX_API_PASSWORD_BYTES,
  matchesApiPassword
} from './api-password';

jest.mock('node:crypto', () => {
  const actual = jest.requireActual('node:crypto');
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) };
});

describe('matchesApiPassword', () => {
  const passwords = apiPasswords('first-secret,second');

  it.each(['first-secret', 'second'])('accepts configured password %s', (p) => {
    expect(matchesApiPassword(p, passwords)).toBe(true);
  });

  it.each([
    'first',
    'first-secret,second',
    'first-secret\u0000',
    'second ',
    'SECOND',
    'x'.repeat(10_000)
  ])('rejects %j', (supplied) => {
    expect(matchesApiPassword(supplied, passwords)).toBe(false);
  });

  it.each([undefined, null, '', ['second'], 42])(
    'rejects a missing or non-string header %p',
    (supplied) => {
      expect(matchesApiPassword(supplied, passwords)).toBe(false);
    }
  );

  it('rejects everything when no password is configured', () => {
    expect(apiPasswords(undefined)).toEqual([]);
    expect(apiPasswords('')).toEqual([]);
    expect(matchesApiPassword('anything', apiPasswords(''))).toBe(false);
  });

  it('never accepts an empty header through an empty configured entry', () => {
    expect(matchesApiPassword('', apiPasswords('a,,b'))).toBe(false);
  });

  it('accepts a password of the maximum length and nothing longer', () => {
    const longest = 'p'.repeat(MAX_API_PASSWORD_BYTES);
    expect(matchesApiPassword(longest, apiPasswords(longest))).toBe(true);
    expect(matchesApiPassword(`${longest}q`, apiPasswords(longest))).toBe(
      false
    );
    // Values sharing the first MAX bytes are never confused with each other.
    const tooLong = `${longest}q`;
    expect(matchesApiPassword(tooLong, apiPasswords(tooLong))).toBe(false);
    expect(matchesApiPassword(`${longest}r`, apiPasswords(tooLong))).toBe(
      false
    );
  });

  it('matches exactly the configured passwords', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.string({ minLength: 1 }).filter((p) => !p.includes(',')),
          { minLength: 1, maxLength: 5 }
        ),
        fc.string({ minLength: 1 }),
        (configured, supplied) => {
          expect(
            matchesApiPassword(supplied, apiPasswords(configured.join(',')))
          ).toBe(configured.includes(supplied));
        }
      )
    );
  });

  it('compares fixed-size buffers against every configured password', () => {
    const compare = jest.mocked(timingSafeEqual);
    compare.mockClear();
    expect(matchesApiPassword('first-secret', passwords)).toBe(true);
    expect(compare).toHaveBeenCalledTimes(passwords.length);
    for (const [a, b] of compare.mock.calls) {
      expect(a.byteLength).toBe(MAX_API_PASSWORD_BYTES);
      expect(b.byteLength).toBe(MAX_API_PASSWORD_BYTES);
    }
  });
});
