import 'reflect-metadata';
import type { ApiRecentTdhHistoryItem } from '@/api/generated/models/ApiRecentTdhHistoryItem';
import { RECENT_TDH_HISTORY_TABLE } from '@/constants';
import { fetchRecentTDHHistory } from '@/db-api';
import { describeWithSeed } from '@/tests/_setup/seed';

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

const earlierBlock = { ...snapshot, block: snapshot.block - 1 };
const previousDay = {
  ...snapshot,
  date: '2026-11-21',
  block: snapshot.block - 7000
};
const invalidWallets = {
  ...snapshot,
  consolidation_key: '0x0000000000000000000000000000000000000002',
  wallets: [1]
};

describeWithSeed(
  'fetchRecentTDHHistory',
  {
    table: RECENT_TDH_HISTORY_TABLE,
    rows: [previousDay, earlierBlock, invalidWallets, snapshot]
  },
  () => {
    it('returns the stored fields with calendar dates, newest day and block first', async () => {
      await expect(
        fetchRecentTDHHistory(snapshot.consolidation_key)
      ).resolves.toEqual([snapshot, earlierBlock, previousDay]);
    });

    it('returns an empty array when the key has no history', async () => {
      await expect(fetchRecentTDHHistory('unknown')).resolves.toEqual([]);
    });

    it('rejects a stored wallet array containing a non-string value', async () => {
      await expect(
        fetchRecentTDHHistory(invalidWallets.consolidation_key)
      ).rejects.toThrow(
        'Expected TDH history wallets to be an array of strings'
      );
    });
  }
);
