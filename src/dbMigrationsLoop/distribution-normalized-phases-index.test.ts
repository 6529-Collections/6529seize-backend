import type { DataSource } from 'typeorm';
import { applyDistributionNormalizedPhasesIndex } from './distribution-normalized-phases-index';

/**
 * A runner whose table has no phases index before the ALTER and a visible
 * matching one after it, and whose statistics reads fail.
 */
function sourceWithUnreadableStatistics() {
  let built = false;
  const statements: string[] = [];
  const query = jest.fn(async (sql: string) => {
    statements.push(sql);
    if (sql.includes('information_schema.statistics'))
      return built
        ? [
            {
              expression: 'cast(`phases` as char(50) array)',
              non_unique: 1,
              index_type: 'BTREE',
              is_visible: 'YES'
            }
          ]
        : [];
    if (sql.includes('COUNT(*) AS total')) return [{ total: 3, bad: 0 }];
    if (sql.includes('information_schema_stats_expiry'))
      throw new Error('statistics unavailable');
    if (sql.includes('@@SESSION.lock_wait_timeout'))
      return [{ lock_wait_timeout: 50 }];
    if (sql.startsWith('ALTER TABLE')) built = true;
    return [];
  });
  const runner = {
    hasTable: jest.fn().mockResolvedValue(true),
    query,
    release: jest.fn().mockResolvedValue(undefined)
  };
  const source = {
    createQueryRunner: jest.fn().mockReturnValue(runner)
  } as unknown as DataSource;
  return { source, runner, statements };
}

describe('applyDistributionNormalizedPhasesIndex', () => {
  it('reports the build when the index size cannot be read', async () => {
    const { source, runner, statements } = sourceWithUnreadableStatistics();

    await expect(applyDistributionNormalizedPhasesIndex(source)).resolves.toBe(
      1
    );

    expect(
      statements.filter((sql) => sql.startsWith('ALTER TABLE'))
    ).toHaveLength(1);
    expect(statements).toContain('SET SESSION lock_wait_timeout = ?');
    expect(runner.release).toHaveBeenCalledTimes(1);
  });
});
