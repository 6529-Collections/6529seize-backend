import fc from 'fast-check';
import { MEMELAB_CONTRACT, MEMES_CONTRACT } from '@/constants';
import { SqlExecutor } from '@/sql-executor';

const mockGetAssetTransfers = jest.fn();
jest.mock('@/alchemy', () => ({
  getAlchemyInstance: () => ({
    core: { getAssetTransfers: mockGetAssetTransfers }
  })
}));

import {
  alchemyQuietCheck,
  DISTRIBUTION_MINT_CONTRACTS,
  distributionMintBound,
  fetchDistributionMintBound,
  quietCheck
} from './distribution-mint-bound';

const MEMES = MEMES_CONTRACT.toLowerCase();
const LAB = MEMELAB_CONTRACT.toLowerCase();

const blocks = (memes: number, lab?: number) =>
  new Map<string, number>(
    lab === undefined
      ? [[MEMES, memes]]
      : [
          [MEMES, memes],
          [LAB, lab]
        ]
  );

describe('distributionMintBound', () => {
  it('holds at a contract whose loop has transfers left to commit: stalled or behind', async () => {
    const isQuiet = jest.fn().mockResolvedValue(false);

    await expect(
      distributionMintBound(blocks(1000, 500), isQuiet)
    ).resolves.toBe(500);
    expect(isQuiet).toHaveBeenCalledWith(LAB, 501, 1000);
  });

  it('moves past a contract the chain shows quiet', async () => {
    const isQuiet = jest.fn().mockResolvedValue(true);

    await expect(
      distributionMintBound(blocks(1000, 10), isQuiet)
    ).resolves.toBe(1000);
  });

  it('holds when the chain cannot be asked', async () => {
    const isQuiet = jest.fn().mockRejectedValue(new Error('provider down'));

    await expect(
      distributionMintBound(blocks(1000, 990), isQuiet)
    ).resolves.toBe(990);
  });

  it('asks nothing when one contract has transfers, or both are level', async () => {
    const isQuiet = jest.fn();

    await expect(distributionMintBound(blocks(1000), isQuiet)).resolves.toBe(
      1000
    );
    await expect(
      distributionMintBound(blocks(1000, 1000), isQuiet)
    ).resolves.toBe(1000);
    await expect(distributionMintBound(new Map(), isQuiet)).resolves.toBeNull();
    expect(isQuiet).not.toHaveBeenCalled();
  });

  it('never passes a contract that is not quiet, nor the newest block', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 30_000_000 }),
        fc.integer({ min: 1, max: 30_000_000 }),
        fc.boolean(),
        async (memes, lab, quiet) => {
          const bound = (await distributionMintBound(
            blocks(memes, lab),
            async () => quiet
          ))!;
          const newest = Math.max(memes, lab);
          expect(bound).toBeLessThanOrEqual(newest);
          expect(bound).toBe(quiet ? newest : Math.min(memes, lab));
        }
      )
    );
  });
});

describe('alchemyQuietCheck', () => {
  it('asks for one transfer of the contract in the range', async () => {
    mockGetAssetTransfers.mockResolvedValueOnce({ transfers: [] });
    await expect(alchemyQuietCheck(LAB, 16, 255)).resolves.toBe(true);
    expect(mockGetAssetTransfers.mock.calls[0][0]).toMatchObject({
      contractAddresses: [LAB],
      fromBlock: '0x10',
      toBlock: '0xff',
      maxCount: 1
    });

    mockGetAssetTransfers.mockResolvedValueOnce({ transfers: [{}] });
    await expect(alchemyQuietCheck(LAB, 16, 255)).resolves.toBe(false);
  });
});

describe('fetchDistributionMintBound', () => {
  const original = quietCheck.isQuiet;
  afterEach(() => {
    quietCheck.isQuiet = original;
  });

  it('reads the newest block of the memes and Meme Lab contracts, and the date at the bound', async () => {
    quietCheck.isQuiet = jest.fn().mockResolvedValue(false);
    const execute = jest
      .fn()
      .mockResolvedValueOnce([
        { contract: MEMES, max_block: '1000' },
        { contract: LAB, max_block: 995 }
      ])
      .mockResolvedValueOnce([{ transaction_date: '2026-11-26T15:00:00Z' }]);

    await expect(
      fetchDistributionMintBound({ execute } as unknown as SqlExecutor)
    ).resolves.toEqual({
      block: 995,
      timestamp: Date.parse('2026-11-26T15:00:00Z')
    });
    expect(DISTRIBUTION_MINT_CONTRACTS).toEqual([MEMES, LAB]);
    expect(execute.mock.calls[0][1]).toEqual({
      contracts: DISTRIBUTION_MINT_CONTRACTS
    });
    expect(execute.mock.calls[1][1]).toEqual({ block: 995 });
  });

  it('runs on the caller’s transaction when given one', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([{ contract: MEMES, max_block: 7 }])
      .mockResolvedValueOnce([]);
    const connection = { connection: {} };

    await expect(
      fetchDistributionMintBound(
        { execute } as unknown as SqlExecutor,
        connection
      )
    ).resolves.toEqual({ block: 7, timestamp: 0 });
    for (const call of execute.mock.calls) {
      expect(call[2]).toEqual({ wrappedConnection: connection });
    }
  });

  it('is null without a memes or Meme Lab transfer', async () => {
    const execute = jest.fn().mockResolvedValueOnce([]);

    await expect(
      fetchDistributionMintBound({ execute } as unknown as SqlExecutor)
    ).resolves.toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
