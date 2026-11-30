import { MEMES_CONTRACT } from '@/constants';
import { SqlExecutor } from '@/sql-executor';
import {
  DISTRIBUTION_BOUND_CONTRACT,
  fetchDistributionMintBound
} from './distribution-mint-bound';

describe('fetchDistributionMintBound', () => {
  it('is the newest memes block, with its date, from the transactions table only', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([
        { block: '1000', transaction_date: '2026-11-26T15:00:00.000Z' }
      ]);

    await expect(
      fetchDistributionMintBound({ execute } as unknown as SqlExecutor)
    ).resolves.toEqual({
      block: 1000,
      timestamp: Date.parse('2026-11-26T15:00:00.000Z')
    });
    expect(DISTRIBUTION_BOUND_CONTRACT).toBe(MEMES_CONTRACT.toLowerCase());
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toMatch(/where contract = :contract\s+order by block desc/);
    expect(params).toEqual({ contract: DISTRIBUTION_BOUND_CONTRACT });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('runs on the caller’s transaction when given one', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([
        { block: 7, transaction_date: '2026-11-26T15:00:00.000Z' }
      ]);
    const connection = { connection: {} };

    await fetchDistributionMintBound(
      { execute } as unknown as SqlExecutor,
      connection
    );

    expect(execute.mock.calls[0][2]).toEqual({ wrappedConnection: connection });
  });

  it('is null without a memes transfer', async () => {
    const execute = jest.fn().mockResolvedValueOnce([]);

    await expect(
      fetchDistributionMintBound({ execute } as unknown as SqlExecutor)
    ).resolves.toBeNull();
  });
});
