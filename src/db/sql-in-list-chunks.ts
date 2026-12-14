import * as mysql from 'mysql2';

/**
 * Inlined IN-list size per statement. The driver inlines every value, and
 * RDS Proxy pins a session for statements over 16 KB; this leaves room for
 * the rest of the statement text.
 */
export const SQL_IN_LIST_CHUNK_BYTES = 12_000;

/** Values per page for paged reads that also bound the list by count. */
export const SQL_IN_LIST_PAGE_VALUES = 100;

/** Bytes the driver inlines for these values as one comma-separated list. */
export function sqlInListBytes(values: readonly (string | number)[]): number {
  return Array.from(new Set(values)).reduce<number>(
    (total, value, index) =>
      total + Buffer.byteLength(mysql.escape(value), 'utf8') + (index ? 2 : 0),
    0
  );
}

/**
 * Splits distinct values (first-occurrence order) into chunks whose escaped,
 * comma-separated literal list stays within maxBytes and, when given, holds
 * at most maxValues values. A single value larger than the budget forms its
 * own chunk.
 */
export function chunkSqlInListValues<T extends string | number>(
  values: readonly T[],
  maxBytes: number = SQL_IN_LIST_CHUNK_BYTES,
  maxValues: number = Number.POSITIVE_INFINITY
): T[][] {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive number');
  }
  if (!(maxValues >= 1)) {
    throw new RangeError('maxValues must be at least 1');
  }
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const value of Array.from(new Set(values))) {
    const bytes = Buffer.byteLength(mysql.escape(value), 'utf8');
    // ", " separates inlined values (my-sql.helpers prepareStatement).
    if (
      current.length &&
      (current.length >= maxValues || currentBytes + 2 + bytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    currentBytes += current.length ? 2 + bytes : bytes;
    current.push(value);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export interface SqlInListDealOptions {
  /** Groups to spread the values over, when there are enough values. */
  readonly groups: number;
  /** Values a group holds before another group is opened. Default 1. */
  readonly minValuesPerGroup?: number;
  /** Inlined list budget per statement; divide it by the list's occurrences. */
  readonly maxBytes?: number;
}

function dealtGroupsFit(
  sizes: readonly number[],
  groupCount: number,
  maxBytes: number
): boolean {
  const totals = new Array<number>(groupCount).fill(0);
  sizes.forEach((size, index) => {
    // ", " separates a group's values (my-sql.helpers prepareStatement).
    totals[index % groupCount] += index < groupCount ? size : size + 2;
  });
  return totals.every((total) => total <= maxBytes);
}

/**
 * Deals distinct values (first-occurrence order) out in turn into groups, one
 * statement each, so neighbours in the input land in different statements.
 * Use it instead of `chunkSqlInListValues` when the input is sorted by what
 * makes a value slow to look up: chunks would put all the slow values in one
 * statement, and the caller waits for the slowest statement.
 *
 * The values go to `groups` groups, fewer while a group would hold less than
 * `minValuesPerGroup`. When the groups' escaped, comma-separated lists would
 * not fit maxBytes there are more groups, a whole multiple of that number.
 * On a pool that runs at least `groups` statements at once, the extra
 * statements start as earlier ones finish, so a multiple takes no longer than
 * `groups`-way parallel work. The fewest groups that fit can take longer: 13
 * statements on 10 connections take as long as two of them, each a 13th of
 * the work, where 16 take two 16ths. A value larger than the budget forms its
 * own group.
 */
export function dealSqlInListValues<T extends string | number>(
  values: readonly T[],
  options: SqlInListDealOptions
): T[][] {
  const maxBytes = options.maxBytes ?? SQL_IN_LIST_CHUNK_BYTES;
  const minValuesPerGroup = options.minValuesPerGroup ?? 1;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive number');
  }
  if (Number.isNaN(options.groups) || options.groups < 1) {
    throw new RangeError('groups must be at least 1');
  }
  if (Number.isNaN(minValuesPerGroup) || minValuesPerGroup < 1) {
    throw new RangeError('minValuesPerGroup must be at least 1');
  }
  const oversized: T[][] = [];
  const dealt: T[] = [];
  const sizes: number[] = [];
  for (const value of Array.from(new Set(values))) {
    const bytes = Buffer.byteLength(mysql.escape(value), 'utf8');
    if (bytes > maxBytes) {
      oversized.push([value]);
    } else {
      dealt.push(value);
      sizes.push(bytes);
    }
  }
  if (!dealt.length) {
    return oversized;
  }
  const listBytes =
    sizes.reduce((total, size) => total + size, 0) + 2 * (dealt.length - 1);
  const perRound = Math.min(
    Math.floor(options.groups),
    Math.ceil(dealt.length / minValuesPerGroup)
  );
  let rounds = Math.max(1, Math.ceil(listBytes / maxBytes / perRound));
  let groupCount = Math.min(dealt.length, perRound * rounds);
  // Dealing does not balance bytes exactly, so a group can still be over.
  while (
    groupCount < dealt.length &&
    !dealtGroupsFit(sizes, groupCount, maxBytes)
  ) {
    rounds++;
    groupCount = Math.min(dealt.length, perRound * rounds);
  }
  const groups: T[][] = Array.from({ length: groupCount }, () => []);
  dealt.forEach((value, index) => groups[index % groupCount].push(value));
  return [...groups, ...oversized];
}

export interface SqlInListChunkOptions {
  /** Inlined list budget per statement; divide it by the list's occurrences. */
  readonly maxBytes?: number;
  /** Run chunks one at a time, e.g. on a single caller-owned connection. */
  readonly sequential?: boolean;
}

/**
 * Runs one statement per IN-list chunk (concurrently by default) and
 * concatenates rows in chunk order. Values are deduplicated first, which is
 * exact for `IN` but drops positional or duplicate semantics. Only for
 * statements whose rows each depend on a single listed value: no ORDER BY,
 * LIMIT or aggregate spanning values. Callers that need an order map rows by
 * key. Concurrent chunks each borrow a pool connection, so keep lists bounded
 * (a 1,000-UUID list is 4 chunks) or use `sequential`.
 */
export async function querySqlInListChunks<T extends string | number, R>(
  values: readonly T[],
  query: (chunk: T[]) => Promise<R[]>,
  options: SqlInListChunkOptions = {}
): Promise<R[]> {
  const chunks = chunkSqlInListValues(values, options.maxBytes);
  if (!options.sequential) {
    const results = await Promise.all(chunks.map((chunk) => query(chunk)));
    return results.flat();
  }
  return chunks.reduce<Promise<R[]>>(
    (previous, chunk) =>
      previous.then(async (rows) => rows.concat(await query(chunk))),
    Promise.resolve([])
  );
}
