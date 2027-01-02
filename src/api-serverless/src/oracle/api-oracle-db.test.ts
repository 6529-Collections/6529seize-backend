import { CHAIN_TDH_GROUP } from '@/constants';
import { setSqlExecutor, SqlExecutor } from '@/sql-executor';
import {
  fetchNfts,
  fetchSingleAddressTDH,
  fetchTDHAbove,
  fetchTotalTDH
} from '@/api/oracle/api.oracle.db';

class MockSqlExecutor extends SqlExecutor {
  public constructor(
    private readonly executeMock: jest.Mock<
      Promise<any[]>,
      [string, Record<string, any>?]
    >
  ) {
    super();
  }

  public async execute(sql: string, params?: Record<string, any>) {
    return this.executeMock(sql, params);
  }

  public async executeNativeQueriesInTransaction<T>(): Promise<T> {
    throw new Error('Not implemented');
  }
}

describe('api.oracle.db', () => {
  const tdhRow = {
    boosted_tdh: 100,
    boosted_memes_tdh: 60,
    boosted_gradients_tdh: 30,
    boosted_nextgen_tdh: 10,
    boost: 1,
    wallets: JSON.stringify(['0xabc']),
    memes: JSON.stringify([]),
    gradients: JSON.stringify([]),
    nextgen: JSON.stringify([])
  };

  function installSqlExecutor() {
    const execute: jest.Mock<
      Promise<any[]>,
      [string, Record<string, any>?]
    > = jest.fn(async (sql: string) => {
      if (sql.includes('select cutoff_block')) {
        return [{ cutoff_block: 123 }];
      }
      if (sql.includes('merkle_root')) {
        return [{ merkle_root: null }];
      }
      if (sql.includes('w.wallet=:address')) {
        return [tdhRow];
      }
      if (sql.includes('FROM memes_extended_data')) {
        return [];
      }
      return [];
    });

    setSqlExecutor(new MockSqlExecutor(execute));
    return execute;
  }

  it('returns chain totals and seasons at cutoff without claiming the legacy proof', async () => {
    const execute = installSqlExecutor();
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('select cutoff_block')) return [{ cutoff_block: 123 }];
      if (sql.includes('merkle_root')) return [{ merkle_root: null }];
      if (sql.includes('SUM(boosted_memes_tdh)')) {
        return [
          {
            boosted_tdh: 100,
            memes_tdh: 60,
            gradients_tdh: 30,
            nextgen_tdh: 10
          }
        ];
      }
      if (sql.includes('GROUP BY season')) return [{ season: 1, tdh: 60 }];
      return [];
    });

    expect(await fetchTotalTDH()).toEqual({
      tdh: 100,
      memes_tdh: 60,
      gradients_tdh: 30,
      nextgen_tdh: 10,
      memes_tdh_szn1: 60,
      block: 123,
      merkle_root: null
    });
    expect(
      execute.mock.calls.every(([sql]) => !/INSERT|UPDATE|DELETE/i.test(sql))
    ).toBe(true);
  });

  it('stops a response that straddles publication instead of labeling it with the previous block', async () => {
    const execute = installSqlExecutor();
    execute
      .mockResolvedValueOnce([{ cutoff_block: 123 }])
      .mockResolvedValueOnce([{ count: 9 }])
      .mockResolvedValueOnce([{ cutoff_block: 124 }]);
    await expect(fetchTDHAbove(1, false)).rejects.toThrow(
      'Daily TDH is unavailable'
    );
  });
  it('binds address search input as a query parameter', async () => {
    const execute = installSqlExecutor();

    await fetchSingleAddressTDH("0xABC%' OR 1=1 --");

    const addressQueryCalls = execute.mock.calls.filter(([sql]) =>
      sql.includes('w.wallet=:address')
    );

    expect(addressQueryCalls).toHaveLength(2);
    for (const [sql, params] of addressQueryCalls) {
      expect(sql).toContain('w.wallet=:address');
      expect(sql).not.toMatch(/or\s+1\s*=\s*1/i);
      expect(params).toMatchObject({
        address: "0xabc%' or 1=1 --"
      });
    }
  });

  it('binds contract and token id when fetching nfts', async () => {
    const execute = installSqlExecutor();

    await fetchNfts("memes%' OR 1=1 --", 1);

    const nftQueryCall = execute.mock.calls.find(([sql]) =>
      sql.includes('FROM chain_tdh_card')
    );

    expect(nftQueryCall).toBeDefined();
    const [sql, params] = nftQueryCall!;
    expect(sql).toContain('WHERE contract = :contract');
    expect(sql).toContain('AND token_id = :id');
    expect(sql).not.toMatch(/or\s+1\s*=\s*1/i);
    expect(params).toEqual({
      contract: "memes%' or 1=1 --",
      id: 1
    });
  });

  it('binds TDH threshold input as a query parameter', async () => {
    const execute = installSqlExecutor();

    await fetchTDHAbove(100, false);

    const tdhAboveQueryCall = execute.mock.calls.find(
      ([sql]) =>
        sql.includes(`from ${CHAIN_TDH_GROUP}`) &&
        sql.includes('boosted_tdh >= :value')
    );

    expect(tdhAboveQueryCall).toBeDefined();
    expect(tdhAboveQueryCall?.[1]).toEqual({ value: 100 });
  });

  it('counts TDH holders above a value in SQL without loading rows', async () => {
    const execute = installSqlExecutor();
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('select cutoff_block')) return [{ cutoff_block: 123 }];
      if (sql.includes('merkle_root')) return [{ merkle_root: null }];
      if (sql.includes('COUNT(*)')) return [{ count: '42' }];
      throw new Error(`unexpected query: ${sql}`);
    });

    expect(await fetchTDHAbove(100, false)).toEqual({
      count: 42,
      block: 123,
      merkle_root: null
    });
    expect(
      execute.mock.calls.some(([sql]) => sql.toUpperCase().includes('SELECT *'))
    ).toBe(false);
  });

  it('returns entries with only the columns it needs', async () => {
    const execute = installSqlExecutor();
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('select cutoff_block')) return [{ cutoff_block: 123 }];
      if (sql.includes('merkle_root')) return [{ merkle_root: null }];
      if (sql.includes('boosted_tdh >= :value')) {
        return [
          {
            consolidation_key: 'key',
            boosted_tdh: 200,
            wallets: JSON.stringify(['0xABC'])
          }
        ];
      }
      return [];
    });

    expect(await fetchTDHAbove(100, true)).toEqual({
      count: 1,
      block: 123,
      merkle_root: null,
      entries: [
        {
          consolidation_key: 'key',
          tdh: 200,
          addresses: ['0xabc'],
          block: 123,
          merkle_root: null
        }
      ]
    });
    const entriesQuery = execute.mock.calls.find(([sql]) =>
      sql.includes('boosted_tdh >= :value')
    );
    expect(entriesQuery?.[0]).toContain(
      'SELECT consolidation_key, boosted_tdh, wallets'
    );
  });

  it('skips TDH entries with malformed wallets instead of failing', async () => {
    const execute = installSqlExecutor();
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('select cutoff_block')) return [{ cutoff_block: 123 }];
      if (sql.includes('merkle_root')) return [{ merkle_root: null }];
      if (sql.includes('boosted_tdh >= :value')) {
        return [
          {
            consolidation_key: 'good',
            boosted_tdh: 300,
            wallets: JSON.stringify(['0xABC', '0xDef'])
          },
          { consolidation_key: 'not-json', boosted_tdh: 200, wallets: '[0x' },
          {
            consolidation_key: 'not-array',
            boosted_tdh: 150,
            wallets: JSON.stringify({ a: 1 })
          },
          {
            consolidation_key: 'not-strings',
            boosted_tdh: 120,
            wallets: JSON.stringify([1])
          },
          { consolidation_key: 'missing', boosted_tdh: 110, wallets: null },
          {
            consolidation_key: 'also-good',
            boosted_tdh: 100,
            wallets: JSON.stringify(['0x1'])
          }
        ];
      }
      return [];
    });

    const result = await fetchTDHAbove(100, true);

    expect(result.count).toBe(6);
    expect(result.entries).toEqual([
      {
        consolidation_key: 'good',
        tdh: 300,
        addresses: ['0xabc', '0xdef'],
        block: 123,
        merkle_root: null
      },
      {
        consolidation_key: 'also-good',
        tdh: 100,
        addresses: ['0x1'],
        block: 123,
        merkle_root: null
      }
    ]);
  });
});
