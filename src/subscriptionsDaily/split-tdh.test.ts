import { splitTdh } from './split-tdh';
const a = '0x' + 'a'.repeat(40),
  b = '0x' + 'b'.repeat(40),
  c = '0x' + 'c'.repeat(40);
function fixture() {
  const read = {
    at: 'finalized',
    network: '0x' + 'a'.repeat(64),
    root: '0x' + 'b'.repeat(64),
    height: 15,
    finalizedHeight: 16
  };
  const level = { tdhDay: 12, tdh: '500' };
  const wallet = {
    day: 12,
    wallet: c,
    leaf: { wallet: c, walletTdh: '34' } as {
      wallet: string;
      walletTdh: string;
    } | null
  };
  const gateway = {
    getTdh: jest.fn(async (q?: { wallet: string }) => ({
      read,
      data: q ? wallet : { day: 12, listsHeld: true }
    })),
    getIdentityByWallet: jest.fn(async (w: string) =>
      w === a ? { wallets: [b, a], level } : null
    )
  };
  return {
    wallet,
    level,
    gateway,
    run: (keys = [a + '-' + b, c]) =>
      splitTdh(
        keys,
        gateway as unknown as NonNullable<Parameters<typeof splitTdh>[1]>
      )
  };
}
it('compares both successors at one height and only reads for splits', async () => {
  const { gateway, run, wallet } = fixture();
  expect(await run([])).toEqual(new Map());
  expect(gateway.getTdh).not.toHaveBeenCalled();
  expect(await run()).toEqual(
    new Map([
      [a + '-' + b, 500],
      [c, 34]
    ])
  );
  expect(gateway.getIdentityByWallet).toHaveBeenCalledWith(
    a,
    expect.objectContaining({ height: 15 })
  );
  expect(gateway.getTdh).toHaveBeenCalledWith(
    { wallet: c },
    expect.objectContaining({ height: 15 })
  );
  wallet.leaf = null;
  expect((await run()).get(c)).toBe(0);
});
it('does not choose a subscription owner from mismatched or missing chain data', async () => {
  const { run, wallet, level } = fixture();
  await expect(run([a])).rejects.toThrow();
  await expect(run([b + '-' + c])).rejects.toThrow();
  wallet.day = 11;
  await expect(run()).rejects.toThrow();
  wallet.day = 12;
  wallet.leaf!.wallet = b;
  await expect(run()).rejects.toThrow();
  wallet.leaf!.wallet = c;
  level.tdhDay = 11;
  await expect(run()).rejects.toThrow();
  level.tdhDay = 12;
  level.tdh = 'invalid';
  await expect(run()).rejects.toThrow();
});
