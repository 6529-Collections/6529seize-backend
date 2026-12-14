import * as fc from 'fast-check';
import * as mysql from 'mysql2';
import {
  chunkSqlInListValues,
  dealSqlInListValues,
  querySqlInListChunks,
  SQL_IN_LIST_CHUNK_BYTES,
  SQL_IN_LIST_PAGE_VALUES,
  sqlInListBytes
} from './sql-in-list-chunks';

function inlinedBytes(values: readonly (string | number)[]): number {
  return Buffer.byteLength(
    values.map((value) => mysql.escape(value)).join(', '),
    'utf8'
  );
}

describe('chunkSqlInListValues', () => {
  it('returns no chunks for no values', () => {
    expect(chunkSqlInListValues([])).toEqual([]);
  });

  it('keeps 250 wave UUIDs (about 10 KB) in one chunk and splits 1,000', () => {
    const ids = Array.from(
      { length: 1_000 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    expect(chunkSqlInListValues(ids.slice(0, 250))).toHaveLength(1);
    const chunks = chunkSqlInListValues(ids);
    expect(chunks.length).toBe(4);
    for (const chunk of chunks) {
      expect(inlinedBytes(chunk)).toBeLessThanOrEqual(SQL_IN_LIST_CHUNK_BYTES);
    }
    expect(chunks.flat()).toEqual(ids);
  });

  it('dedupes in first-occurrence order', () => {
    expect(chunkSqlInListValues(['b', 'a', 'b', 'c', 'a'], 1_000)).toEqual([
      ['b', 'a', 'c']
    ]);
  });

  it('puts a value larger than the budget in its own chunk', () => {
    const big = 'x'.repeat(50);
    expect(chunkSqlInListValues(['a', big, 'b'], 10)).toEqual([
      ['a'],
      [big],
      ['b']
    ]);
  });

  it('rejects a non-positive budget', () => {
    expect(() => chunkSqlInListValues(['a'], 0)).toThrow(RangeError);
    expect(() => chunkSqlInListValues(['a'], Number.NaN)).toThrow(RangeError);
    expect(() => chunkSqlInListValues(['a'], 100, 0)).toThrow(RangeError);
  });

  it('also bounds each chunk by a value count', () => {
    const values = Array.from({ length: 205 }, (_, index) => `id-${index}`);
    const chunks = chunkSqlInListValues(
      values,
      SQL_IN_LIST_CHUNK_BYTES,
      SQL_IN_LIST_PAGE_VALUES
    );
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 5]);
    expect(chunks.flat()).toEqual(values);
  });

  it('closes a chunk on whichever bound comes first, at the boundary', () => {
    // Each escapes to 2 + 2 * 98 bytes: about 60 fit the byte budget.
    const values = Array.from(
      { length: 150 },
      (_, index) => `${index}`.padStart(4, '0') + "'".repeat(94)
    );
    const chunks = chunkSqlInListValues(
      values,
      SQL_IN_LIST_CHUNK_BYTES,
      SQL_IN_LIST_PAGE_VALUES
    );
    expect(chunks.flat()).toEqual(values);
    chunks.forEach((chunk, index) => {
      expect(chunk.length).toBeLessThanOrEqual(SQL_IN_LIST_PAGE_VALUES);
      expect(inlinedBytes(chunk)).toBeLessThanOrEqual(SQL_IN_LIST_CHUNK_BYTES);
      const next = chunks[index + 1]?.[0];
      if (next !== undefined && chunk.length < SQL_IN_LIST_PAGE_VALUES)
        expect(inlinedBytes([...chunk, next])).toBeGreaterThan(
          SQL_IN_LIST_CHUNK_BYTES
        );
    });
  });

  it('partitions distinct values in order within the byte budget', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.string({ maxLength: 60 }), fc.integer()), {
          maxLength: 300
        }),
        fc.integer({ min: 1, max: 2_000 }),
        (values, maxBytes) => {
          const chunks = chunkSqlInListValues(values, maxBytes);
          expect(chunks.flat()).toEqual(Array.from(new Set(values)));
          for (const chunk of chunks) {
            expect(chunk.length).toBeGreaterThan(0);
            if (chunk.length > 1) {
              expect(inlinedBytes(chunk)).toBeLessThanOrEqual(maxBytes);
            }
          }
        }
      ),
      { numRuns: 200 }
    );
  });
});

