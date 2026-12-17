import { DbPoolName, DbQueryOptions } from '../db-query.options';
import { getMintNumberForMintDate } from '../memes-calendar/calendar';
import { setSqlExecutor, SqlExecutor } from '../sql-executor';
import { fetchSubscriptionEligibilityForKeys } from './db.subscriptions';
import {
  fetchDailySubscriptionEligibilityBasis,
  fetchSubscriptionEligibilityForecast,
  fetchSubscriptionEligibilityForecasts,
  getSubscriptionCardCounts,
  getRolloverCardEligibility
} from './subscription-eligibility.db';
import {
  resolveFinalSubscriptionCount,
  resolveRequestedSubscriptionCount
} from './subscription-final-count';

type ExecutedQuery = {
  sql: string;
  params?: Record<string, any>;
  options?: DbQueryOptions;
};

class MockSqlExecutor extends SqlExecutor {
  public readonly queries: ExecutedQuery[] = [];

  constructor(
    private readonly maxSeasonId: number | null,
    private readonly setsByKey: Record<string, number>,
    private readonly opening?: {
      count: number;
      start?: number;
      end?: number;
      ownerBlock?: number;
      indexedCards?: number;
      mintIds?: number[];
      openingSets?: number;
      previousSets: number;
      uniqueByKey?: Record<string, number>;
    }
  ) {
    super();
  }

  async execute<T = any>(
    sql: string,
    params?: Record<string, any>,
    options?: DbQueryOptions
  ): Promise<T[]> {
    this.queries.push({ sql, params, options });
    if (sql.includes('FROM memes_seasons')) {
      if (!this.maxSeasonId) return [];
      const count = this.opening?.count ?? 30;
      const start = this.opening?.start ?? 101;
      return [
        {
          id: this.maxSeasonId,
          start_index: start,
          end_index: this.opening?.end ?? start + count - 1,
          count
        },
        { id: this.maxSeasonId - 1, start_index: 71, end_index: 100, count: 30 }
      ] as T[];
    }
    if (sql.includes('MAX(mint.block)')) {
      const first = Number(params?.first);
      const length =
        this.opening?.indexedCards ?? Number(params?.last) - first + 1;
      const ids =
        this.opening?.mintIds ?? Array.from({ length }, (_, i) => first + i);
      return ids.map((token_id) => ({
        token_id,
        mint_block: 50,
        owner_block: this.opening?.ownerBlock
      })) as T[];
    }
    if (sql.includes('FROM nft_owners_consolidation')) {
      const sets = this.opening?.openingSets;
      return sets === undefined ||
        (params?.chunk && !params.chunk.includes('0xrollover'))
        ? []
        : ([{ consolidation_key: '0xrollover', sets }] as T[]);
    }
    if (sql.includes('consolidation_key IN')) {
      const chunk: string[] = params?.chunk ?? [];
      const setsByKey =
        this.opening && params?.seasonId === this.maxSeasonId! - 1
          ? { '0xrollover': this.opening.previousSets }
          : this.setsByKey;
      return chunk
        .filter((key) => setsByKey[key] !== undefined)
        .map((key) => ({
          consolidation_key: key,
          sets: setsByKey[key],
          unique_cards:
            this.opening?.uniqueByKey?.[key] ??
            (params?.seasonId === this.maxSeasonId
              ? (this.opening?.count ?? 30)
              : 30)
        })) as T[];
    }
    throw new Error(`Unexpected query: ${sql}`);
  }

  async executeNativeQueriesInTransaction<T>(): Promise<T> {
    throw new Error('Not supported in this test');
  }
}

const nextEligibility = async (key: string) =>
  (await fetchSubscriptionEligibilityForecast(key)).nextEligibility;

