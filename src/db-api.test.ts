import fc from 'fast-check';
import { DataSource } from 'typeorm';
import { addRememe, fetchTransactions } from '@/db-api';
import {
  ENS_TABLE,
  GRADIENT_CONTRACT,
  MANIFOLD,
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  NULL_ADDRESS,
  NULL_ADDRESS_DEAD,
  TRANSACTIONS_TABLE
} from '@/constants';
import { ApiTransaction } from '@/api/generated/models/ApiTransaction';
import { applyTransactionsTypeFilterIndexes } from '@/dbMigrationsLoop/transactions-type-filter-indexes';
import {
  Transaction,
  TRANSACTIONS_BLOCK_VALUE_INDEX,
  TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX
} from '@/entities/ITransaction';
import { env } from '@/env';
import { redisCompareAndSetJson, redisGet } from '@/redis';
import { setSqlExecutor, sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';

jest.mock('@/redis', () => ({
  redisCompareAndSetJson: jest.fn(),
  redisGet: jest.fn()
}));

const redisGetMock = jest.mocked(redisGet);
const redisCompareAndSetJsonMock = jest.mocked(redisCompareAndSetJson);

describe('addRememe', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('writes a token named more than once in one submission once', async () => {
    const original = sqlExecutor;
    const execute = jest.fn().mockResolvedValue([]);
    setSqlExecutor({ execute } as unknown as typeof sqlExecutor);
    try {
      const token = { tokenId: '1', raw: { metadata: {} } };

      await addRememe('0xsubmitter', {
        contract: { address: '0xcontract' },
        references: [1],
        nfts: [token, { tokenId: '2' }, token, { ...token }]
      });

      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls.map(([, params]) => params.token_id)).toEqual([
        '1',
        '2'
      ]);
    } finally {
      setSqlExecutor(original);
    }
  });

  it('persists rememes when optional Alchemy metadata is missing', async () => {
    const executeSpy = jest.spyOn(sqlExecutor, 'execute').mockResolvedValue([]);

    await addRememe('0xsubmitter', {
      contract: {
        address: '0xcontract'
      },
      references: [1],
      nfts: [
        {
          tokenId: '1'
        }
      ]
    });

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(executeSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        contract: '0xcontract',
        token_id: '1',
        deployer: '',
        tokenUri: '',
        tokenType: '',
        image: '',
        animation: '',
        meme_references: '[1]',
        metadata: '{}',
        contract_opensea_data: '{}',
        media: '{}',
        added_by: '0xsubmitter'
      })
    );
  });
});

