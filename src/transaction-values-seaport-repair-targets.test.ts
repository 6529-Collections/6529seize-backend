import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Transaction } from '@/entities/ITransaction';
import { getClosestEthUsdPrice } from '@/ethPriceLoop/db.eth_price';
import { getRpcProvider } from '@/rpc-provider';
import { findTransactionValues } from '@/transaction_values';
import { ethers } from 'ethers';

jest.mock('@/ethPriceLoop/db.eth_price', () => ({
  getClosestEthUsdPrice: jest.fn()
}));
jest.mock('@/rpc-provider', () => ({ getRpcProvider: jest.fn() }));
jest.mock('@/ethereum-rpc/trace-provider', () => ({
  getAlchemyTraceProvider: jest.fn(),
  get6529TraceProvider: jest.fn()
}));

type Log = { address: string; topics: string[]; data: string };
type Fixture = {
  transaction: { hash: string; blockNumber: string; value: string };
  receipt: { logs: Log[] };
};

const TRANSFER_SINGLE = new ethers.Interface([
  'event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)'
]);
const TRANSFER_SINGLE_TOPIC =
  TRANSFER_SINGLE.getEvent('TransferSingle')!.topicHash;

// The two Seaport matchAdvancedOrders bulk buys found booked at the whole
// purchase per card. Each price is the listing's currency consideration in
// its OrderFulfilled event, at the indexer's eight decimal places.
const TARGETS: ReadonlyArray<{
  fixture: string;
  buyer: string;
  sentEth: number;
  listings: ReadonlyArray<readonly [number, string, number]>;
}> = [
  {
    fixture: 'seaport-bulk-buy-receipt.json',
    buyer: '0xc7b72bb1acdce3eb45f9b38f43cd31e4927c725b',
    sentEth: 2.877079,
    listings: [
      [48, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0399],
      [49, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0419],
      [51, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0399],
      [52, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.045],
      [53, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0489],
      [54, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0391],
      [55, '0xaf801d0210fe028a04496c4b3820ddf8d0b5bdc6', 0.039],
      [56, '0xc3119d881cb1141cce6d36c8b2940e53d02cfd2f', 0.0353],
      [57, '0xb547f7b9773839cff1eadd14f99928213346b101', 0.05],
      [58, '0x81974c1a09e53c5129c6e4f74e547fda0adf4d2d', 0.05],
      [60, '0x829a5a377654ac73d5947ed40680bce08a6010b7', 0.037],
      [61, '0x0a7669015fef82f5136c9a2e44e1ecbd2a5aec19', 0.0425],
      [62, '0xd981a38d80de1c1528349b841833d3a9a745cb37', 0.055],
      [64, '0xbb78a151673fac1a0a2162abc7bee3a39b3767b5', 0.03899],
      [65, '0x8d114e960d14c8e995b2dd32b7c5ba74f40a9162', 0.0338],
      [66, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.2439],
      [67, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0598],
      [68, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.03899],
      [69, '0x43af50aac16c87bc7631d8ceaf66a9874decabeb', 0.467],
      [70, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0449],
      [71, '0x0a7669015fef82f5136c9a2e44e1ecbd2a5aec19', 0.05],
      [73, '0xa8879c580a54f190ed53b43d30de269097ad7543', 0.169],
      [74, '0x0a7669015fef82f5136c9a2e44e1ecbd2a5aec19', 0.07],
      [75, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0448],
      [76, '0x670a79e574e4f522f4640fb21028bea78f8f7590', 0.045],
      [77, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.049],
      [78, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0466],
      [79, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.045],
      [80, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0706],
      [82, '0x8623a32af48544b055fb6ae64f33eb43edf091ff', 0.4113],
      [83, '0xea98a37ce62f2342a3eb0ad9edd9181c383d8958', 0.039999],
      [84, '0x81974c1a09e53c5129c6e4f74e547fda0adf4d2d', 0.12],
      [85, '0xec060105b57f8b0e9c01a5ef08906ea99f43220a', 0.0499],
      [86, '0x0cbe1fba05102c34365a742af159efc5a93d1a68', 0.175]
    ]
  },
  {
    fixture: 'seaport-bulk-buy-receipt-2026-09.json',
    buyer: '0x6daa633c23615a29471deafae351727867e7dad1',
    sentEth: 0.0720689,
    listings: [
      [55, '0xed3d302285c8830c3d4b6a01dfd9bfda7e2ea26c', 0.0179489],
      [56, '0x1bce0701f553594189bbeed07a230bf88a74e7a8', 0.01755],
      [60, '0x478818924d4eb945df38ac4d64f291b0edfebe9a', 0.0169],
      [73, '0x7d0d4312ade311c9d2cfb220cd25a12eb186b764', 0.01967]
    ]
  }
];

function load(name: string): Fixture {
  return JSON.parse(
    readFileSync(join(__dirname, 'fixtures', name), { encoding: 'utf8' })
  );
}

// One row per (transaction, from, to, contract, token) with the summed
// token count, as transaction discovery stores them.
function rowsFrom(fixture: Fixture): Transaction[] {
  const rows = new Map<string, Transaction>();
  for (const log of fixture.receipt.logs) {
    if (log.topics[0] !== TRANSFER_SINGLE_TOPIC) continue;
    const parsed = TRANSFER_SINGLE.parseLog(log)!;
    const from = (parsed.args.from as string).toLowerCase();
    const to = (parsed.args.to as string).toLowerCase();
    const tokenId = Number(parsed.args.id);
    const key = `${from}-${to}-${log.address.toLowerCase()}-${tokenId}`;
    const existing = rows.get(key);
    if (existing) {
      existing.token_count += Number(parsed.args.value);
      continue;
    }
    rows.set(key, {
      created_at: new Date(),
      transaction: fixture.transaction.hash,
      block: Number(fixture.transaction.blockNumber),
      transaction_date: new Date(),
      from_address: from,
      to_address: to,
      contract: log.address.toLowerCase(),
      token_id: tokenId,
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
    });
  }
  return Array.from(rows.values());
}

describe.each(TARGETS)('repair target $fixture', (target) => {
  it('books every row at its listing price and adds up to the ETH sent', async () => {
    const fixture = load(target.fixture);
    jest.mocked(getRpcProvider).mockReturnValue({
      getTransaction: jest.fn().mockResolvedValue({
        hash: fixture.transaction.hash,
        value: BigInt(fixture.transaction.value),
        gasPrice: BigInt(0)
      }),
      getTransactionReceipt: jest
        .fn()
        .mockResolvedValue({ gasUsed: BigInt(0), logs: fixture.receipt.logs })
    } as unknown as ReturnType<typeof getRpcProvider>);
    jest.mocked(getClosestEthUsdPrice).mockResolvedValue(1);

    const results = await findTransactionValues(rowsFrom(fixture));

    expect(
      results
        .map((r) => [r.token_id, r.from_address, r.to_address, r.value])
        .sort((a, b) => Number(a[0]) - Number(b[0]))
    ).toEqual(
      target.listings.map(([tokenId, seller, price]) => [
        tokenId,
        seller,
        target.buyer,
        price
      ])
    );
    const total = results.reduce((acc, r) => acc + r.value, 0);
    expect(Math.round(total * 1e8) / 1e8).toBe(target.sentEth);
    const sent = Number(ethers.formatEther(fixture.transaction.value));
    expect(Math.round(sent * 1e8) / 1e8).toBe(target.sentEth);
  });
});
