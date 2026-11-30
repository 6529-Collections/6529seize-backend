import fc from 'fast-check';
import { MEMELAB_CONTRACT, MEMES_CONTRACT } from '@/constants';
import { SqlExecutor } from '@/sql-executor';
import {
  DISTRIBUTION_MINT_CONTRACTS,
  distributionMintBound,
  fetchDistributionMintBound,
  QUIET_CONTRACT_BLOCKS
} from './distribution-mint-bound';

describe('distributionMintBound', () => {
  it('waits for the slower contract while it is close behind', () => {
    expect(distributionMintBound([1000, 990])).toBe(990);
    expect(distributionMintBound([990, 1000])).toBe(990);
  });

  it('takes a contract far behind for quiet, and stays a fixed distance behind the newest', () => {
    expect(distributionMintBound([1000, 10])).toBe(
      1000 - QUIET_CONTRACT_BLOCKS
    );
  });

  it('is the one contract’s newest block when only one has transfers', () => {
    expect(distributionMintBound([1000])).toBe(1000);
  });

  it('has nothing to count up to without transfers', () => {
    expect(distributionMintBound([])).toBeNull();
  });

  it('never passes the newest block, nor falls further behind it than a quiet contract allows', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 30_000_000 }), {
          minLength: 1,
          maxLength: 4
        }),
        (blocks) => {
          const bound = distributionMintBound(blocks)!;
          const newest = Math.max(...blocks);
          expect(bound).toBeLessThanOrEqual(newest);
          expect(bound).toBeGreaterThanOrEqual(newest - QUIET_CONTRACT_BLOCKS);
          // A contract within the quiet distance is never passed.
          for (const block of blocks) {
            if (block >= newest - QUIET_CONTRACT_BLOCKS) {
              expect(bound).toBeLessThanOrEqual(block);
            }
          }
        }
      )
    );
  });
});

describe('fetchDistributionMintBound', () => {
  it('reads the newest block of the memes and Meme Lab contracts, and the date at the bound', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([{ max_block: '1000' }, { max_block: 995 }])
      .mockResolvedValueOnce([{ transaction_date: '2026-11-26T15:00:00Z' }]);

    await expect(
      fetchDistributionMintBound({ execute } as unknown as SqlExecutor)
    ).resolves.toEqual({
      block: 995,
      timestamp: Date.parse('2026-11-26T15:00:00Z')
    });
    expect(DISTRIBUTION_MINT_CONTRACTS).toEqual([
      MEMES_CONTRACT.toLowerCase(),
      MEMELAB_CONTRACT.toLowerCase()
    ]);
    expect(execute.mock.calls[0][1]).toEqual({
      contracts: DISTRIBUTION_MINT_CONTRACTS
    });
    expect(execute.mock.calls[1][1]).toEqual({ block: 995 });
  });

  it('runs on the caller’s transaction when given one', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([{ max_block: 7 }])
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
