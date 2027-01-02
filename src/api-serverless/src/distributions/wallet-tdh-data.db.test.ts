import { chainDaySeed } from '@/tests/fixtures/chain-tdh.fixture';
import { describeWithSeed } from '@/tests/_setup/seed';
import { fetchWalletTdhData } from './api.distributions.db';
import {
  CHAIN_TDH_GROUP,
  CONSOLIDATED_OWNERS_BALANCES_TABLE
} from '@/constants';
describeWithSeed(
  'wallet TDH consolidation overlap',
  [
    chainDaySeed,
    {
      table: CHAIN_TDH_GROUP,
      rows: [
        {
          cid: 'a',
          day: 20819,
          consolidation_key: '0xaaa-0xbbb',
          wallets: JSON.stringify(['0xaaa', '0xbbb']),
          boosted_tdh: 100,
          boosted_memes_tdh: 100,
          boosted_gradients_tdh: 0,
          boosted_nextgen_tdh: 0
        }
      ]
    },
    {
      table: CONSOLIDATED_OWNERS_BALANCES_TABLE,
      rows: [
        {
          consolidation_key: '0xaaa-0xbbb',
          total_balance: 5,
          gradients_balance: 1,
          nextgen_balance: 0,
          memelab_balance: 0,
          unique_memelab: 0,
          memes_balance: 4,
          unique_memes: 3,
          genesis: 0,
          nakamoto: 0,
          memes_cards_sets: 0,
          memes_cards_sets_minus1: 0,
          memes_cards_sets_minus2: 0
        }
      ]
    }
  ],
  () => {
    it('matches mixed-case input within a multi-wallet chain group', async () => {
      const values = await fetchWalletTdhData(['0xBBB']);
      expect(values.get('0xbbb')).toEqual({
        wallet_tdh: 100,
        wallet_balance: 5,
        wallet_unique_balance: 4
      });
      expect(values.get('0xaaa')).toEqual(values.get('0xbbb'));
      expect(values.has('0xccc')).toBe(false);
    });
  }
);