describe('subscription eligibility forecasts', () => {
  it('defaults every key to 1 with a single query when there are no seasons', async () => {
    const executor = new MockSqlExecutor(null, {});
    setSqlExecutor(executor);

    const result = await fetchSubscriptionEligibilityForecasts([
      '0xA-0xB',
      '0xc'
    ]);

    expect(result.get('0xa-0xb')?.nextEligibility).toBe(1);
    expect(result.get('0xc')?.nextEligibility).toBe(1);
    expect(executor.queries).toHaveLength(1);
  });

  it('maps card sets per key, defaults missing/zero-set keys to 1 and lowercases keys', async () => {
    const executor = new MockSqlExecutor(11, {
      '0xa-0xb': 3,
      '0xzero': 0
    });
    setSqlExecutor(executor);

    const result = await fetchSubscriptionEligibilityForecasts([
      '0xA-0xB',
      '0xZERO',
      '0xmissing',
      '',
      '0xA-0xB' // duplicate
    ]);

    expect(result.get('0xa-0xb')?.nextEligibility).toBe(3);
    expect(result.get('0xzero')?.nextEligibility).toBe(1);
    expect(result.get('0xmissing')?.nextEligibility).toBe(1);
    expect(result.has('')).toBe(false);
    // one season query + one IN query for the three distinct keys
    expect(executor.queries).toHaveLength(2);
    expect(executor.queries[1].params?.chunk).toEqual([
      '0xa-0xb',
      '0xzero',
      '0xmissing'
    ]);
    expect(executor.queries[1].params?.seasonId).toBe(11);
  });

  it('chunks the IN query above 5000 distinct keys', async () => {
    const keys = Array.from({ length: 5001 }, (_, i) => `0xkey${i}`);
    const executor = new MockSqlExecutor(11, {});
    setSqlExecutor(executor);

    await fetchSubscriptionEligibilityForecasts(keys);

    // 1 season query + 2 chunked IN queries
    expect(executor.queries).toHaveLength(3);
    expect(executor.queries[1].params?.chunk).toHaveLength(5000);
    expect(executor.queries[2].params?.chunk).toHaveLength(1);
  });
});

describe('next eligibility for one account', () => {
  it('returns the card set count when present', async () => {
    setSqlExecutor(new MockSqlExecutor(11, { '0xa-0xb': 4 }));
    await expect(nextEligibility('0xA-0xB')).resolves.toBe(4);
  });

  it('returns 1 when the key has no card sets', async () => {
    setSqlExecutor(new MockSqlExecutor(11, {}));
    await expect(nextEligibility('0xnobody')).resolves.toBe(1);
  });

  it('returns 1 when there are no seasons', async () => {
    setSqlExecutor(new MockSqlExecutor(null, {}));
    await expect(nextEligibility('0xa-0xb')).resolves.toBe(1);
  });
});