describe('dealSqlInListValues', () => {
  it('returns no groups for no values', () => {
    expect(dealSqlInListValues([], { groups: 8 })).toEqual([]);
  });

  it('deals values out in turn, so neighbours land in different groups', () => {
    expect(
      dealSqlInListValues(['a', 'b', 'c', 'd', 'e'], { groups: 2 })
    ).toEqual([
      ['a', 'c', 'e'],
      ['b', 'd']
    ]);
  });

  it('never makes more groups than values', () => {
    expect(dealSqlInListValues(['a', 'b'], { groups: 8 })).toEqual([
      ['a'],
      ['b']
    ]);
  });

  it('uses fewer groups while a group would hold too few values', () => {
    const values = Array.from({ length: 20 }, (_, index) => `v${index}`);
    const options = { groups: 8, minValuesPerGroup: 5 };
    expect(dealSqlInListValues(values, options)).toHaveLength(4);
    expect(dealSqlInListValues(values.slice(0, 5), options)).toEqual([
      values.slice(0, 5)
    ]);
    expect(dealSqlInListValues(values.slice(0, 6), options)).toHaveLength(2);
  });

  it('dedupes in first-occurrence order', () => {
    expect(
      dealSqlInListValues(['b', 'a', 'b', 'c', 'a'], { groups: 2 })
    ).toEqual([['b', 'c'], ['a']]);
  });

  it('keeps 2,000 wallet addresses in 8 statements within the byte budget', () => {
    const addresses = Array.from(
      { length: 2_000 },
      (_, index) => `0x${index.toString(16).padStart(40, '0')}`
    );
    const groups = dealSqlInListValues(addresses, { groups: 8 });
    expect(groups).toHaveLength(8);
    for (const group of groups) {
      expect(group).toHaveLength(250);
      expect(inlinedBytes(group)).toBeLessThanOrEqual(SQL_IN_LIST_CHUNK_BYTES);
    }
  });

  it('adds groups when the asked number would not fit the byte budget', () => {
    // Each escapes to 12 bytes; with the separators 4 fit a 60 byte budget.
    const values = Array.from({ length: 16 }, (_, index) =>
      `${index}`.padStart(10, '0')
    );
    const groups = dealSqlInListValues(values, { groups: 2, maxBytes: 60 });
    expect(groups).toHaveLength(4);
    for (const group of groups) {
      expect(inlinedBytes(group)).toBeLessThanOrEqual(60);
    }
  });

  it('adds groups a whole round at a time', () => {
    // Each escapes to 12 bytes; 16 of them need 4 groups of a 60 byte budget.
    const values = Array.from({ length: 16 }, (_, index) =>
      `${index}`.padStart(10, '0')
    );
    const groups = dealSqlInListValues(values, { groups: 3, maxBytes: 60 });
    expect(groups).toHaveLength(6);
    expect(groups.flat()).toHaveLength(16);
  });

  it('adds groups when dealing leaves one group over the budget', () => {
    // Two groups would hold 26 bytes in total, but the long values would all
    // be dealt to the first one.
    const values = ['aaaaaa', 'b', 'cccccc', 'd'];
    expect(inlinedBytes(values)).toBeLessThanOrEqual(2 * 16);
    const groups = dealSqlInListValues(values, { groups: 2, maxBytes: 16 });
    expect(groups.length).toBeGreaterThan(2);
    for (const group of groups) {
      expect(inlinedBytes(group)).toBeLessThanOrEqual(16);
    }
  });

  it('puts a value larger than the budget in its own group', () => {
    const big = 'x'.repeat(50);
    expect(
      dealSqlInListValues(['a', big, 'b', 'c'], { groups: 2, maxBytes: 10 })
    ).toEqual([['a', 'c'], ['b'], [big]]);
  });

  it('rejects options that cannot form groups', () => {
    expect(() => dealSqlInListValues(['a'], { groups: 0 })).toThrow(RangeError);
    expect(() => dealSqlInListValues(['a'], { groups: Number.NaN })).toThrow(
      RangeError
    );
    expect(() =>
      dealSqlInListValues(['a'], { groups: 1, minValuesPerGroup: Number.NaN })
    ).toThrow(RangeError);
    expect(() =>
      dealSqlInListValues(['a'], { groups: 1, minValuesPerGroup: 0 })
    ).toThrow(RangeError);
    expect(() =>
      dealSqlInListValues(['a'], { groups: 1, maxBytes: Number.NaN })
    ).toThrow(RangeError);
  });

  it('partitions distinct values within the byte budget, dealt in turn', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.string({ maxLength: 60 }), fc.integer()), {
          maxLength: 300
        }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 1, max: 2_000 }),
        (values, groupCount, minValuesPerGroup, maxBytes) => {
          const distinct = Array.from(new Set(values));
          const fitting = distinct.filter(
            (value) => inlinedBytes([value]) <= maxBytes
          );
          const groups = dealSqlInListValues(values, {
            groups: groupCount,
            minValuesPerGroup,
            maxBytes
          });
          const dealt = groups.slice(
            0,
            groups.length - (distinct.length - fitting.length)
          );
          const alone = groups.slice(dealt.length);

          expect(alone.flat()).toEqual(
            distinct.filter((value) => !fitting.includes(value))
          );
          for (const group of alone) {
            expect(group).toHaveLength(1);
          }
          // Dealt in turn: value i sits in group i mod the group count.
          fitting.forEach((value, index) => {
            expect(dealt[index % dealt.length]).toContain(value);
          });
          expect(dealt.flat()).toHaveLength(fitting.length);
          for (const group of dealt) {
            expect(group.length).toBeGreaterThan(0);
            expect(inlinedBytes(group)).toBeLessThanOrEqual(maxBytes);
          }
          // The byte budget alone may ask for more groups than the caller,
          // and then in whole rounds unless every value is alone.
          if (inlinedBytes(fitting) <= maxBytes) {
            expect(dealt.length).toBeLessThanOrEqual(groupCount);
          }
          const perRound = Math.min(
            groupCount,
            Math.ceil(fitting.length / minValuesPerGroup)
          );
          if (dealt.length < fitting.length) {
            expect(dealt.length % perRound).toBe(0);
          }
        }
      ),
      { numRuns: 300 }
    );
  });
});