describe('fetchTransactions', () => {
  beforeEach(() => {
    redisGetMock.mockReset().mockResolvedValue(null);
    redisCompareAndSetJsonMock.mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses index-compatible ordering and seeds the API count cache', async () => {
    const firstTransaction = { transaction: '0xtx1' } as ApiTransaction;
    const secondTransaction = { transaction: '0xtx2' } as ApiTransaction;
    const executeSpy = jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(
        async (sql: string, params?: Record<string, unknown>) => {
          const normalizedSql = normalizeSql(sql);
          if (normalizedSql.includes('sum(count(1)) over () as count')) {
            return [{ count: 250, latest_block: 123, latest_block_count: 3 }];
          }
          if (normalizedSql.startsWith('select transactions.*')) {
            expect(params).toEqual(
              expect.objectContaining({
                transactionLimit: 2,
                transactionOffset: 0
              })
            );
            return [firstTransaction, secondTransaction];
          }
          throw new Error(`Unexpected SQL: ${normalizedSql}`);
        }
      );

    await expect(
      fetchTransactions(1, 1, undefined, MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({
      count: 250,
      page: 1,
      next: 'true',
      data: [firstTransaction]
    });

    const executedSql = executeSpy.mock.calls.map(([sql]) => normalizeSql(sql));
    const dataSql = executedSql.find((sql) =>
      sql.startsWith('select transactions.*')
    );
    // The page's keys come from an index-ordered inner query; the outer
    // query joins only those keys back to rows and ENS names.
    expect(dataSql).toContain(
      'from ( select transactions.block, transactions.transaction, transactions.from_address, transactions.to_address, transactions.contract, transactions.token_id from transactions where contract in (:contracts) order by transactions.block desc, transactions.transaction desc, transactions.from_address desc, transactions.to_address desc, transactions.contract desc, transactions.token_id desc limit :transactionlimit offset :transactionoffset ) page_keys'
    );
    expect(dataSql).toContain(
      'order by page_keys.block desc, page_keys.transaction desc, page_keys.from_address desc, page_keys.to_address desc, page_keys.contract desc, page_keys.token_id desc'
    );
    expect(redisCompareAndSetJsonMock).toHaveBeenCalledWith(
      expect.stringContaining('__SEIZE_TRANSACTION_COUNT_'),
      null,
      expect.objectContaining({
        version: 2,
        revision: expect.any(String),
        count: 250,
        latestBlock: 123,
        latestBlockCount: 3
      }),
      expect.anything()
    );
  });

  it('replaces an invalid cached entry using its revision', async () => {
    redisGetMock.mockResolvedValue({
      version: 1,
      revision: 'invalid-entry-revision',
      count: -1
    });
    jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('sum(count(1)) over () as count')) {
          return [{ count: 1, latest_block: 123, latest_block_count: 1 }];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await expect(
      fetchTransactions(100, 1, undefined, MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({ count: 1, page: 1, next: null, data: [] });

    expect(redisCompareAndSetJsonMock).toHaveBeenCalledWith(
      expect.any(String),
      'invalid-entry-revision',
      expect.objectContaining({
        version: 2,
        revision: expect.any(String),
        count: 1
      }),
      expect.anything()
    );
  });

  it('recounts the boundary block and uses compare-and-set for increments', async () => {
    const fullyRefreshedAt = Date.now();
    const cached = {
      version: 2,
      revision: 'revision-before-increment',
      count: 250,
      latestBlock: 123,
      latestBlockCount: 3,
      fullyRefreshedAt
    };
    redisGetMock.mockResolvedValue(cached);
    const executeSpy = jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(
        async (sql: string, params?: Record<string, unknown>) => {
          const normalizedSql = normalizeSql(sql);
          if (normalizedSql.includes('count(1) as block_count')) {
            expect(normalizedSql).toContain(
              'transactions.block >= :countfromblock'
            );
            expect(params).toEqual(
              expect.objectContaining({ countFromBlock: 123 })
            );
            return [
              { block: 123, block_count: 4 },
              { block: 130, block_count: 2 }
            ];
          }
          if (normalizedSql.startsWith('select transactions.*')) {
            return [];
          }
          throw new Error(`Unexpected SQL: ${normalizedSql}`);
        }
      );

    await expect(
      fetchTransactions(100, 2, undefined, MEMES_CONTRACT, undefined, 'sales')
    ).resolves.toEqual({
      count: 253,
      page: 2,
      next: null,
      data: []
    });

    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(redisCompareAndSetJsonMock).toHaveBeenCalledWith(
      expect.any(String),
      cached.revision,
      expect.objectContaining({
        version: 2,
        revision: expect.any(String),
        count: 253,
        latestBlock: 130,
        latestBlockCount: 2,
        fullyRefreshedAt
      }),
      expect.anything()
    );
  });

  it('returns the reconciled count when a concurrent cache writer wins', async () => {
    const cached = {
      version: 2,
      revision: 'revision-before-conflict',
      count: 250,
      latestBlock: 123,
      latestBlockCount: 3,
      fullyRefreshedAt: Date.now()
    };
    redisGetMock.mockResolvedValue(cached);
    redisCompareAndSetJsonMock.mockResolvedValue(false);
    jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('count(1) as block_count')) {
          return [{ block: 123, block_count: 4 }];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await expect(
      fetchTransactions(100, 1, undefined, MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({ count: 251, page: 1, next: null, data: [] });

    expect(redisCompareAndSetJsonMock).toHaveBeenCalledWith(
      expect.any(String),
      cached.revision,
      expect.objectContaining({
        revision: expect.any(String),
        count: 251,
        latestBlock: 123,
        latestBlockCount: 4
      }),
      expect.anything()
    );
  });

  it('does not rotate the revision when the read replica misses the boundary', async () => {
    redisGetMock.mockResolvedValue({
      version: 2,
      revision: 'stable-revision',
      count: 250,
      latestBlock: 123,
      latestBlockCount: 3,
      fullyRefreshedAt: Date.now()
    });
    jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('count(1) as block_count')) {
          return [];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await expect(
      fetchTransactions(100, 1, undefined, MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({ count: 250, page: 1, next: null, data: [] });

    expect(redisCompareAndSetJsonMock).not.toHaveBeenCalled();
  });

  it('periodically rebases a cached count to include historical backfills', async () => {
    const cached = {
      version: 2,
      revision: 'revision-before-rebase',
      count: 250,
      latestBlock: 123,
      latestBlockCount: 3,
      fullyRefreshedAt: Date.now() - 7 * 60 * 60 * 1000
    };
    redisGetMock.mockResolvedValue(cached);
    const executeSpy = jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('sum(count(1)) over () as count')) {
          expect(normalizedSql).not.toContain('block >= :countfromblock');
          return [{ count: 275, latest_block: 140, latest_block_count: 2 }];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await expect(
      fetchTransactions(100, 1, undefined, MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({
      count: 275,
      page: 1,
      next: null,
      data: []
    });

    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(redisCompareAndSetJsonMock).toHaveBeenCalledWith(
      expect.any(String),
      cached.revision,
      expect.objectContaining({
        version: 2,
        revision: expect.any(String),
        count: 275,
        latestBlock: 140,
        latestBlockCount: 2,
        fullyRefreshedAt: expect.any(Number)
      }),
      expect.anything()
    );
  });

  it('falls back to an uncached exact count for wallet-specific requests', async () => {
    const executeSpy = jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.startsWith('select wallet,display from ens')) {
          return [];
        }
        if (normalizedSql.includes('count(1) as count')) {
          return [{ count: 2, latest_block: 50 }];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await expect(
      fetchTransactions(50, 1, '0xwallet', MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({
      count: 2,
      page: 1,
      next: null,
      data: []
    });

    expect(redisGetMock).not.toHaveBeenCalled();
    expect(redisCompareAndSetJsonMock).not.toHaveBeenCalled();
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });

  it('normalizes mixed-case filters before SQL and cache identity generation', async () => {
    const executeSpy = jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('sum(count(1)) over () as count')) {
          expect(normalizedSql).toContain('where value > 0');
          return [{ count: 1, latest_block: 123, latest_block_count: 1 }];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await fetchTransactions(
      100,
      1,
      undefined,
      MEMES_CONTRACT,
      undefined,
      'Sales'
    );

    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(redisGetMock).toHaveBeenCalledWith(
      expect.stringContaining('__SEIZE_TRANSACTION_COUNT_')
    );
  });

  const noOrderHint =
    '/*+ no_order_index(transactions idx_transaction_block, idx_transactions_contract_block) */';
  it.each<{ name: string; query: TransactionQuery; hint: string | null }>([
    {
      name: 'a type filter alone',
      query: { filter: 'sales' },
      hint: '/*+ index(transactions idx_transactions_block_value) */'
    },
    {
      name: 'a type filter with one contract',
      query: { contracts: MEMES_CONTRACT, filter: 'Transfers' },
      hint: '/*+ index(transactions idx_transactions_contract_block_value) */'
    },
    {
      name: 'a type filter with several contracts',
      query: {
        contracts: `${MEMES_CONTRACT},${GRADIENT_CONTRACT}`,
        filter: 'airdrops'
      },
      hint: '/*+ index(transactions idx_transactions_block_value) */'
    },
    {
      name: 'a type filter with a wallet',
      query: {
        wallets: '0xwallet',
        contracts: MEMES_CONTRACT,
        filter: 'airdrops'
      },
      hint: noOrderHint
    },
    {
      name: 'a type filter with a token',
      query: { nfts: '8', filter: 'mints' },
      hint: noOrderHint
    },
    { name: 'burns', query: { filter: 'burns' }, hint: null },
    {
      name: 'no type filter',
      query: { contracts: MEMES_CONTRACT, nfts: '8' },
      hint: null
    }
  ])('hints the key query for $name', async ({ query, hint }) => {
    const pageSqls: string[] = [];
    jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.startsWith('select wallet,display from ens')) {
          return [];
        }
        if (normalizedSql.includes('count(1)')) {
          return [{ count: 0, latest_block: 0, latest_block_count: 0 }];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          pageSqls.push(normalizedSql);
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await fetchTransactionsFor(query, 100, 3);

    expect(pageSqls).toHaveLength(1);
    const keyQuery = pageSqls[0].slice(pageSqls[0].indexOf('from ( select'));
    const expectedStart = `from ( select ${hint ? `${hint} ` : ''}transactions.block,`;
    expect(keyQuery.slice(0, expectedStart.length)).toBe(expectedStart);
    // Only the key query carries a hint.
    expect(pageSqls[0].split('/*+')).toHaveLength(hint ? 2 : 1);
  });

  it('caps oversized pagination before binding limit and offset', async () => {
    const executeSpy = jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(
        async (sql: string, params?: Record<string, unknown>) => {
          const normalizedSql = normalizeSql(sql);
          if (normalizedSql.includes('sum(count(1)) over () as count')) {
            return [];
          }
          if (normalizedSql.startsWith('select transactions.*')) {
            expect(params).toEqual(
              expect.objectContaining({
                transactionLimit: 101,
                transactionOffset: 999_900
              })
            );
            return [];
          }
          throw new Error(`Unexpected SQL: ${normalizedSql}`);
        }
      );

    await expect(
      fetchTransactions(
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
        undefined,
        MEMES_CONTRACT,
        undefined,
        null
      )
    ).resolves.toEqual({ count: 0, page: 10_000, next: null, data: [] });

    expect(executeSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps serving live rows when Redis read and write operations fail', async () => {
    redisGetMock.mockRejectedValue(new Error('Redis read failed'));
    redisCompareAndSetJsonMock.mockRejectedValue(
      new Error('Redis write failed')
    );
    jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('sum(count(1)) over () as count')) {
          return [{ count: 1, latest_block: 123, latest_block_count: 1 }];
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await expect(
      fetchTransactions(100, 1, undefined, MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({ count: 1, page: 1, next: null, data: [] });
  });

  it('uses a stale cached count if incremental reconciliation fails', async () => {
    redisGetMock.mockResolvedValue({
      version: 2,
      revision: 'revision-before-failure',
      count: 250,
      latestBlock: 123,
      latestBlockCount: 3,
      fullyRefreshedAt: Date.now()
    });
    jest
      .spyOn(sqlExecutor, 'execute')
      .mockImplementation(async (sql: string) => {
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('count(1) as block_count')) {
          throw new Error('Database count failed');
        }
        if (normalizedSql.startsWith('select transactions.*')) {
          return [];
        }
        throw new Error(`Unexpected SQL: ${normalizedSql}`);
      });

    await expect(
      fetchTransactions(100, 1, undefined, MEMES_CONTRACT, undefined, null)
    ).resolves.toEqual({ count: 250, page: 1, next: null, data: [] });
  });
});

const WALLET_A = '0x00000000000000000000000000000000000000aa';
const WALLET_B = '0x00000000000000000000000000000000000000bb';
const WALLET_C = '0x00000000000000000000000000000000000000cc';
const SEED_ADDRESSES = [
  NULL_ADDRESS,
  NULL_ADDRESS_DEAD,
  MANIFOLD,
  WALLET_A,
  WALLET_B,
  WALLET_C
];
const SEED_CONTRACTS = [MEMES_CONTRACT, GRADIENT_CONTRACT, MEMELAB_CONTRACT];
const ENS_NAMES: Record<string, string> = {
  [WALLET_A]: 'alice.eth',
  [WALLET_B]: 'bob.eth'
};

interface SeedTransaction {
  readonly transaction: string;
  readonly block: number;
  readonly from_address: string;
  readonly to_address: string;
  readonly contract: string;
  readonly token_id: number;
  readonly value: number;
}

/**
 * Deterministic rows with few blocks and transactions, so most rows tie on
 * block and many on transaction, and every type filter matches several rows.
 */
function seedTransactions(): SeedTransaction[] {
  // A fixed-seed linear congruential generator keeps the rows stable.
  let state = 6529;
  const pick = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
  const rows = new Map<string, SeedTransaction>();
  for (let i = 0; i < 240; i++) {
    const block = 100 + pick(9);
    const row: SeedTransaction = {
      transaction: `0x${(block * 10 + pick(4)).toString(16).padStart(64, '0')}`,
      block,
      from_address: SEED_ADDRESSES[pick(SEED_ADDRESSES.length)],
      to_address: SEED_ADDRESSES[pick(SEED_ADDRESSES.length)],
      contract: SEED_CONTRACTS[pick(SEED_CONTRACTS.length)],
      token_id: 1 + pick(4),
      value: pick(3) === 0 ? 0 : (1 + pick(4)) / 4
    };
    rows.set(transactionKey(row), row);
  }
  return Array.from(rows.values());
}

const SEEDED_TRANSACTIONS = seedTransactions();

function transactionKey(row: {
  transaction: string;
  from_address: string;
  to_address: string;
  contract: string;
  token_id: number | string;
}): string {
  return [
    row.transaction,
    row.from_address,
    row.to_address,
    row.contract,
    row.token_id
  ]
    .join('|')
    .toLowerCase();
}

interface TransactionQuery {
  readonly wallets?: string;
  readonly contracts?: string;
  readonly nfts?: string;
  readonly filter?: string;
}

const TRANSACTION_QUERIES: TransactionQuery[] = [
  {},
  { contracts: MEMES_CONTRACT },
  { contracts: `${MEMES_CONTRACT},${GRADIENT_CONTRACT}` },
  { filter: 'sales' },
  { filter: 'purchases' },
  { filter: 'airdrops' },
  { filter: 'mints' },
  { filter: 'transfers' },
  { filter: 'burns' },
  { wallets: WALLET_A },
  { wallets: `${WALLET_A},${WALLET_B}` },
  { wallets: 'alice.eth' },
  { wallets: WALLET_A, filter: 'purchases' },
  { wallets: WALLET_A, filter: 'sales' },
  { wallets: WALLET_B, filter: 'burns' },
  { wallets: WALLET_B, filter: 'transfers' },
  { nfts: '1' },
  { nfts: '1,3' },
  { contracts: MEMES_CONTRACT, nfts: '2', filter: 'transfers' },
  { contracts: MEMES_CONTRACT, filter: 'sales' },
  { contracts: GRADIENT_CONTRACT, filter: 'mints' },
  { contracts: `${MEMES_CONTRACT},${GRADIENT_CONTRACT}`, filter: 'airdrops' },
  { contracts: MEMELAB_CONTRACT, filter: 'burns' },
  { nfts: '2', filter: 'airdrops' },
  { wallets: WALLET_C, filter: 'airdrops' },
  { wallets: WALLET_B, contracts: GRADIENT_CONTRACT, filter: 'purchases' },
  {
    wallets: WALLET_C,
    contracts: `${MEMES_CONTRACT},${MEMELAB_CONTRACT}`,
    nfts: '1,2',
    filter: 'mints'
  }
];

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isNull = (address: string) => same(address, NULL_ADDRESS);
const isNullOrDead = (address: string) =>
  isNull(address) || same(address, NULL_ADDRESS_DEAD);

/** What each type filter selects, written out independently of its SQL. */
const TYPE_FILTERS: Record<string, (row: SeedTransaction) => boolean> = {
  sales: isSale,
  purchases: isSale,
  airdrops: (row) => row.value === 0 && isNull(row.from_address),
  mints: (row) =>
    row.value > 0 &&
    (isNull(row.from_address) || same(row.from_address, MANIFOLD)),
  transfers: (row) =>
    row.value === 0 &&
    !isNull(row.from_address) &&
    !isNullOrDead(row.to_address),
  burns: (row) => isNullOrDead(row.to_address)
};

function isSale(row: SeedTransaction): boolean {
  return (
    row.value > 0 &&
    !isNull(row.from_address) &&
    !same(row.from_address, MANIFOLD) &&
    !isNullOrDead(row.to_address)
  );
}

function matchesWallets(row: SeedTransaction, query: TransactionQuery) {
  if (!query.wallets) {
    return true;
  }
  const wallets = query.wallets
    .split(',')
    .map(
      (wallet) =>
        Object.keys(ENS_NAMES).find((it) => ENS_NAMES[it] === wallet) ?? wallet
    );
  const has = (address: string) => wallets.some((it) => same(it, address));
  if (query.filter === 'purchases') {
    return has(row.to_address);
  }
  if (query.filter === 'sales' || query.filter === 'burns') {
    return has(row.from_address);
  }
  return has(row.from_address) || has(row.to_address);
}

function matchesQuery(row: SeedTransaction, query: TransactionQuery) {
  const listed = (list: string | undefined, value: string) =>
    !list || list.split(',').some((it) => same(it, value));
  return (
    matchesWallets(row, query) &&
    listed(query.contracts, row.contract) &&
    listed(query.nfts, `${row.token_id}`) &&
    (!query.filter || TYPE_FILTERS[query.filter](row))
  );
}

/** Newest block first, then the primary key columns, all descending. */
function compareTransactionsNewestFirst(
  a: SeedTransaction,
  b: SeedTransaction
): number {
  const text = (x: string, y: string) =>
    y.toLowerCase().localeCompare(x.toLowerCase(), 'en');
  return (
    b.block - a.block ||
    text(a.transaction, b.transaction) ||
    text(a.from_address, b.from_address) ||
    text(a.to_address, b.to_address) ||
    text(a.contract, b.contract) ||
    b.token_id - a.token_id
  );
}

function expectedTransactions(query: TransactionQuery): SeedTransaction[] {
  return SEEDED_TRANSACTIONS.filter((row) => matchesQuery(row, query)).sort(
    compareTransactionsNewestFirst
  );
}

/** Every seeded row as the API reads it, keyed by its primary key. */
async function readAllTransactionRows(): Promise<Map<string, ApiTransaction>> {
  const rows = await sqlExecutor.execute<ApiTransaction>(
    `SELECT ${TRANSACTIONS_TABLE}.*, ens1.display as from_display, ens2.display as to_display
     FROM ${TRANSACTIONS_TABLE}
     LEFT JOIN ${ENS_TABLE} ens1 ON ${TRANSACTIONS_TABLE}.from_address = ens1.wallet
     LEFT JOIN ${ENS_TABLE} ens2 ON ${TRANSACTIONS_TABLE}.to_address = ens2.wallet`
  );
  return new Map(rows.map((row) => [transactionKey(row), row]));
}

function fetchTransactionsFor(
  query: TransactionQuery,
  pageSize: number,
  page: number
) {
  return fetchTransactions(
    pageSize,
    page,
    query.wallets,
    query.contracts,
    query.nfts,
    query.filter ?? null
  );
}

describeWithSeed(
  'fetchTransactions against MySQL',
  [
    {
      table: TRANSACTIONS_TABLE,
      rows: SEEDED_TRANSACTIONS.map((row, i) => ({
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        transaction_date: new Date(Date.UTC(2025, 0, 1, 0, 0, row.block)),
        ...row,
        token_count: 1 + (i % 2),
        primary_proceeds: 0,
        royalties: i / 100,
        gas_gwei: i,
        gas_price: i * 2,
        gas_price_gwei: i * 3,
        gas: 21000 + i,
        eth_price_usd: 3000,
        value_usd: row.value * 3000,
        gas_usd: i / 10
      }))
    },
    {
      table: ENS_TABLE,
      rows: Object.entries(ENS_NAMES).map(([wallet, display]) => ({
        wallet,
        display
      }))
    }
  ],
  () => {
    const source = new DataSource({
      type: 'mysql',
      host: env.getStringOrThrow('DB_HOST'),
      port: env.getIntOrThrow('DB_PORT'),
      username: env.getStringOrThrow('DB_USER'),
      password: env.getStringOrThrow('DB_PASS'),
      database: env.getStringOrThrow('DB_NAME'),
      entities: [Transaction],
      synchronize: false
    });
    const setTypeFilterIndexesVisible = (visible: boolean) =>
      source.query(
        `ALTER TABLE \`${TRANSACTIONS_TABLE}\`
         ALTER INDEX \`${TRANSACTIONS_BLOCK_VALUE_INDEX.name}\` ${visible ? 'VISIBLE' : 'INVISIBLE'},
         ALTER INDEX \`${TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX.name}\` ${visible ? 'VISIBLE' : 'INVISIBLE'}`
      );

    beforeAll(async () => {
      await source.initialize();
      // Each Jest worker reuses one database across test files, and
      // bounded-schema-sync.db.test.ts can leave it without these
      // migration-managed indexes.
      await applyTransactionsTypeFilterIndexes(source);
    });

    afterAll(async () => {
      await source.destroy();
    });

    beforeEach(() => {
      redisGetMock.mockReset().mockResolvedValue(null);
      redisCompareAndSetJsonMock.mockReset().mockResolvedValue(true);
    });

    it('seeds rows that every query matches', () => {
      const unmatched = TRANSACTION_QUERIES.filter(
        (query) => expectedTransactions(query).length === 0
      );
      expect(unmatched).toEqual([]);
    });

    it('pages through every row once, newest block first, ties broken by the primary key', async () => {
      const expected = expectedTransactions({});
      const pageSize = 7;
      const lastPage = Math.ceil(expected.length / pageSize);
      const seen: string[] = [];
      for (let page = 1; page <= lastPage; page++) {
        const result = await fetchTransactions(
          pageSize,
          page,
          undefined,
          undefined,
          undefined,
          null
        );
        expect(result.count).toBe(expected.length);
        expect(result.page).toBe(page);
        expect(result.next).toBe(page < lastPage ? 'true' : null);
        expect(result.data).toHaveLength(
          page < lastPage
            ? pageSize
            : expected.length - pageSize * (lastPage - 1)
        );
        seen.push(...result.data.map(transactionKey));
      }
      expect(seen).toEqual(expected.map(transactionKey));
    });

    it('returns an empty page with the full count past the last page', async () => {
      const expected = expectedTransactions({ filter: 'burns' });
      const lastPage = Math.ceil(expected.length / 5);
      for (const page of [lastPage + 1, 10_000]) {
        await expect(
          fetchTransactions(5, page, undefined, undefined, undefined, 'burns')
        ).resolves.toEqual({
          count: expected.length,
          page,
          next: null,
          data: []
        });
      }
    });

    it('returns whole rows with ENS names, in the same column order', async () => {
      const allRows = await readAllTransactionRows();
      const result = await fetchTransactions(
        50,
        1,
        'alice.eth',
        undefined,
        undefined,
        null
      );
      expect(result.data.length).toBeGreaterThan(0);
      for (const row of result.data) {
        const reference = allRows.get(transactionKey(row));
        expect(row).toEqual(reference);
        expect(Object.keys(row)).toEqual(Object.keys(reference!));
      }
      expect(
        result.data.some(
          (row) =>
            row.from_display === 'alice.eth' || row.to_display === 'alice.eth'
        )
      ).toBe(true);
    });

    it('serves every filter, page size and page like the reference model', async () => {
      const allRows = await readAllTransactionRows();
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(...TRANSACTION_QUERIES),
          fc.integer({ min: 1, max: 12 }),
          fc.integer({ min: 1, max: 30 }),
          async (query, pageSize, page) => {
            const expected = expectedTransactions(query);
            const pageRows = expected.slice(
              pageSize * (page - 1),
              pageSize * page
            );
            await expect(
              fetchTransactionsFor(query, pageSize, page)
            ).resolves.toEqual({
              count: expected.length,
              page,
              next: expected.length > pageSize * page ? 'true' : null,
              data: pageRows.map((row) => allRows.get(transactionKey(row)))
            });
          }
        ),
        { numRuns: 60 }
      );
    });

    it.each([
      {
        name: 'a sales page',
        query: { filter: 'sales' },
        plan: `Covering index scan on transactions using ${TRANSACTIONS_BLOCK_VALUE_INDEX.name} (reverse)`
      },
      {
        name: 'a transfers page of one contract',
        query: { contracts: MEMES_CONTRACT, filter: 'transfers' },
        plan: `Covering index lookup on transactions using ${TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX.name} (contract=`
      },
      {
        name: 'an airdrops page of two contracts',
        query: {
          contracts: `${MEMES_CONTRACT},${GRADIENT_CONTRACT}`,
          filter: 'airdrops'
        },
        plan: `Covering index scan on transactions using ${TRANSACTIONS_BLOCK_VALUE_INDEX.name} (reverse)`
      }
    ])(
      'reads $name in order from index entries alone',
      async ({ query, plan }) => {
        const pageQueries: { sql: string; params: Record<string, any> }[] = [];
        const execute = sqlExecutor.execute.bind(sqlExecutor);
        const spy = jest
          .spyOn(sqlExecutor, 'execute')
          .mockImplementation(async (sql: string, params?: any) => {
            if (normalizeSql(sql).startsWith('select transactions.*')) {
              pageQueries.push({ sql, params: params ?? {} });
            }
            return execute(sql, params);
          });
        let result: Awaited<ReturnType<typeof fetchTransactionsFor>>;
        try {
          result = await fetchTransactionsFor(query, 3, 2);
        } finally {
          spy.mockRestore();
        }
        expect(result.data).toHaveLength(
          Math.min(3, expectedTransactions(query).length - 3)
        );
        expect(pageQueries).toHaveLength(1);

        const [{ EXPLAIN: explained }] = await sqlExecutor.execute<{
          EXPLAIN: string;
        }>(`EXPLAIN FORMAT=TREE ${pageQueries[0].sql}`, pageQueries[0].params);
        expect(explained).toContain(plan);
        // No sort of whole rows and no row read per skipped entry: only the
        // page's keys are joined back to rows.
        expect(explained).not.toMatch(/Sort: transactions\./);
        expect(explained).not.toMatch(/Table scan on transactions/);
      }
    );

    it('serves the same pages while the indexes are missing or invisible', async () => {
      // `dbMigrationsLoop` creates the indexes before `api` is deployed, but
      // a hint naming an index MySQL cannot use must not change any answer.
      const allRows = await readAllTransactionRows();
      await setTypeFilterIndexesVisible(false);
      try {
        for (const query of TRANSACTION_QUERIES.filter((it) => it.filter)) {
          const expected = expectedTransactions(query);
          for (const [pageSize, page] of [
            [4, 1],
            [4, 2],
            [100, 1]
          ]) {
            await expect(
              fetchTransactionsFor(query, pageSize, page)
            ).resolves.toEqual({
              count: expected.length,
              page,
              next: expected.length > pageSize * page ? 'true' : null,
              data: expected
                .slice(pageSize * (page - 1), pageSize * page)
                .map((row) => allRows.get(transactionKey(row)))
            });
          }
        }
      } finally {
        await setTypeFilterIndexesVisible(true);
      }
    });
  }
);

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}
