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

  it('keeps royalties from each listing', async () => {
    const results = await findTransactionValues(rowsFromReceipt());

    const royaltiesByToken = new Map(
      results.map((r) => [r.token_id, r.royalties])
    );
    expect(royaltiesByToken.get(61)).toBeCloseTo(0.0029325, 9);
    expect(royaltiesByToken.get(74)).toBeCloseTo(0.00483, 9);
    expect(royaltiesByToken.get(48)).toBe(0);
  });
});
