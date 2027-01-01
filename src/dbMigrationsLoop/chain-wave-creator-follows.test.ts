type RunSql = (sql: string, params?: unknown[]) => Promise<unknown>;

const {
  addChainWaveCreatorFollows,
  CREATOR_FOLLOWS,
  CREATOR_FOLLOW_COUNTS,
  up
} =
  require('../../migrations/20261212190100-chain-wave-creator-follows.js') as {
    addChainWaveCreatorFollows: (db: { runSql: RunSql }) => Promise<void>;
    CREATOR_FOLLOWS: string;
    CREATOR_FOLLOW_COUNTS: string;
    up: (db: { runSql: RunSql }) => Promise<void>;
  };

/** A db-migrate handle whose subscriptions column holds `length`. */
function aDb(length: number | string | null) {
  const runSql = jest.fn(async (sql: string) => {
    if (sql.includes('information_schema.columns')) {
      return length === null ? [] : [{ max_length: length }];
    }
    return { affectedRows: 0 };
  });
  return { runSql };
}

describe('chain wave creator follows', () => {
  it('adds the follows once the column holds 100, then recounts those waves', async () => {
    const db = aDb('100');
    await up(db);
    expect(db.runSql).toHaveBeenCalledTimes(3);
    expect(db.runSql).toHaveBeenNthCalledWith(2, CREATOR_FOLLOWS);
    expect(db.runSql).toHaveBeenLastCalledWith(CREATOR_FOLLOW_COUNTS);
  });

  it('recounts every wave made on the 6529 Network from its own follows', () => {
    expect(CREATOR_FOLLOW_COUNTS).toMatch(/^UPDATE wave_metrics m /);
    expect(CREATOR_FOLLOW_COUNTS).toMatch(
      /WHERE CHAR_LENGTH\(m\.wave_id\) > 50$/
    );
    expect(CREATOR_FOLLOW_COUNTS).toContain(
      'SET m.subscribers_count = (SELECT COUNT(DISTINCT s.subscriber_id)'
    );
    // Each wave's follows by the target id index, never a scan of them all.
    expect(CREATOR_FOLLOW_COUNTS).toContain('WHERE s.target_id = m.wave_id');
    expect(CREATOR_FOLLOW_COUNTS).not.toContain('CHAR_LENGTH(s.target_id)');
  });

  it('writes with no IGNORE, only where no follow exists, and never for a direct message', () => {
    expect(CREATOR_FOLLOWS).not.toMatch(/IGNORE/i);
    expect(CREATOR_FOLLOWS).toContain('CHAR_LENGTH(w.id) > 50');
    expect(CREATOR_FOLLOWS).toContain('CHAR_LENGTH(w.created_by) <= 50');
    expect(CREATOR_FOLLOWS).toContain('COALESCE(w.is_direct_message, 0) = 0');
    expect(CREATOR_FOLLOWS).toContain('AND NOT EXISTS (');
  });

  it('stops, writing nothing, while the column holds fewer than 100', async () => {
    const db = aDb(50);
    await expect(addChainWaveCreatorFollows(db)).rejects.toThrow(
      'identity_subscriptions.target_id holds 50 characters, not 100: widen it first'
    );
    expect(db.runSql).toHaveBeenCalledTimes(1);
  });

  it('does nothing on a database with no subscriptions table', async () => {
    const db = aDb(null);
    await addChainWaveCreatorFollows(db);
    expect(db.runSql).toHaveBeenCalledTimes(1);
  });
});
