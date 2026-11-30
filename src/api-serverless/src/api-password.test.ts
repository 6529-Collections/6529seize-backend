import fc from 'fast-check';
import { timingSafeEqual } from 'node:crypto';
import { apiPasswordDigests, matchesApiPassword } from './api-password';

jest.mock('node:crypto', () => {
  const actual = jest.requireActual('node:crypto');
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) };
});

describe('matchesApiPassword', () => {
  const digests = apiPasswordDigests('first-secret,second');

  it.each(['first-secret', 'second'])('accepts configured password %s', (p) => {
    expect(matchesApiPassword(p, digests)).toBe(true);
  });

  it.each([
    'first',
    'first-secret,second',
    'second ',
    'SECOND',
    'x'.repeat(10_000)
  ])('rejects %s', (supplied) => {
    expect(matchesApiPassword(supplied, digests)).toBe(false);
  });

  it.each([undefined, null, '', ['second'], 42])(
    'rejects a missing or non-string header %p',
    (supplied) => {
      expect(matchesApiPassword(supplied, digests)).toBe(false);
    }
  );

  it('rejects everything when no password is configured', () => {
    expect(apiPasswordDigests(undefined)).toEqual([]);
    expect(apiPasswordDigests('')).toEqual([]);
    expect(matchesApiPassword('anything', apiPasswordDigests(''))).toBe(false);
  });

  it('never accepts an empty header through an empty configured entry', () => {
    expect(matchesApiPassword('', apiPasswordDigests('a,,b'))).toBe(false);
  });

  it('matches exactly the configured passwords', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.string({ minLength: 1 }).filter((p) => !p.includes(',')),
          { minLength: 1, maxLength: 5 }
        ),
        fc.string({ minLength: 1 }),
        (passwords, supplied) => {
          const configured = apiPasswordDigests(passwords.join(','));
          expect(matchesApiPassword(supplied, configured)).toBe(
            passwords.includes(supplied)
          );
        }
      )
    );
  });

  it('compares equal-length digests against every configured password', () => {
    const compare = jest.mocked(timingSafeEqual);
    compare.mockClear();
    expect(matchesApiPassword('first-secret', digests)).toBe(true);
    expect(compare).toHaveBeenCalledTimes(digests.length);
    for (const [a, b] of compare.mock.calls) {
      expect(a.byteLength).toBe(32);
      expect(b.byteLength).toBe(32);
    }
  });
});
