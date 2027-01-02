import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { chainWalletTdhs, chainTdh, submissionTdh } from './chain-tdh';

const read = {
  height: 51,
  finalizedHeight: 53,
  network: 'chain',
  at: 'finalized'
};
const wallets = Array.from(
  { length: 7 },
  (_, i) => '0x' + (1000 + i).toString(16).padStart(40, '0')
);
const answer = (wallet: string, amount: string | null) => ({
  data: {
    wallet,
    day: 20819,
    leaf: amount === null ? null : { wallet, walletTdh: amount }
  },
  read
});

describe('TDH from the finalized wallet list', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('uses the finalized profile amount for a signer and the wallet leaf only when unlinked', async () => {
    const get = jest.spyOn(identityReadsGatewayClient, 'getIdentityByWallet');
    const raw = jest.spyOn(identityReadsGatewayClient, 'getTdh');
    for (const tdh of ['0', '7000']) {
      get.mockResolvedValueOnce({
        wallets,
        level: { tdh, tdhDay: 20819 }
      } as never);
      expect(await submissionTdh(wallets[0])).toBe(Number(tdh));
    }
    get.mockResolvedValueOnce({ wallets } as never);
    await expect(submissionTdh(wallets[0])).rejects.toThrow();
    expect(raw).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(null);
    raw.mockResolvedValueOnce(answer(wallets[0], '100') as never);
    expect(await submissionTdh(wallets[0])).toBe(100);
  });
  it('reads all seven wallets at one pin and respects missing leaves and zero', async () => {
    const get = jest.spyOn(identityReadsGatewayClient, 'getTdh');
    wallets.forEach((w, i) =>
      get.mockResolvedValueOnce(answer(w, i === 1 ? null : String(i)) as never)
    );
    expect(
      await chainWalletTdhs([...wallets, wallets[0].toUpperCase()], 20819)
    ).toEqual(Object.fromEntries(wallets.map((w, i) => [w, i === 1 ? 0 : i])));
    expect(get).toHaveBeenCalledTimes(7);
    for (const w of wallets.slice(1))
      expect(get).toHaveBeenCalledWith(
        { wallet: w },
        { network: 'chain', height: 51 }
      );
  });
  it.each([undefined, null, '', '-1', '0.5', '1e3', '9007199254740992'])(
    'rejects %p instead of reporting zero',
    (value) => {
      expect(() => chainTdh(value)).toThrow('temporarily unavailable');
    }
  );
  it.each([
    null,
    answer(wallets[1], '12'),
    { ...answer(wallets[0], '12'), read: { ...read, height: 54 } },
    { ...answer(wallets[0], '12'), data: { wallet: wallets[0], day: 20819 } },
    {
      ...answer(wallets[0], '12'),
      data: { ...answer(wallets[0], '12').data, day: 20818 }
    }
  ])('never assembles a partial or mixed-day result %#', async (value) => {
    jest
      .spyOn(identityReadsGatewayClient, 'getTdh')
      .mockResolvedValueOnce(value as never);
    await expect(chainWalletTdhs(wallets, 20819)).rejects.toThrow(
      'temporarily unavailable'
    );
  });
});
