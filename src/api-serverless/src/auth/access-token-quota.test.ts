import { createHash } from 'node:crypto';
import type { VerifiedCallback } from 'passport-jwt';
import { createAccessTokenStrategy } from './access-token-strategy';
import * as wallet from './access-token-wallet';

// Exercise the actual callback with synthetic, already-verified claims. The
// mock transport never reads an authorization header or verifies a token.
let mockVerify: (payload: unknown, done: VerifiedCallback) => void;
jest.mock('passport-jwt', () => ({
  ExtractJwt: { fromAuthHeaderAsBearerToken: jest.fn() },
  Strategy: jest.fn((_options: unknown, verify: typeof mockVerify) => {
    mockVerify = verify;
  })
}));

it('passes the exact validated claims object with its legacy quota key to Passport', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const payload = { sub: '0x' + '12'.repeat(20), exp: 100, id };
  const parse = jest.spyOn(wallet, 'getAccessTokenClaimsOrNull');
  try {
    createAccessTokenStrategy('unused');
    const done = jest.fn();
    mockVerify(payload, done);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
    const [error, user] = done.mock.calls[0];
    expect(error).toBeNull();
    expect(user).toBe(parse.mock.results[0].value);
    expect(wallet.getLegacyQuotaKey(user)).toBe(
      createHash('sha256').update(id).digest('hex')
    );
    expect(wallet.getLegacyQuotaKey({ ...user })).toBeNull();
  } finally {
    parse.mockRestore();
  }
});
