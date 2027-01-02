import { sqlExecutor } from '@/sql-executor';
import { chainDaySeed } from '@/tests/fixtures/chain-tdh.fixture';
import 'reflect-metadata';
import {
  CONSOLIDATED_OWNERS_BALANCES_TABLE,
  OWNERS_BALANCES_TABLE,
  TDH_BLOCKS_TABLE,
  CHAIN_TDH_CARD,
  MEMES_CONTRACT,
  MEMES_EXTENDED_DATA_TABLE,
  OWNERS_BALANCES_MEMES_TABLE,
  CHAIN_TDH_GROUP,
  CHAIN_TDH_WALLET,
  WALLETS_TDH_TABLE
} from '@/constants';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  aTdhConsolidation,
  withTdhConsolidations
} from '@/tests/fixtures/tdh_consolidation.fixture';
import {
  fetchMemesOwnerBalancesForWallet,
  fetchOwnerBalancesForConsolidationKey,
  fetchOwnerBalancesForWallet
} from './api.owners-balances.db';

const LATEST_BLOCK = 100;

const balances = (total: number, memelab: number) => ({
  total_balance: total,
  gradients_balance: 0,
  nextgen_balance: 0,
  memelab_balance: memelab,
  unique_memelab: memelab > 0 ? 1 : 0,
  memes_balance: total - memelab,
  unique_memes: total - memelab > 0 ? 1 : 0,
  genesis: 0,
  nakamoto: 0,
  memes_cards_sets: 0,
  memes_cards_sets_minus1: 0,
  memes_cards_sets_minus2: 0
});

const tdhValues = {
  boost: 1.3,
  boosted_tdh: 500,
  boosted_memes_tdh: 400,
  boosted_gradients_tdh: 100,
  boosted_nextgen_tdh: 0
};
const zeroTdhValues = {
  boost: 1,
  boosted_tdh: 0,
  boosted_memes_tdh: 0,
  boosted_gradients_tdh: 0,
  boosted_nextgen_tdh: 0
};
const noTdhValues = {
  boost: 1,
  boosted_tdh: 0,
  boosted_memes_tdh: 0,
  boosted_gradients_tdh: 0,
  boosted_nextgen_tdh: 0
};
const noTdhRanks = {
  boosted_tdh_rank: null,
  boosted_memes_tdh_rank: null,
  boosted_gradients_tdh_rank: null,
  boosted_nextgen_tdh_rank: null
};

function aWalletTdh(
  wallet: string,
  block: number,
  values: typeof tdhValues
): Record<string, unknown> {
  const {
    consolidation_key: _key,
    consolidation_display: _display,
    wallets: _wallets,
    boosted_tdh_rate: _rate,
    ...row
  } = aTdhConsolidation([wallet], values);
  return { ...row, wallet, block };
}

