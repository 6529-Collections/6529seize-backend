import 'reflect-metadata';
import fc from 'fast-check';
import { DELEGATIONS_TABLE } from '@/constants';
import { fetchDelegationsByUseCase } from '@/db-api';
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

describe('fetchDelegationsByUseCase', () => {
  it('never filters delegations by block', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.constantFrom('0xaaa', '0xaaa,0xbbb'), { nil: undefined }),
        fc.option(fc.constantFrom('1', '2,99'), { nil: undefined }),
        fc.boolean(),
        async (collections, useCases, showExpired) => {
          useExecutor();

          await fetchDelegationsByUseCase(
            collections as string,
            useCases as string,
            showExpired,
            50,
            1
          );

          expect(executeMock).toHaveBeenCalledTimes(2);
          for (const [sql, params] of executeMock.mock.calls) {
            expect(sql).toContain(`FROM ${DELEGATIONS_TABLE}`);
            expect(sql).not.toMatch(/\bblock\s*<=/);
            expect(params).not.toHaveProperty('block');
          }
        }
      ),
      { numRuns: 25 }
    );
  });

  it('keeps ordering by stored block value descending', async () => {
    useExecutor();

    await fetchDelegationsByUseCase(
      undefined as unknown as string,
      undefined as unknown as string,
      true,
      50,
      1
    );

    const dataSql = executeMock.mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => !sql.includes('COUNT(1)'));
    expect(dataSql).toMatch(/order by block desc LIMIT 50$/);
  });
});