describe('sqlInListBytes', () => {
  it('measures the distinct values as the driver inlines them', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.string({ maxLength: 40 }), fc.integer()), {
          maxLength: 50
        }),
        (values) => {
          expect(sqlInListBytes(values)).toBe(
            inlinedBytes(Array.from(new Set(values)))
          );
        }
      ),
      { numRuns: 100 }
    );
  });
});

describe('querySqlInListChunks', () => {
  it('runs nothing for an empty list', async () => {
    const query = jest.fn();
    await expect(querySqlInListChunks([], query)).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('runs chunks concurrently and concatenates rows in chunk order', async () => {
    const started: string[][] = [];
    const releases: (() => void)[] = [];
    const resultPromise = querySqlInListChunks(
      ['a', 'b', 'c', 'd'],
      (chunk) => {
        started.push(chunk);
        return new Promise<string[]>((resolve) => {
          releases.push(() => resolve(chunk.map((value) => `row-${value}`)));
        });
      },
      { maxBytes: 8 }
    );
    expect(started).toEqual([
      ['a', 'b'],
      ['c', 'd']
    ]);
    // Settle out of order; output still follows chunk order.
    releases[1]();
    releases[0]();
    await expect(resultPromise).resolves.toEqual([
      'row-a',
      'row-b',
      'row-c',
      'row-d'
    ]);
  });

  it('runs one chunk at a time when sequential', async () => {
    let active = 0;
    let maxActive = 0;
    const rows = await querySqlInListChunks(
      ['a', 'b', 'c', 'd'],
      async (chunk) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return chunk;
      },
      { maxBytes: 3, sequential: true }
    );
    expect(rows).toEqual(['a', 'b', 'c', 'd']);
    expect(maxActive).toBe(1);
  });
});
