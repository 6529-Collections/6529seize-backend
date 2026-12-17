import { displayIdentityScores } from './display-identity-scores';
import type { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
jest.mock('@/identity-freeze/identity-freeze', () => ({
  isIdentityOnChain: jest.fn()
}));
jest.mock('@/identity-chain-mirror/identity-chain-mirror.db', () => ({
  identityChainMirrorDb: {
    mirrorChainState: async () => ({ chainId: 'network' }),
    principalOfProfile: async () => 'principal'
  }
}));
jest.mock('@/chain-gateway/chain-gateway.client', () => ({
  identityReadsGatewayClient: { getCompletedIdentity: jest.fn() }
}));
const read = identityReadsGatewayClient.getCompletedIdentity as jest.Mock;
const final = {
  id: 'profile',
  chain_id: 'principal',
  rep: 3,
  cic: 2,
  level: 7,
  tdh: 2,
  primary_wallet: 'unchanged'
} as ApiIdentity;
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(isIdentityOnChain).mockReturnValue(true);
});
it('copies only scores from canonical state and drops a replaced branch', async () => {
  read
    .mockResolvedValueOnce({
      rep: { total: '12' },
      nic: { total: '-1' },
      level: { level: 9 },
      tdh: 1,
      primary_wallet: 'other'
    })
    .mockResolvedValueOnce({
      rep: { total: '3' },
      nic: { total: '2' },
      level: null
    });
  const before = { ...final };
  const displayed = await displayIdentityScores(final);
  expect(final).toEqual(before);
  expect(displayed).not.toBe(final);
  expect(displayed).toEqual({
    ...before,
    rep: 12,
    cic: -1,
    level: 9
  });
  expect(read).toHaveBeenCalledWith('principal', 'network');
  expect(await displayIdentityScores(final)).toEqual(final);
  expect(final.rep).toBe(3);
});
it.each([null, '', Number.MAX_SAFE_INTEGER + 1])(
  'falls back on malformed totals %p',
  async (total) => {
    read.mockResolvedValueOnce({ rep: { total }, nic: { total: '2' } });
    expect(await displayIdentityScores(final)).toBe(final);
  }
);
it('does not consult 6529 for off-chain identities', async () => {
  jest.mocked(isIdentityOnChain).mockReturnValue(false);
  expect(await displayIdentityScores(final)).toBe(final);
  expect(read).not.toHaveBeenCalled();
});
