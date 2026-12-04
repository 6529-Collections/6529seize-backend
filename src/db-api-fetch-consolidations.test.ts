import 'reflect-metadata';
import fc from 'fast-check';
import { CONSOLIDATED_WALLETS_TDH_TABLE } from '@/constants';
import { fetchConsolidations } from '@/db-api';
import { setSqlExecutor, SqlExecutor } from '@/sql-executor';

jest.mock('@/redis', () => ({
  redisCompareAndSetJson: jest.fn(),
  redisGet: jest.fn()
}));

const executeMock = jest.fn();

function useExecutor() {
  executeMock.mockReset();
  executeMock.mockImplementation(async (sql: string) =>
    sql.includes('COUNT(1)') ? [{ count: 0 }] : []
  );
  setSqlExecutor({ execute: executeMock } as unknown as SqlExecutor);
}

describe('fetchConsolidations', () => {
  it('lists current multi-wallet groups without a block filter', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 2000 }),
        fc.integer({ min: 1, max: 1000 }),
        async (pageSize, page) => {
          useExecutor();

          const result = await fetchConsolidations(pageSize, page);

          expect(result.data).toEqual([]);
          expect(executeMock).toHaveBeenCalledTimes(2);
          for (const [sql, params] of executeMock.mock.calls) {
            expect(sql).toContain(`FROM ${CONSOLIDATED_WALLETS_TDH_TABLE}`);
            expect(sql).toContain("WHERE wallets like '%, %'");
            expect(sql).not.toMatch(/\bblock\b/);
            expect(params).toEqual({});
          }
        }
      ),
      { numRuns: 25 }
    );
  });
});
