import { UnauthorisedException } from '@/exceptions';
import { authDb } from './auth.db';
import { assertSessionRoleStillGranted } from './auth-session-v2';
import { hasLiveAccessSession } from './live-access-token';
import type { AccessTokenClaims } from './access-token-wallet';

jest.mock('./auth.db', () => ({
  authDb: { getActiveAccessSession: jest.fn() }
}));
jest.mock('./auth-session-v2', () => ({
  assertSessionRoleStillGranted: jest.fn()
}));
const load = jest.mocked(authDb.getActiveAccessSession);
const grant = jest.mocked(assertSessionRoleStillGranted);
const wallet = '0x' + 'ab'.repeat(20);
const claims: AccessTokenClaims = {
  wallet,
  role: undefined,
  exp: Math.floor(Date.now() / 1000) + 300,
  clientType: 'web',
  sessionId: '7d0f5b5e-2c1c-4c2e-9d4b-0b3a1a2c3d4e',
  binding: 'siwe'
};
const session = {
  address: wallet,
  role: null,
  client_type: 'web',
  signature_format: 'siwe'
} as const;
beforeEach(() => {
  jest.resetAllMocks();
  load.mockResolvedValue(session);
});
it('reads the current session even for a previously accepted JWT', async () => {
  await expect(hasLiveAccessSession(claims)).resolves.toBe(true);
  expect(load).toHaveBeenCalledWith(claims.sessionId);
  expect(grant).not.toHaveBeenCalled();
  load.mockResolvedValue(null);
  await expect(hasLiveAccessSession(claims)).resolves.toBe(false);
});
it.each<Partial<AccessTokenClaims>>([
  { wallet: '0x' + 'cd'.repeat(20) },
  { clientType: 'desktop' },
  { role: 'other' },
  { binding: 'share' },
  { exp: 1 }
])('rejects mismatched or expired claims %j', async (change) => {
  await expect(hasLiveAccessSession({ ...claims, ...change })).resolves.toBe(
    false
  );
});
it('rejects a missing role and rechecks an existing grant', async () => {
  load.mockResolvedValue({ ...session, role: 'owner' });
  await expect(hasLiveAccessSession(claims)).resolves.toBe(false);
  const delegated = { ...claims, role: 'owner' };
  await expect(hasLiveAccessSession(delegated)).resolves.toBe(true);
  expect(grant).toHaveBeenCalledWith(wallet, 'owner');
  grant.mockRejectedValueOnce(new UnauthorisedException('revoked'));
  await expect(hasLiveAccessSession(delegated)).resolves.toBe(false);
});
it('keeps older V2 rows with an unrecorded binding usable', async () => {
  load.mockResolvedValue({ ...session, signature_format: null });
  const { binding: _binding, ...unbound } = claims;
  await expect(hasLiveAccessSession(unbound)).resolves.toBe(true);
});
