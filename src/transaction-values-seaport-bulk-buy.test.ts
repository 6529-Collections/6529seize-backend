import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Transaction } from '@/entities/ITransaction';
import { getClosestEthUsdPrice } from '@/ethPriceLoop/db.eth_price';
import { getRpcProvider } from '@/rpc-provider';
import { SEAPORT_IFACE } from '@/abis/seaport';
import {
  MEMES_CONTRACT,
  ROYALTIES_ADDRESS,
  WETH_TOKEN_ADDRESS
} from '@/constants';
import { findTransactionValues } from '@/transaction_values';
import { ethers } from 'ethers';

jest.mock('@/ethPriceLoop/db.eth_price', () => ({
  getClosestEthUsdPrice: jest.fn()
}));

jest.mock('@/rpc-provider', () => ({
  getRpcProvider: jest.fn()
}));

jest.mock('@/ethereum-rpc/trace-provider', () => ({
  getAlchemyTraceProvider: jest.fn(),
  get6529TraceProvider: jest.fn()
}));

type FixtureLog = {
  logIndex: string;
  address: string;
  topics: string[];
  data: string;
};

type Fixture = {
  transaction: {
    hash: string;
    blockNumber: string;
    from: string;
    to: string;
    value: string;
    gasPrice: string;
  };
  receipt: {
    status: string;
    gasUsed: string;
    effectiveGasPrice: string;
    logs: FixtureLog[];
  };
};

// Ethereum mainnet transaction 0xc035fa4d…dcb4: one Seaport
// matchAdvancedOrders call that bought 34 The Memes cards from 34 listings.
const fixture: Fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'seaport-bulk-buy-receipt.json'), {
    encoding: 'utf8'
  })
);

const TRANSFER_SINGLE = new ethers.Interface([
  'event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)'
]);

// Each listing's price: the currency consideration of the OrderFulfilled
// event whose offer is that card (seller proceeds plus fees and royalties).
const LISTING_PRICES_ETH: ReadonlyArray<[number, number]> = [
  [48, 0.0399],
  [86, 0.175],
  [62, 0.055],
  [53, 0.0489],
  [55, 0.0389999999],
  [51, 0.0399],
  [84, 0.12],
  [57, 0.05],
  [79, 0.045],
  [76, 0.045],
  [52, 0.045],
  [80, 0.0706],
  [58, 0.05],
  [49, 0.0419],
  [82, 0.4113],
  [64, 0.03899],
  [75, 0.0448],
  [61, 0.0425],
  [85, 0.0499],
  [54, 0.0391],
  [74, 0.07],
  [78, 0.0466],
  [70, 0.0449],
  [66, 0.2439],
  [77, 0.04899999999999],
  [56, 0.0353],
  [65, 0.0338],
  [68, 0.03899],
  [73, 0.169],
  [83, 0.039999],
  [69, 0.467],
  [67, 0.0598],
  [60, 0.037],
  [71, 0.05]
];

function rowsFromReceipt(): Transaction[] {
  return fixture.receipt.logs
    .filter(
      (log) =>
        log.topics[0] === TRANSFER_SINGLE.getEvent('TransferSingle')!.topicHash
    )
    .map((log) => {
      const parsed = TRANSFER_SINGLE.parseLog(log)!;
      return {
        created_at: new Date(),
        transaction: fixture.transaction.hash,
        block: Number(fixture.transaction.blockNumber),
        transaction_date: new Date('2026-11-30T21:18:00Z'),
        from_address: (parsed.args.from as string).toLowerCase(),
        to_address: (parsed.args.to as string).toLowerCase(),
        contract: log.address,
        token_id: Number(parsed.args.id),
        token_count: Number(parsed.args.value),
        value: 0,
        primary_proceeds: 0,
        royalties: 0,
        gas_gwei: 0,
        gas_price: 0,
        gas_price_gwei: 0,
        gas: 0,
        eth_price_usd: 0,
        value_usd: 0,
        gas_usd: 0
      };
    });
}

