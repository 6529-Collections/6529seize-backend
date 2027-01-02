import { handleRedeemRefreshToken } from './legacy-auth.handlers';
describe('retired refresh tokens', () => {
  it.each([{}, { token: 'ab'.repeat(64) }, { token: null }])(
    'rejects redemption unconditionally',
    (body) => {
      expect(() => handleRedeemRefreshToken({ body })).toThrow(
        'Legacy authentication retired'
      );
    }
  );
});
