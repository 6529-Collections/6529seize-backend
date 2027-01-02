import { MEMES_CONTRACT, GRADIENT_CONTRACT } from '@/constants';
import { dailyManifest, DailyGateway, readDailyTdh } from './daily-tdh';

const id = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const address = (n: number) => '0x' + n.toString(16).padStart(40, '0');

function fixture() {
  const read = {
    network: id(1),
    height: 100,
    root: id(2),
    at: 'finalized',
    finalizedHeight: 101
  };
  const m = {
    cutoff: { number: 123 },
    day: 20,
    listsHeld: true,
    identityCount: 2,
    walletCount: 3,
    tokenCount: 2,
    walletRoot: id(3),
    tokenRoot: id(4),
    totalTdh: '42'
  };
  const record = { day: 20, head: id(5), height: 80, wallets: 2 };
  const owners = [1, 2].map((n) => ({
    wallet: address(n),
    principalId: id(8)
  }));
  const groups = [
    { cid: id(6), wallets: [address(1), address(2)], identityTdh: '40' },
    { cid: id(7), wallets: [address(3)], identityTdh: '2' }
  ];
  const wallets = groups.flatMap((g) =>
    g.wallets.map((wallet) => ({
      cid: g.cid,
      wallet,
      identityTdh: g.identityTdh,
      walletCount: g.wallets.length,
      walletTdh: wallet === address(3) ? '2' : '20'
    }))
  );
  const tokens = groups.map((g) => ({
    cid: g.cid,
    contract: address(9),
    tokenId: '595',
    tokenTdh: g.identityTdh
  }));
  const tokenPage = {
    read: { ...read },
    data: { ...m, rows: tokens },
    next: null as string | null
  };
  const gateway = {
    getTdh: jest.fn(
      async ({ list }: { list?: string } = {}, _opts?: unknown) => {
        if (!list) return { read, data: m, next: null };
        if (list === 'tokens') return tokenPage;
        return {
          read,
          data: { ...m, rows: list === 'identities' ? groups : wallets },
          next: null
        };
      }
    ),
    getMembershipDay: jest.fn(async () => ({ record })),
    listMembershipDayWallets: jest.fn(
      async (_day: number, opts: { after?: string }) =>
        opts.after
          ? { read, items: owners, next: null }
          : { read, items: [], next: 'second' }
    )
  };
  const client = gateway as unknown as DailyGateway;
  return {
    read,
    m,
    owners,
    groups,
    wallets,
    tokens,
    tokenPage,
    gateway,
    run: async () => readDailyTdh(client, await dailyManifest(client))
  };
}

it('stops between pages when there is too little time to publish', async () => {
  const { gateway } = fixture();
  const client = gateway as unknown as DailyGateway;
  const budget = jest
    .fn()
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(true)
    .mockReturnValue(false);
  await expect(
    readDailyTdh(client, await dailyManifest(client), budget)
  ).rejects.toThrow('budget exhausted');
  expect(gateway.listMembershipDayWallets).toHaveBeenCalledTimes(1);
});

it('pins every page and keeps unbound cards separate from profile credit', async () => {
  const { run, gateway } = fixture();
  const result = await run();
  expect(result.cards.map((c) => [c.principal_id, c.tdh])).toEqual([
    [id(8), 40],
    [null, 2]
  ]);
  expect(result.wallets[0]).toMatchObject({ wallet_tdh: 20, group_tdh: 40 });
  expect(gateway.listMembershipDayWallets).toHaveBeenCalledTimes(2);
  for (const call of gateway.getTdh.mock.calls.slice(1))
    expect(call[1]).toMatchObject({ height: 100, network: id(1) });
});
it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
  [
    'unfinalized',
    (f) => {
      f.read.finalizedHeight = 99;
    }
  ],
  [
    'wrong height',
    (f) => {
      f.tokenPage.read.height--;
    }
  ],
  [
    'wrong network',
    (f) => {
      f.tokenPage.read.network = id(11);
    }
  ],
  [
    'wrong root',
    (f) => {
      f.tokenPage.data.tokenRoot = id(12);
    }
  ],
  [
    'wrong day',
    (f) => {
      f.tokenPage.data.day++;
    }
  ],
  [
    'split group',
    (f) => {
      f.owners[1].principalId = id(9);
    }
  ],
  [
    'duplicate card',
    (f) => {
      f.tokens[1] = f.tokens[0];
    }
  ],
  [
    'missing group',
    (f) => {
      f.groups.pop();
    }
  ],
  [
    'repeated wallet',
    (f) => {
      f.wallets[1] = f.wallets[0];
    }
  ],
  [
    'wrong day sum',
    (f) => {
      f.m.totalTdh = '41';
    }
  ],
  [
    'wrong card sum',
    (f) => {
      f.tokens[0].tokenTdh = '39';
    }
  ],
  [
    'unsafe amount',
    (f) => {
      f.tokens[0].tokenTdh = '9007199254740992';
    }
  ],
  [
    'repeated cursor',
    (f) => {
      f.tokenPage.next = 'repeat';
      f.tokens.splice(0);
    }
  ],
  [
    'lists missing',
    (f) => {
      f.m.listsHeld = false;
    }
  ]
])('refuses %s before publication', async (_name, change) => {
  const f = fixture();
  change(f);
  await expect(f.run()).rejects.toThrow();
});

it('assigns canonical lowercase addresses to the correct collections', async () => {
  const { run, tokens } = fixture();
  tokens[0].contract = MEMES_CONTRACT.toLowerCase();
  tokens[1].contract = GRADIENT_CONTRACT.toLowerCase();
  const { groups } = await run();
  expect(
    groups.map((g) => [g.boosted_memes_tdh, g.boosted_gradients_tdh])
  ).toEqual([
    [40, 0],
    [0, 2]
  ]);
});