describe('findTransactionValues for a Seaport bulk buy', () => {
  beforeEach(() => {
    jest.mocked(getRpcProvider).mockReturnValue({
      getTransaction: jest.fn().mockResolvedValue({
        hash: fixture.transaction.hash,
        from: fixture.transaction.from,
        value: BigInt(fixture.transaction.value),
        gasPrice: BigInt(fixture.transaction.gasPrice)
      }),
      getTransactionReceipt: jest.fn().mockResolvedValue({
        ...fixture.receipt,
        gasUsed: BigInt(fixture.receipt.gasUsed),
        effectiveGasPrice: BigInt(fixture.receipt.effectiveGasPrice)
      })
    } as unknown as ReturnType<typeof getRpcProvider>);
    jest.mocked(getClosestEthUsdPrice).mockResolvedValue(1);
  });

  it('books each card at its own listing price, not the whole purchase', async () => {
    const rows = rowsFromReceipt();
    expect(rows).toHaveLength(LISTING_PRICES_ETH.length);

    const results = await findTransactionValues(rows);

    const valueByToken = new Map(results.map((r) => [r.token_id, r.value]));
    for (const [tokenId, price] of LISTING_PRICES_ETH) {
      expect(valueByToken.get(tokenId)).toBeCloseTo(price, 7);
    }
  });

  it('adds up to the ETH the buyer sent', async () => {
    const results = await findTransactionValues(rowsFromReceipt());

    const total = results.reduce((acc, r) => acc + r.value, 0);
    const sent = Number(ethers.formatEther(BigInt(fixture.transaction.value)));
    expect(total).toBeCloseTo(sent, 6);
  });

  it('keeps the royalties of each listing (unchanged by the fix)', async () => {
    const results = await findTransactionValues(rowsFromReceipt());

    const royaltiesByToken = new Map(
      results.map((r) => [r.token_id, r.royalties])
    );
    expect(royaltiesByToken.get(61)).toBeCloseTo(0.0029325, 9);
    expect(royaltiesByToken.get(74)).toBeCloseTo(0.00483, 9);
    expect(royaltiesByToken.get(48)).toBe(0);
  });
});

const SEAPORT = '0x0000000000000068f116a894984e2db1123eb395';
const BUYER = '0x00000000000000000000000000000000000000b0';
const SELLER_1 = '0x00000000000000000000000000000000000000a1';
const SELLER_2 = '0x00000000000000000000000000000000000000a2';
const SELLER_3 = '0x00000000000000000000000000000000000000a3';
const SYNTHETIC_HASH = `0x${'5'.repeat(64)}`;

const eth = (amount: string) => ethers.parseEther(amount);
type Currency = 'eth' | 'weth';
const currencyItem = (currency: Currency) =>
  currency === 'eth'
    ? { itemType: 0, token: ethers.ZeroAddress }
    : { itemType: 1, token: WETH_TOKEN_ADDRESS };
const payment = (amount: string, recipient: string, currency: Currency) => ({
  ...currencyItem(currency),
  identifier: BigInt(0),
  amount: eth(amount),
  recipient
});
const ERC20_TRANSFER = new ethers.Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)'
]);
function wethTransferLog(to: string, amount: string) {
  const encoded = ERC20_TRANSFER.encodeEventLog(
    ERC20_TRANSFER.getEvent('Transfer')!,
    [BUYER, to, eth(amount)]
  );
  return {
    address: WETH_TOKEN_ADDRESS,
    topics: encoded.topics,
    data: encoded.data
  };
}
const memesCard = (tokenId: number, units = 1) => ({
  itemType: 3,
  token: MEMES_CONTRACT,
  identifier: BigInt(tokenId),
  amount: BigInt(units)
});

function seaportLog(name: 'OrderFulfilled' | 'OrdersMatched', args: unknown[]) {
  const encoded = SEAPORT_IFACE.encodeEventLog(
    SEAPORT_IFACE.getEvent(name)!,
    args
  );
  return { address: SEAPORT, topics: encoded.topics, data: encoded.data };
}

function listingLog(
  orderHash: string,
  seller: string,
  tokenId: number,
  price: string,
  royalty: string,
  currency: Currency,
  units: number
) {
  return seaportLog('OrderFulfilled', [
    orderHash,
    seller,
    ethers.ZeroAddress,
    BUYER,
    [memesCard(tokenId, units)],
    [
      payment(sellerProceeds(price, royalty), seller, currency),
      payment(royalty, ROYALTIES_ADDRESS, currency)
    ]
  ]);
}

function sellerProceeds(price: string, royalty: string): string {
  return (Number(price) - Number(royalty)).toFixed(6);
}

function transferLog(seller: string, tokenId: number, units: number) {
  const encoded = TRANSFER_SINGLE.encodeEventLog(
    TRANSFER_SINGLE.getEvent('TransferSingle')!,
    [SEAPORT, seller, BUYER, BigInt(tokenId), BigInt(units)]
  );
  return {
    address: MEMES_CONTRACT,
    topics: encoded.topics,
    data: encoded.data
  };
}

function syntheticRow(seller: string, tokenId: number): Transaction {
  return {
    ...rowsFromReceipt()[0],
    transaction: SYNTHETIC_HASH,
    from_address: seller,
    to_address: BUYER,
    contract: MEMES_CONTRACT,
    token_id: tokenId,
    token_count: 1
  };
}

