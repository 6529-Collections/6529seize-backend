import 'reflect-metadata';
import type { ApiRecentTdhHistoryItem } from '@/api/generated/models/ApiRecentTdhHistoryItem';
import { fetchRecentTDHHistory } from '@/db-api';
import { setSqlExecutor, SqlExecutor } from '@/sql-executor';

const execute = jest.fn();
const snapshot = {
  date: '2026-11-22',
  block: 24000000,
  consolidation_key: '0x0000000000000000000000000000000000000001',
  consolidation_display: '0x0000000000000000000000000000000000000001',
  wallets: ['0x0000000000000000000000000000000000000001'],
  boosted_tdh: 120,
  tdh: 100,
  tdh__raw: 80,
  created_tdh: 10,
  destroyed_tdh: 20,
  net_tdh: -10,
  created_boosted_tdh: 12,
  destroyed_boosted_tdh: 24,
  net_boosted_tdh: -12,
  created_tdh__raw: 8,
  destroyed_tdh__raw: 16,
  net_tdh__raw: -8,
  created_balance: 1,
  destroyed_balance: 2,
  net_balance: -1
} satisfies ApiRecentTdhHistoryItem;

beforeEach(() => {
  execute.mockReset();
  setSqlExecutor({ execute } as unknown as SqlExecutor);
});

it('preserves the date and numeric fields and decodes the wallet list', async () => {
  execute.mockResolvedValue([
    { ...snapshot, wallets: JSON.stringify(snapshot.wallets) }
  ]);

  await expect(
    fetchRecentTDHHistory(snapshot.consolidation_key)
  ).resolves.toEqual([snapshot]);
  expect(execute).toHaveBeenCalledWith(
    expect.stringContaining('ORDER BY history.date DESC, history.block DESC'),
    { consolidation_key: snapshot.consolidation_key }
  );
});

it('returns an empty array when the key has no history', async () => {
  execute.mockResolvedValue([]);

  await expect(fetchRecentTDHHistory('unknown')).resolves.toEqual([]);
});

it.each(['{}', '[null]', '[1]', 'null'])(
  'rejects wallet JSON outside the documented array of strings: %s',
  async (wallets) => {
    execute.mockResolvedValue([{ ...snapshot, wallets }]);

    await expect(
      fetchRecentTDHHistory(snapshot.consolidation_key)
    ).rejects.toThrow('Expected TDH history wallets to be an array of strings');
  }
);
