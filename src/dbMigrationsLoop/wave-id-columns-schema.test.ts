import {
  assertWaveIdColumnsWidened,
  WAVE_ID_COLUMNS
} from './wave-id-columns-schema';

const column = (
  table_name: string,
  max_length: number | string | null,
  column_name = 'target_id'
) => ({ table_name, column_name, max_length });

function aDb(rows: ReturnType<typeof column>[]) {
  const execute = jest.fn().mockResolvedValue(rows);
  return { db: { execute } as any, execute };
}

describe('assertWaveIdColumnsWidened', () => {
  it('names the two columns at the width a 66-character wave id needs room for', () => {
    expect(WAVE_ID_COLUMNS).toEqual([
      { table: 'identity_subscriptions', column: 'target_id', length: 100 },
      { table: 'activity_events', column: 'target_id', length: 100 }
    ]);
  });

  it('passes once both columns are wide, whatever type the catalog gives the width', async () => {
    const { db, execute } = aDb([
      column('activity_events', '100'),
      column('identity_subscriptions', 100),
      column('activity_events', 50, 'target_type')
    ]);
    await expect(assertWaveIdColumnsWidened(db)).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('information_schema.COLUMNS'),
      { tables: ['identity_subscriptions', 'activity_events'] }
    );
  });

  it('refuses the sync while a column is still narrow, naming each', async () => {
    const { db } = aDb([
      column('activity_events', 50),
      column('identity_subscriptions', '50')
    ]);
    await expect(assertWaveIdColumnsWidened(db)).rejects.toThrow(
      'identity_subscriptions.target_id is varchar(50), needs varchar(100); activity_events.target_id is varchar(50), needs varchar(100)'
    );

    const one = aDb([
      column('activity_events', 100),
      column('identity_subscriptions', 50)
    ]);
    await expect(assertWaveIdColumnsWidened(one.db)).rejects.toThrow(
      /^Columns that hold wave ids are narrower than their entities: identity_subscriptions\.target_id is varchar\(50\), needs varchar\(100\)\. /
    );
  });

  it('passes a fresh schema, where the sync creates the tables at full width', async () => {
    await expect(
      assertWaveIdColumnsWidened(aDb([]).db)
    ).resolves.toBeUndefined();
  });
});