describeWithSeed(
  'owner balances for a holder without a TDH record',
  [
    {
      table: CONSOLIDATED_OWNERS_BALANCES_TABLE,
      rows: [
        { consolidation_key: 'k-tdh', ...balances(5, 0) },
        { consolidation_key: 'k-zero', ...balances(2, 0) },
        { consolidation_key: 'k-none', ...balances(3, 3) }
      ]
    },
    chainDaySeed,
    {
      table: OWNERS_BALANCES_MEMES_TABLE,
      rows: [{ wallet: '0xaaa', season: 1, balance: 2, unique: 1, sets: 0 }]
    },
    {
      table: CHAIN_TDH_CARD,
      rows: [
        {
          day: 20819,
          cid: 'k-tdh',
          contract: MEMES_CONTRACT,
          token_id: 1,
          tdh: 400
        }
      ]
    },
    {
      table: MEMES_EXTENDED_DATA_TABLE,
      rows: [
        {
          id: 1,
          created_at: new Date(0),
          collection_size: 1,
          edition_size: 301,
          edition_size_rank: 0,
          museum_holdings: 0,
          museum_holdings_rank: 0,
          edition_size_cleaned: 0,
          edition_size_cleaned_rank: 0,
          hodlers: 0,
          hodlers_rank: 0,
          percent_unique: 0,
          percent_unique_rank: 0,
          percent_unique_cleaned: 0,
          percent_unique_cleaned_rank: 0,
          burnt: 0,
          edition_size_not_burnt: 0,
          edition_size_not_burnt_rank: 0,
          percent_unique_not_burnt: 0,
          percent_unique_not_burnt_rank: 0,
          season: 1,
          meme: 1,
          meme_name: 'Meme 1'
        }
      ]
    },
    {
      table: CHAIN_TDH_GROUP,
      rows: ['k-tdh', 'k-zero'].map((key, i) => ({
        day: 20819,
        cid: key,
        consolidation_key: key,
        wallets: JSON.stringify([key]),
        boosted_tdh: i ? 0 : 500,
        boosted_memes_tdh: i ? 0 : 400,
        boosted_gradients_tdh: i ? 0 : 100,
        boosted_nextgen_tdh: 0
      }))
    },
    {
      table: CHAIN_TDH_WALLET,
      rows: ['0xaaa', '0xbbb'].map((wallet, i) => ({
        wallet,
        day: 20819,
        cid: i ? 'k-zero' : 'k-tdh',
        wallet_tdh: i ? 0 : 500,
        group_tdh: i ? 0 : 500
      }))
    },
    withTdhConsolidations([
      aTdhConsolidation(['k-tdh'], {
        ...tdhValues,
        boosted_tdh: 9999,
        boosted_memes_tdh: 9999
      }),
      aTdhConsolidation(['k-zero'], zeroTdhValues)
    ]),
    {
      table: OWNERS_BALANCES_TABLE,
      rows: [
        { wallet: '0xaaa', block_reference: LATEST_BLOCK, ...balances(5, 0) },
        { wallet: '0xbbb', block_reference: LATEST_BLOCK, ...balances(2, 0) },
        { wallet: '0xccc', block_reference: LATEST_BLOCK, ...balances(3, 3) }
      ]
    },
    {
      table: WALLETS_TDH_TABLE,
      rows: [
        aWalletTdh('0xaaa', LATEST_BLOCK, {
          ...tdhValues,
          boosted_tdh: 9999,
          boosted_memes_tdh: 9999
        }),
        aWalletTdh('0xbbb', LATEST_BLOCK, zeroTdhValues),
        aWalletTdh('0xccc', LATEST_BLOCK - 1, tdhValues)
      ]
    },
    {
      table: TDH_BLOCKS_TABLE,
      rows: [
        { block_number: LATEST_BLOCK - 1, merkle_root: '0x' },
        { block_number: LATEST_BLOCK, merkle_root: '0x' }
      ]
    }
  ],
  () => {
    it('keeps TDH values and ranks for a consolidation with a TDH record', async () => {
      const result = await fetchOwnerBalancesForConsolidationKey('k-tdh');
      expect(result).toMatchObject({
        ...tdhValues,
        boosted_tdh_rank: 1,
        boosted_memes_tdh_rank: 1,
        boosted_gradients_tdh_rank: 1,
        boosted_nextgen_tdh_rank: 1
      });
    });

    it('keeps last-place ranks for a consolidation whose TDH record holds zero', async () => {
      const result = await fetchOwnerBalancesForConsolidationKey('k-zero');
      expect(result).toMatchObject({
        ...zeroTdhValues,
        boosted_tdh_rank: 2,
        boosted_memes_tdh_rank: 2,
        boosted_gradients_tdh_rank: 2,
        boosted_nextgen_tdh_rank: 1
      });
    });

    it('serves zero TDH, the base boost and no TDH rank for a consolidation without a TDH record', async () => {
      const result = await fetchOwnerBalancesForConsolidationKey('k-none');
      expect(result).toMatchObject({
        ...balances(3, 3),
        ...noTdhValues,
        ...noTdhRanks,
        total_balance_rank: 2,
        memelab_balance_rank: 1
      });
      const withTdh = await fetchOwnerBalancesForConsolidationKey('k-tdh');
      expect(Object.keys(result!)).toEqual(Object.keys(withTdh!));
    });

    it('withholds the group breakdown for a single wallet in a shared group', async () => {
      expect(await fetchMemesOwnerBalancesForWallet('0xaaa')).toMatchObject([
        { balance: 2, boosted_tdh: 400, tdh_rank: null }
      ]);
      await sqlExecutor.execute(
        `update ${CHAIN_TDH_GROUP} set wallets=json_array('0xaaa','0xddd') where cid='k-tdh'`
      );
      expect(await fetchMemesOwnerBalancesForWallet('0xaaa')).toMatchObject([
        { balance: 2, boosted_tdh: null, tdh_rank: null }
      ]);
      expect(await fetchOwnerBalancesForWallet('0xaaa')).toMatchObject({
        boosted_tdh: 500,
        boosted_tdh_rank: 1,
        boosted_memes_tdh: null,
        boosted_gradients_tdh: null,
        boosted_nextgen_tdh: null
      });
      await sqlExecutor.execute(
        `delete from ${CHAIN_TDH_WALLET} where wallet='0xaaa'`
      );
      expect(await fetchMemesOwnerBalancesForWallet('0xaaa')).toMatchObject([
        { balance: 2, boosted_tdh: null }
      ]);
    });

    it('keeps TDH values and ranks for a wallet with a TDH record at the latest block', async () => {
      const result = await fetchOwnerBalancesForWallet('0xaaa');
      expect(result).toMatchObject({
        ...tdhValues,
        boost: null,
        boosted_tdh_rank: 1,
        boosted_memes_tdh_rank: null,
        boosted_gradients_tdh_rank: null,
        boosted_nextgen_tdh_rank: null
      });
    });

    it('keeps last-place ranks for a wallet whose TDH record holds zero', async () => {
      const result = await fetchOwnerBalancesForWallet('0xbbb');
      expect(result).toMatchObject({
        ...zeroTdhValues,
        boosted_tdh_rank: 2,
        boosted_memes_tdh_rank: null,
        boosted_gradients_tdh_rank: null,
        boosted_nextgen_tdh_rank: null
      });
    });

    it('serves zero TDH, the base boost and no TDH rank for a wallet without a TDH record at the latest block', async () => {
      const result = await fetchOwnerBalancesForWallet('0xccc');
      expect(result).toMatchObject({
        ...balances(3, 3),
        ...noTdhValues,
        ...noTdhRanks,
        total_balance_rank: 2,
        memelab_balance_rank: 1
      });
      const withTdh = await fetchOwnerBalancesForWallet('0xaaa');
      expect(Object.keys(result!)).toEqual(Object.keys(withTdh!));
    });
  }
);
