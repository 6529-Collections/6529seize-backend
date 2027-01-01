import {
  identityReadsFromChain,
  chainIdentityReads
} from '@/identity-chain-mirror/chain-identity-reads';
import { IdentityFetcher } from './identity.fetcher';

jest.mock('@/identity-chain-mirror/chain-tdh', () => ({
  chainWalletTdhs: jest.fn(async ([wallet]: string[]) => ({ [wallet]: 6271 }))
}));

jest.mock('@/identity-chain-mirror/chain-identity-reads', () => ({
  identityReadsFromChain: jest.fn(() => true),
  chainIdentityReads: { byWallet: jest.fn(async () => null) }
}));

jest.mock('@/identity-freeze/identity-freeze', () => ({
  isIdentityOnChain: () => true
}));

describe('IdentityFetcher with identities read from the chain', () => {
  it('reads public wallet TDH after switch-on even if login uses its local mirror', async () => {
    jest.mocked(identityReadsFromChain).mockReturnValue(false);
    try {
      const wallet = '0x' + '0b'.repeat(20);
      const getIdentityByWallet = jest.fn(async () => null);
      const fetcher = new IdentityFetcher(
        { getIdentityByWallet } as never,
        {} as never,
        {} as never,
        {} as never,
        () => ({ resolveName: jest.fn() }),
        { findByProfileIds: jest.fn() }
      );
      const key = { identityKey: wallet };
      const profile = await fetcher.getIdentityAndConsolidationsByIdentityKey(
        key,
        { profileDisplay: true }
      );
      expect(profile?.tdh).toBe(6271);
      expect(getIdentityByWallet).not.toHaveBeenCalled();
      await fetcher.getIdentityAndConsolidationsByIdentityKey(key, {});
      expect(getIdentityByWallet).toHaveBeenCalledTimes(1);
    } finally {
      jest.mocked(identityReadsFromChain).mockReturnValue(true);
    }
  });

  it("answers the bare wallet while the chain's identity of it can't be placed", async () => {
    const getIdentityByWallet = jest.fn();
    const findByProfileIds = jest.fn();
    const fetcher = new IdentityFetcher(
      { getIdentityByWallet } as never,
      {} as never,
      {} as never,
      {} as never,
      () => ({ resolveName: jest.fn() }),
      { findByProfileIds }
    );
    const wallet = '0x' + '0a'.repeat(20);
    await expect(
      fetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: wallet },
        {}
      )
    ).resolves.toMatchObject({
      id: null,
      tdh: 6271,
      chain_id: null,
      handle: null,
      primary_wallet: wallet,
      consolidation_key: wallet,
      query: wallet
    });
    expect(chainIdentityReads.byWallet).toHaveBeenCalledWith(wallet);
    expect(getIdentityByWallet).not.toHaveBeenCalled();
    expect(findByProfileIds).not.toHaveBeenCalled();
    await expect(
      fetcher.getProfileIdByIdentityKey({ identityKey: wallet }, {})
    ).resolves.toBeNull();
  });
});