describe('season rollover eligibility', () => {
  it('rechecks only inconsistent multi-set totals in one daily batch and leaves ordinary bulk lookups alone', async () => {
    const executor = new MockSqlExecutor(
      17,
      { regular: 10, '0xrollover': 10, missing: 10, one: 1, zero: 0 },
      {
        count: 39,
        start: 556,
        previousSets: 5,
        ownerBlock: 50,
        openingSets: 8,
        uniqueByKey: { '0xrollover': 38, missing: 38, one: 38, zero: 1 }
      }
    );
    setSqlExecutor(executor);
    const keys = ['regular', '0xrollover', 'missing', 'one', 'zero'];
    const reads = { forcePool: DbPoolName.WRITE };
    const basis = await fetchDailySubscriptionEligibilityBasis(595);
    expect(
      await fetchSubscriptionEligibilityForKeys(keys, reads, basis)
    ).toEqual(
      new Map([
        ['regular', 10],
        ['0xrollover', 8],
        ['missing', 1],
        ['one', 1],
        ['zero', 1]
      ])
    );
    await fetchSubscriptionEligibilityForKeys(
      ['regular', 'one', 'zero'],
      reads,
      basis
    );
    expect(
      executor.queries.filter(({ sql }) => sql.includes('MAX(mint.block)'))
    ).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ first: 594, last: 594 }),
        options: reads
      })
    ]);
    expect(
      executor.queries.filter((q) =>
        q.sql.includes('FROM nft_owners_consolidation')
      )
    ).toEqual([
      expect.objectContaining({
        options: reads,
        sql: expect.stringContaining('token_id IN (:tokenIds)'),
        params: expect.objectContaining({
          tokenIds: Array.from({ length: 39 }, (_, i) => 556 + i),
          cardCount: 39,
          chunk: ['0xrollover', 'missing']
        })
      })
    ]);
  });

  it.each([{ indexedCards: 0 }, { ownerBlock: 49 }])(
    'blocks a stale recheck for card 3 while the previous season needs indexing (%j)',
    async (lag) => {
      const executor = new MockSqlExecutor(
        18,
        {},
        {
          count: 2,
          previousSets: 10,
          uniqueByKey: { '0xrollover': 29 },
          ownerBlock: 50,
          ...lag
        }
      );
      setSqlExecutor(executor);
      const basis = await fetchDailySubscriptionEligibilityBasis(103);
      await expect(
        fetchSubscriptionEligibilityForKeys(
          ['0xrollover'],
          { forcePool: DbPoolName.WRITE },
          basis
        )
      ).rejects.toThrow(
        'ownership index is not ready for subscription list #103 (indexed card #100'
      );
      expect(
        executor.queries.some(({ sql }) =>
          sql.includes('FROM nft_owners_consolidation')
        )
      ).toBe(false);
    }
  );

  it('skips mint reads for consistent daily totals and shares one check across stale batches', async () => {
    const executor = new MockSqlExecutor(
      18,
      { regular: 10, skipped: 10, other: 2 },
      {
        count: 4,
        start: 595,
        previousSets: 10,
        ownerBlock: 50,
        uniqueByKey: { skipped: 3, other: 3 }
      }
    );
    setSqlExecutor(executor);
    const basis = await fetchDailySubscriptionEligibilityBasis(599);
    const read = (key: string) =>
      fetchSubscriptionEligibilityForKeys(
        [key],
        { forcePool: DbPoolName.WRITE },
        basis
      );
    expect((await read('regular')).get('regular')).toBe(10);
    expect(executor.queries).toHaveLength(2);
    expect((await read('skipped')).get('skipped')).toBe(1);
    expect((await read('other')).get('other')).toBe(1);
    expect(
      executor.queries.filter((q) => q.sql.includes('MAX(mint.block)'))
    ).toHaveLength(1);
  });

  it('checks only stale multi-set forecasts and keeps the previous estimate until the index catches up', async () => {
    const state = {
      count: 39,
      start: 556,
      previousSets: 10,
      ownerBlock: 49,
      openingSets: 5,
      uniqueByKey: { '0xrollover': 38, missing: 38, one: 3 }
    };
    const executor = new MockSqlExecutor(
      17,
      { regular: 10, '0xrollover': 10, missing: 10, one: 1 },
      state
    );
    setSqlExecutor(executor);
    const keys = ['regular', '0xRollover', 'missing', 'one', 'MISSING'];
    const pending = await fetchSubscriptionEligibilityForecasts(keys);
    expect(
      getRolloverCardEligibility(595, pending.get('missing')?.rollover)
    ).toEqual({ count: 10, estimated: true });
    expect(
      getRolloverCardEligibility(595, pending.get('regular')?.rollover)
    ).toEqual({ count: 10, estimated: false });
    expect(
      executor.queries.some((q) =>
        q.sql.includes('FROM nft_owners_consolidation')
      )
    ).toBe(false);
    state.ownerBlock = 50;
    const forecasts = await fetchSubscriptionEligibilityForecasts(keys);
    expect(Array.from(forecasts.values(), (f) => f.nextEligibility)).toEqual([
      10, 5, 1, 1
    ]);
    expect(
      executor.queries.filter((q) =>
        q.sql.includes('FROM nft_owners_consolidation')
      )
    ).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({
          chunk: ['0xrollover', 'missing'],
          cardCount: 39
        })
      })
    ]);
    const skipped = await fetchSubscriptionEligibilityForecast('missing');
    for (const id of [595, 596, 597]) {
      expect(getRolloverCardEligibility(id, skipped.rollover)).toEqual({
        count: 1,
        estimated: false
      });
      expect(getSubscriptionCardCounts(id, skipped).requestLimit).toBe(1);
    }
  });

  it.each([1, 2])(
    'verifies the previous season after %i indexed opening cards',
    async (count) => {
      const executor = new MockSqlExecutor(
        18,
        {},
        {
          count,
          previousSets: 10,
          ownerBlock: 50,
          uniqueByKey: { '0xrollover': 29 }
        }
      );
      setSqlExecutor(executor);
      const forecast = await fetchSubscriptionEligibilityForecast('0xrollover');
      expect(forecast.nextEligibility).toBe(1);
      expect(getSubscriptionCardCounts(103, forecast).requestLimit).toBe(1);
      expect(
        executor.queries.some(
          (q) => q.params?.cardCount === 30 && q.params?.tokenIds.at(-1) === 100
        )
      ).toBe(true);
    }
  );

  it('rechecks a skipped current-season card after the opening and keeps healthy profiles on the fast path', async () => {
    const executor = new MockSqlExecutor(
      18,
      { regular: 10, skipped: 10 },
      {
        count: 4,
        start: 595,
        previousSets: 12,
        ownerBlock: 50,
        uniqueByKey: { skipped: 3 }
      }
    );
    setSqlExecutor(executor);
    await expect(
      fetchSubscriptionEligibilityForecast('regular')
    ).resolves.toEqual({ nextEligibility: 10 });
    expect(executor.queries).toHaveLength(2);
    await expect(
      fetchSubscriptionEligibilityForecast('skipped')
    ).resolves.toEqual({ nextEligibility: 1 });
    expect(executor.queries.at(-1)?.params).toMatchObject({
      tokenIds: [595, 596, 597, 598],
      chunk: ['skipped']
    });
  });

  it('checks the latest mint only once across multiple batches of stale accounts', async () => {
    const keys = Array.from({ length: 5001 }, (_, i) => `key${i}`);
    keys.push('healthy');
    const executor = new MockSqlExecutor(
      18,
      Object.fromEntries(keys.map((key) => [key, 10])),
      {
        count: 4,
        previousSets: 10,
        ownerBlock: 50,
        openingSets: 5,
        uniqueByKey: Object.fromEntries(
          keys.map((key) => [key, key === 'healthy' ? 4 : 3])
        )
      }
    );
    setSqlExecutor(executor);
    const basis = await fetchDailySubscriptionEligibilityBasis(105);
    const result = await fetchSubscriptionEligibilityForKeys(
      keys,
      { forcePool: DbPoolName.WRITE },
      basis
    );
    expect(result.size).toBe(keys.length);
    expect(
      executor.queries.filter(({ sql }) => sql.includes('MAX(mint.block)'))
    ).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ first: 104, last: 104 })
      })
    ]);
    const reads = executor.queries.filter(({ sql }) =>
      sql.includes('FROM nft_owners_consolidation')
    );
    expect(reads).toHaveLength(1);
    expect(reads[0].sql).not.toContain('consolidation_key IN');
    expect(reads[0].params?.tokenIds).toEqual([101, 102, 103, 104]);
    expect(result.get('healthy')).toBe(10);
    expect(result.has('0xrollover')).toBe(false);
    expect(result.get('key0')).toBe(1);
  });

  it('previews the next season only from midnight UTC on the last scheduled mint day', async () => {
    jest.useFakeTimers();
    try {
      const current = { count: 38, start: 556, previousSets: 3 };
      setSqlExecutor(new MockSqlExecutor(17, { regular: 10 }, current));
      const forecast = () => fetchSubscriptionEligibilityForecast('regular');
      jest.setSystemTime(new Date('2026-12-29T23:59:59Z'));
      expect(await forecast()).toEqual({ nextEligibility: 10 });
      jest.setSystemTime(new Date('2026-12-30T00:00:00Z'));
      const { rollover } = await forecast();
      expect(getRolloverCardEligibility(594, rollover)).toBeUndefined();
      for (const id of [595, 596, 597]) {
        expect(getRolloverCardEligibility(id, rollover)).toEqual({
          count: 10,
          estimated: true
        });
      }
      for (const id of [598, 633]) {
        expect(getRolloverCardEligibility(id, rollover)).toEqual({
          count: null,
          estimated: true
        });
      }
      expect(getRolloverCardEligibility(634, rollover)).toBeUndefined();
      current.count = 39;
      const indexed = await forecast();
      expect(getRolloverCardEligibility(595, indexed.rollover)).toEqual({
        count: 10,
        estimated: false
      });
      expect(getRolloverCardEligibility(598, indexed.rollover)).toEqual({
        count: null,
        estimated: true
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('identifies the first scheduled January drop before the season index has an opening row', async () => {
    const first = getMintNumberForMintDate(new Date('2027-01-01T00:00:00Z'));
    setSqlExecutor(
      new MockSqlExecutor(
        17,
        { '0xrollover': 10 },
        {
          count: 39,
          start: first - 39,
          previousSets: 8
        }
      )
    );
    await expect(
      fetchSubscriptionEligibilityForecast('0xrollover')
    ).resolves.toMatchObject({
      nextEligibility: 10,
      rollover: {
        firstTokenId: first,
        nextCardPosition: 1,
        previousSeasonEligibility: 10,
        currentSeasonEligibility: null
      }
    });
  });

  it.each([
    [1, 5, 10],
    [1, 7, 10],
    [2, 4, 10],
    [3, 4, 4]
  ])(
    'forecasts %i indexed opening cards with %i complete sets',
    async (count, sets, next) => {
      const executor = new MockSqlExecutor(
        18,
        { '0xrollover': 99 },
        {
          count,
          openingSets: sets,
          ownerBlock: 50,
          previousSets: 10
        }
      );
      setSqlExecutor(executor);
      await expect(
        fetchSubscriptionEligibilityForecast('0xRollover')
      ).resolves.toMatchObject({
        nextEligibility: next,
        rollover: {
          nextCardPosition: count + 1,
          previousSeasonEligibility: 10,
          currentSeasonEligibility: sets
        }
      });
      expect(
        executor.queries.every(
          (query) => query.options?.forcePool !== DbPoolName.WRITE
        )
      ).toBe(true);
      expect(executor.queries).toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({
            tokenIds: [101, 102, 103].slice(0, count),
            cardCount: count
          })
        })
      );
    }
  );

  it('keeps the previous complete projection when the second mint is still being indexed', async () => {
    setSqlExecutor(
      new MockSqlExecutor(
        18,
        {},
        {
          count: 2,
          indexedCards: 1,
          openingSets: 5,
          ownerBlock: 50,
          previousSets: 10
        }
      )
    );
    await expect(
      fetchSubscriptionEligibilityForecast('0xrollover')
    ).resolves.toMatchObject({
      nextEligibility: 10,
      rollover: { nextCardPosition: 3, currentSeasonEligibility: 5 }
    });
  });

  it('runs rollover reads one at a time on the caller transaction', async () => {
    const executor = new MockSqlExecutor(
      18,
      {},
      {
        count: 2,
        openingSets: 5,
        ownerBlock: 50,
        previousSets: 10
      }
    );
    const options = { wrappedConnection: { connection: {} } };
    const execute = executor.execute.bind(executor);
    let active = false;
    jest.spyOn(executor, 'execute').mockImplementation(async (...args) => {
      expect(active).toBe(false);
      active = true;
      try {
        return await execute(...args);
      } finally {
        active = false;
      }
    });
    setSqlExecutor(executor);

    await expect(
      fetchSubscriptionEligibilityForecast('0xrollover', options)
    ).resolves.toMatchObject({
      nextEligibility: 10,
      rollover: { currentSeasonEligibility: 5 }
    });
    expect(
      executor.queries.map(({ options: queryOptions }) => queryOptions)
    ).toEqual([options, options, options, options]);
  });

  it('uses the last verified projection until the third card ownership catches up', async () => {
    const opening = {
      count: 3,
      indexedCards: 2,
      openingSets: 5,
      ownerBlock: 50,
      previousSets: 10
    };
    const executor = new MockSqlExecutor(18, {}, opening);
    setSqlExecutor(executor);

    await expect(
      fetchSubscriptionEligibilityForecast('0xrollover')
    ).resolves.toMatchObject({
      nextEligibility: 5,
      rollover: { nextCardPosition: 4, currentSeasonEligibility: 5 }
    });
    expect(
      executor.queries.filter(({ sql }) => sql.includes('MAX(mint.block)'))
    ).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ last: 103 })
      })
    ]);
    const pending = await fetchSubscriptionEligibilityForecast('0xrollover');
    expect(getRolloverCardEligibility(104, pending.rollover)).toEqual({
      count: 5,
      estimated: true
    });
    await expect(fetchDailySubscriptionEligibilityBasis(104)).rejects.toThrow(
      'indexed opening cards 2/3'
    );

    opening.indexedCards = 3;
    opening.openingSets = 4;
    const ready = await fetchSubscriptionEligibilityForecast('0xrollover');
    expect(ready.nextEligibility).toBe(4);
    expect(getRolloverCardEligibility(104, ready.rollover)).toBeUndefined();
    await expect(
      fetchDailySubscriptionEligibilityBasis(104)
    ).resolves.toMatchObject({
      openingCards: { first: 101, last: 103, count: 3 }
    });
  });

  it('rejects gaps in the indexed season opening before choosing a daily basis', async () => {
    const opening = { count: 2, end: 103, previousSets: 10, ownerBlock: 50 };
    const executor = new MockSqlExecutor(18, {}, opening);
    setSqlExecutor(executor);

    await expect(fetchDailySubscriptionEligibilityBasis(104)).rejects.toThrow(
      'season index is not ready for subscription list #104'
    );
    expect(executor.queries).toHaveLength(1);

    opening.end = 102;
    await expect(
      fetchDailySubscriptionEligibilityBasis(103)
    ).resolves.toMatchObject({
      seasonId: 17,
      verifySeason: { first: 71, last: 100, count: 30 }
    });
  });

  it('updates the estimate after a sale without reducing cards 1–3 eligibility', async () => {
    const opening = {
      count: 2,
      openingSets: 12,
      ownerBlock: 50,
      previousSets: 12
    };
    setSqlExecutor(new MockSqlExecutor(18, {}, opening));

    await expect(
      fetchSubscriptionEligibilityForecast('0xrollover')
    ).resolves.toMatchObject({
      nextEligibility: 12,
      rollover: { nextCardPosition: 3, currentSeasonEligibility: 12 }
    });

    opening.openingSets = 10;

    await expect(
      fetchSubscriptionEligibilityForecast('0xrollover')
    ).resolves.toMatchObject({
      nextEligibility: 12,
      rollover: { nextCardPosition: 3, currentSeasonEligibility: 10 }
    });
  });

  it.each([
    [30, 11, 12],
    [1, 11, 12],
    [2, 11, 12],
    [3, 12, 8],
    [4, 12, 6]
  ])(
    'looks up the right basis after %i indexed releases',
    async (count, seasonId, expected) => {
      const executor = new MockSqlExecutor(
        12,
        { '0xrollover': count <= 3 ? 100 : 6 },
        {
          count,
          openingSets: 8,
          ownerBlock: 50,
          previousSets: 12
        }
      );
      if (count === 30) {
        // The new season has no indexed releases yet.
        setSqlExecutor(new MockSqlExecutor(11, { '0xrollover': 12 }));
        await expect(nextEligibility('0xrollover')).resolves.toBe(expected);
        return;
      }
      setSqlExecutor(executor);
      await expect(nextEligibility('0xrollover')).resolves.toBe(expected);
      if (count !== 3) {
        expect(
          executor.queries.some((q) => q.params?.seasonId === seasonId)
        ).toBe(true);
      } else {
        expect(
          executor.queries.find((q) => q.params?.tokenIds)?.params
        ).toMatchObject({
          tokenIds: [101, 102, 103],
          cardCount: 3
        });
      }
    }
  );

  it('rejects a daily build while either index is behind, then caps the final quantity without changing the saved choice', async () => {
    const saved = { subscribed_count: 12, automatic_subscription: false };
    setSqlExecutor(new MockSqlExecutor(12, {}, { count: 2, previousSets: 12 }));
    await expect(fetchDailySubscriptionEligibilityBasis(104)).rejects.toThrow(
      'season index is not ready'
    );

    const input = {
      count: 3,
      previousSets: 12,
      openingSets: 8,
      ownerBlock: 49
    };
    setSqlExecutor(new MockSqlExecutor(12, { '0xrollover': 100 }, input));
    await expect(fetchDailySubscriptionEligibilityBasis(104)).rejects.toThrow(
      'ownership index is not ready'
    );

    const executor = new MockSqlExecutor(
      12,
      { '0xrollover': 100 },
      { ...input, ownerBlock: 50 }
    );
    setSqlExecutor(executor);
    const basis = await fetchDailySubscriptionEligibilityBasis(104);
    const reads = { forcePool: DbPoolName.WRITE };
    const eligibility = (
      await fetchSubscriptionEligibilityForKeys(['0xrollover'], reads, basis)
    ).get('0xrollover')!;
    const requested = resolveRequestedSubscriptionCount(
      saved,
      { subscribe_all_editions: true },
      eligibility
    );
    expect(resolveFinalSubscriptionCount(eligibility, requested, 12)).toBe(8);
    expect(resolveFinalSubscriptionCount(eligibility, requested, 6)).toBe(6);
    expect(saved.subscribed_count).toBe(12);
    expect(executor.queries).toHaveLength(3);
    expect(
      executor.queries.every(
        (query) => query.options?.forcePool === DbPoolName.WRITE
      )
    ).toBe(true);
  });

  it.each([
    [{ indexedCards: 2 }, 'indexed opening cards 2/3'],
    [{ mintIds: [101, 103] }, 'indexed opening cards 2/3']
  ])(
    'blocks publication when opening ownership still needs indexing (%j)',
    async (state, reason) => {
      setSqlExecutor(
        new MockSqlExecutor(
          12,
          {},
          {
            count: 3,
            previousSets: 12,
            ownerBlock: 60,
            ...state
          }
        )
      );
      await expect(fetchDailySubscriptionEligibilityBasis(104)).rejects.toThrow(
        reason
      );
    }
  );

  it('projects only consecutive ready cards across an indexing gap', async () => {
    const db = new MockSqlExecutor(
      18,
      {},
      {
        count: 3,
        previousSets: 10,
        ownerBlock: 50,
        openingSets: 7,
        mintIds: [101, 103]
      }
    );
    setSqlExecutor(db);
    const forecast = await fetchSubscriptionEligibilityForecast('0xrollover');
    expect(getRolloverCardEligibility(104, forecast.rollover)).toEqual({
      count: 7,
      estimated: true
    });
    expect(
      db.queries.find((q) => q.params?.tokenIds)?.params?.tokenIds
    ).toEqual([101]);
  });

  it('can build a genesis list before the season index has rows', async () => {
    setSqlExecutor(new MockSqlExecutor(null, {}));
    await expect(fetchDailySubscriptionEligibilityBasis(1)).resolves.toEqual({
      seasonId: null
    });
    await expect(fetchDailySubscriptionEligibilityBasis(2)).rejects.toThrow(
      'season index is not ready'
    );
  });

  it('gives a subscriber missing an opening card the minimum eligibility', async () => {
    setSqlExecutor(
      new MockSqlExecutor(
        12,
        { '0xrollover': 100 },
        { count: 3, previousSets: 12, ownerBlock: 50 }
      )
    );
    await expect(nextEligibility('0xrollover')).resolves.toBe(1);
  });
});
