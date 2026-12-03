import { MANIFOLD, NULL_ADDRESS } from '@/constants';

const mockExecute = jest.fn();
const mockFetchDistributionMintBound = jest.fn();
const mockGetLastProcessingBlock = jest.fn();
const mockPersistBlock = jest.fn();
const mockManagerQuery = jest.fn();
const manager = {
  query: mockManagerQuery,
  getRepository: jest.fn(() => ({}))
};

jest.mock('../db', () => ({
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
jest.mock('./distribution-mint-bound', () => ({
  fetchDistributionMintBound: (...args: unknown[]) =>
    mockFetchDistributionMintBound(...args)
}));

import { updateDistributionMints } from './distribution';

const WALLET = '0x00000000000000000000000000000000000000a1';
const CONTRACT = '0x00000000000000000000000000000000000000c1';
const BOUND_AT = Date.parse('2026-11-26T15:00:00.000Z');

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
  const cursor = { block: 120, transaction_date: new Date(BOUND_AT) };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetLastProcessingBlock.mockResolvedValue(100);
    mockFetchDistributionMintBound.mockResolvedValue({
      block: 120,
      timestamp: BOUND_AT
    });
    mockPersistBlock.mockResolvedValue(undefined);
  });

  it('reads mints only up to the bound it records as processed', async () => {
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
    expect(mockPersistBlock).toHaveBeenCalledWith(expect.anything(), cursor);
  });

  it('bounds the read and records the cursor from one read of the bound', async () => {
    mockExecute.mockResolvedValue([mint(110)]);
    mockManagerQuery
      .mockResolvedValueOnce([{ wallet: WALLET, contract: CONTRACT }])
      .mockResolvedValueOnce(undefined);

    await updateDistributionMints();

    expect(mockFetchDistributionMintBound).toHaveBeenCalledTimes(1);
    expect(mockExecute.mock.calls[0][1].maxBlock).toBe(120);
    expect(mockPersistBlock).toHaveBeenCalledTimes(1);
    expect(mockPersistBlock.mock.calls[0][1]).toEqual(cursor);
  });

  it('binds the wallet, contract and card of each mint instead of writing them into the SQL', async () => {
    const hostile = `${WALLET}") OR ("1"="1`;
    mockExecute.mockResolvedValue([mint(110, hostile)]);
    mockManagerQuery
      .mockResolvedValueOnce([{ wallet: hostile, contract: CONTRACT }])
      .mockResolvedValueOnce(undefined);

    await updateDistributionMints();

    const [select, selectParams] = mockManagerQuery.mock.calls[0];
    expect(select).not.toContain(hostile);
    expect(select).toMatch(/wallet\) = LOWER\(\?\)/);
    expect(selectParams).toEqual([hostile, CONTRACT, 7]);

    const [update, updateParams] = mockManagerQuery.mock.calls[1];
    expect(update).not.toContain(hostile);
    expect(update).toContain(
      'SET total_count = minted + airdrops + ?, minted = minted + ?'
    );
    expect(update).toContain(
      'WHERE card_id = ? AND contract = ? AND wallet = ?'
    );
    expect(updateParams).toEqual([2, 2, 7, CONTRACT, hostile]);
    expect(mockPersistBlock).toHaveBeenCalledWith(expect.anything(), cursor);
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

  it('does nothing while the bound is not past the cursor', async () => {
    mockGetLastProcessingBlock.mockResolvedValue(120);

    await updateDistributionMints();

    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockPersistBlock).not.toHaveBeenCalled();
  });

  it('does nothing without a memes or Meme Lab transaction to count up to', async () => {
    mockFetchDistributionMintBound.mockResolvedValue(null);

    await updateDistributionMints();

    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockPersistBlock).not.toHaveBeenCalled();
  });
});
