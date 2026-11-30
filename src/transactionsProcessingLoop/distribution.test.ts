import { MANIFOLD, NULL_ADDRESS } from '@/constants';

const mockExecute = jest.fn();
const mockFetchMaxTransactionByBlockNumber = jest.fn();
const mockGetLastProcessingBlock = jest.fn();
const mockPersistBlock = jest.fn();
const mockManagerQuery = jest.fn();
const manager = {
  query: mockManagerQuery,
  getRepository: jest.fn(() => ({}))
};

jest.mock('../db', () => ({
  fetchMaxTransactionByBlockNumber: (...args: unknown[]) =>
    mockFetchMaxTransactionByBlockNumber(...args),
  getDataSource: () => ({
    getRepository: jest.fn(() => ({})),
    transaction: (work: (m: typeof manager) => Promise<unknown>) =>
      work(manager)
  })
}));
jest.mock('../sql-executor', () => ({
  sqlExecutor: { execute: (...args: unknown[]) => mockExecute(...args) }
}));
jest.mock('./db.transactions_processing', () => ({
  getLastProcessingBlock: (...args: unknown[]) =>
    mockGetLastProcessingBlock(...args),
  persistBlock: (...args: unknown[]) => mockPersistBlock(...args)
}));

import { updateDistributionMints } from './distribution';

const WALLET = '0x00000000000000000000000000000000000000a1';
const CONTRACT = '0x00000000000000000000000000000000000000c1';

function mint(block: number, to = WALLET) {
  return {
    transaction: `0x${String(block).padStart(64, '0')}`,
    block,
    transaction_date: '2026-11-26T15:00:00.000Z',
    from_address: NULL_ADDRESS,
    to_address: to,
    contract: CONTRACT,
    token_id: 7,
    token_count: 2,
    value: 0.1
  };
}

describe('updateDistributionMints', () => {
  const max = mint(120);

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetLastProcessingBlock.mockResolvedValue(100);
    mockFetchMaxTransactionByBlockNumber.mockResolvedValue(max);
    mockPersistBlock.mockResolvedValue(undefined);
  });

  it('reads mints only up to the block it records as processed', async () => {
    mockExecute.mockResolvedValue([]);

    await updateDistributionMints();

    const [sql, params] = mockExecute.mock.calls[0];
    expect(sql).toMatch(
      /block > :lastProcessingBlock\s+AND block <= :maxBlock/
    );
    expect(params).toEqual({
      lastProcessingBlock: 100,
      maxBlock: 120,
      manifold: MANIFOLD,
      nullAddress: NULL_ADDRESS
    });
    expect(mockPersistBlock).toHaveBeenCalledWith(expect.anything(), max);
  });

  it('binds the wallet, contract and card of each mint instead of writing them into the SQL', async () => {
    const hostile = `${WALLET}") OR ("1"="1`;
    mockExecute.mockResolvedValue([mint(110, hostile)]);
    mockManagerQuery
      .mockResolvedValueOnce([{ minted: 3, airdrops: 1 }])
      .mockResolvedValueOnce(undefined);

    await updateDistributionMints();

    const [select, selectParams] = mockManagerQuery.mock.calls[0];
    expect(select).not.toContain(hostile);
    expect(select).toMatch(/wallet\) = LOWER\(\?\)/);
    expect(selectParams).toEqual([hostile, CONTRACT, 7]);

    const [update, updateParams] = mockManagerQuery.mock.calls[1];
    expect(update).not.toContain(hostile);
    expect(update).toMatch(/SET minted = \?, total_count = \?/);
    // minted 3 + 2 tokens, total 5 + 1 airdrop.
    expect(updateParams).toEqual([5, 6, hostile, CONTRACT, 7]);
    expect(mockPersistBlock).toHaveBeenCalledWith(expect.anything(), max);
  });

  it('leaves the counts alone when no single distribution row matches', async () => {
    mockExecute.mockResolvedValue([mint(110), mint(111)]);
    mockManagerQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { minted: 1, airdrops: 0 },
      { minted: 1, airdrops: 0 }
    ]);

    await updateDistributionMints();

    expect(mockManagerQuery).toHaveBeenCalledTimes(2);
    for (const [sql] of mockManagerQuery.mock.calls) {
      expect(sql).toMatch(/^SELECT/);
    }
  });

  it('fails without a transaction to count up to', async () => {
    mockFetchMaxTransactionByBlockNumber.mockResolvedValue(null);

    await expect(updateDistributionMints()).rejects.toThrow(
      'No max transaction block'
    );
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockPersistBlock).not.toHaveBeenCalled();
  });
});