function mockSweep(
  listings: Array<[string, string, number, string, string, number?]>,
  paid: string,
  currency: Currency = 'eth'
) {
  const buyerHash = `0x${'b'.repeat(64)}`;
  const logs = [
    ...listings.map(([hash, seller, tokenId, price, royalty, units = 1]) =>
      listingLog(hash, seller, tokenId, price, royalty, currency, units)
    ),
    seaportLog('OrderFulfilled', [
      buyerHash,
      BUYER,
      ethers.ZeroAddress,
      BUYER,
      [
        {
          ...currencyItem(currency),
          identifier: BigInt(0),
          amount: eth(paid)
        }
      ],
      listings.map(([, , tokenId, , , units = 1]) => ({
        ...memesCard(tokenId, units),
        recipient: BUYER
      }))
    ]),
    seaportLog('OrdersMatched', [[...listings.map(([h]) => h), buyerHash]]),
    ...listings.map(([, seller, tokenId, , , units = 1]) =>
      transferLog(seller, tokenId, units)
    ),
    ...(currency === 'weth'
      ? listings.flatMap(([, seller, , price, royalty]) => [
          wethTransferLog(seller, sellerProceeds(price, royalty)),
          wethTransferLog(ROYALTIES_ADDRESS, royalty)
        ])
      : [])
  ];
  jest.mocked(getRpcProvider).mockReturnValue({
    getTransaction: jest.fn().mockResolvedValue({
      hash: SYNTHETIC_HASH,
      from: BUYER,
      value: currency === 'eth' ? eth(paid) : BigInt(0),
      gasPrice: BigInt(0)
    }),
    getTransactionReceipt: jest.fn().mockResolvedValue({
      gasUsed: BigInt(0),
      logs
    })
  } as unknown as ReturnType<typeof getRpcProvider>);
  jest.mocked(getClosestEthUsdPrice).mockResolvedValue(1);
}

describe('findTransactionValues for one card bought from several sellers', () => {
  it('prices each copy at its own listing, royalties included', async () => {
    mockSweep(
      [
        [`0x${'1'.repeat(64)}`, SELLER_1, 48, '0.1', '0.01'],
        [`0x${'2'.repeat(64)}`, SELLER_2, 48, '0.2', '0.02'],
        [`0x${'3'.repeat(64)}`, SELLER_3, 48, '0.3', '0.03']
      ],
      '0.6'
    );

    const results = await findTransactionValues([
      syntheticRow(SELLER_1, 48),
      syntheticRow(SELLER_2, 48),
      syntheticRow(SELLER_3, 48)
    ]);

    expect(results.map((r) => [r.value, r.royalties])).toEqual([
      [0.1, 0.01],
      [0.2, 0.02],
      [0.3, 0.03]
    ]);
    expect(results.reduce((acc, r) => acc + r.value, 0)).toBeCloseTo(0.6, 9);
  });

  it('prices one row from all listings of the card by its seller', async () => {
    mockSweep(
      [
        [`0x${'1'.repeat(64)}`, SELLER_1, 48, '0.1', '0.01', 1],
        [`0x${'2'.repeat(64)}`, SELLER_1, 48, '0.4', '0.04', 2],
        [`0x${'3'.repeat(64)}`, SELLER_2, 48, '0.2', '0.02', 1]
      ],
      '0.7'
    );
    const merged = { ...syntheticRow(SELLER_1, 48), token_count: 3 };

    const results = await findTransactionValues([
      merged,
      syntheticRow(SELLER_2, 48)
    ]);

    expect(results.map((r) => [r.value, r.royalties])).toEqual([
      [0.5, 0.05],
      [0.2, 0.02]
    ]);
  });

  it('prices WETH copies from several sellers without royalties of other listings', async () => {
    mockSweep(
      [
        [`0x${'1'.repeat(64)}`, SELLER_1, 48, '0.1', '0.01'],
        [`0x${'2'.repeat(64)}`, SELLER_2, 48, '0.2', '0.02']
      ],
      '0.3',
      'weth'
    );

    const results = await findTransactionValues([
      syntheticRow(SELLER_1, 48),
      syntheticRow(SELLER_2, 48)
    ]);

    expect(results.map((r) => [r.value, r.royalties])).toEqual([
      [0.1, 0.01],
      [0.2, 0.02]
    ]);
  });

  it('prices the same card inside a mixed sweep per seller', async () => {
    mockSweep(
      [
        [`0x${'1'.repeat(64)}`, SELLER_1, 48, '0.1', '0.01'],
        [`0x${'2'.repeat(64)}`, SELLER_2, 48, '0.2', '0.02'],
        [`0x${'3'.repeat(64)}`, SELLER_3, 86, '0.05', '0.005']
      ],
      '0.35'
    );

    const results = await findTransactionValues([
      syntheticRow(SELLER_1, 48),
      syntheticRow(SELLER_2, 48),
      syntheticRow(SELLER_3, 86)
    ]);

    expect(results.map((r) => [r.value, r.royalties])).toEqual([
      [0.1, 0.01],
      [0.2, 0.02],
      [0.05, 0.005]
    ]);
  });
});
