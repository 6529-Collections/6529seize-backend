import {
  ACK_DEPLOYER,
  MANIFOLD,
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  NFTS_MEME_LAB_TABLE,
  NFTS_TABLE,
  NULL_ADDRESS,
  TRANSACTIONS_TABLE
} from '@/constants';
import { describeWithSeed } from '@/tests/_setup/seed';
import { fetchGas } from './gas.db';

const firstDay = '2026-01-01';
const lastDay = '2026-01-31';
const firstBlock = 100;
const lastBlock = 102;
const recipient = '0x0000000000000000000000000000000000000001';
const secondRecipient = '0x0000000000000000000000000000000000000002';

const nft = {
  id: 12,
  contract: MEMES_CONTRACT,
  created_at: `${firstDay} 00:00:00`,
  mint_price: 0,
  supply: 1,
  collection: 'The Memes',
  token_type: 'ERC1155',
  description: '',
  artist: 'Test Artist',
  artist_seize_handle: '',
  floor_price: 0,
  market_cap: 0,
  total_volume_last_24_hours: 0,
  total_volume_last_7_days: 0,
  total_volume_last_1_month: 0,
  total_volume: 0,
  highest_offer: 0
};
const meme = {
  ...nft,
  edition_size_floor: 1,
  hodl_rate: 0,
  boosted_tdh: 0,
  tdh: 0,
  tdh__raw: 0,
  tdh_rank: 0
};
const mint = {
  transaction: 'mint',
  created_at: `${firstDay} 00:00:00`,
  transaction_date: `${firstDay} 00:00:00`,
  block: firstBlock,
  from_address: NULL_ADDRESS,
  to_address: recipient,
  contract: MEMES_CONTRACT,
  token_id: meme.id,
  token_count: 1,
  value: 0,
  primary_proceeds: 0,
  royalties: 0,
  gas_gwei: 0,
  gas_price: 0,
  gas_price_gwei: 0,
  gas: 0.25
};

describeWithSeed(
  'fetchGas',
  [
    { table: NFTS_TABLE, rows: [meme, { ...meme, id: 13 }] },
    {
      table: NFTS_MEME_LAB_TABLE,
      rows: [{ ...nft, contract: MEMELAB_CONTRACT, meme_references: [] }]
    },
    {
      table: TRANSACTIONS_TABLE,
      rows: [
        mint,
        // The report counts this mint once across two indexed positions.
        {
          ...mint,
          to_address: secondRecipient,
          transaction_date: '2025-12-31 23:59:59',
          block: firstBlock - 1
        },
        {
          ...mint,
          transaction: 'distribution',
          from_address: MANIFOLD,
          transaction_date: `${lastDay} 23:59:59`,
          block: lastBlock,
          gas: 0.5
        },
        {
          ...mint,
          transaction: 'before-range',
          transaction_date: '2025-12-31 23:59:59',
          block: firstBlock - 1,
          gas: 1
        },
        {
          ...mint,
          transaction: 'after-range',
          transaction_date: '2026-02-01 00:00:00',
          block: lastBlock + 1,
          gas: 2
        },
        {
          ...mint,
          transaction: 'secondary-transfer',
          from_address: secondRecipient,
          gas: 4
        },
        {
          ...mint,
          transaction: 'secondary-after-range',
          from_address: secondRecipient,
          transaction_date: '2026-02-01 00:00:00',
          block: lastBlock + 1,
          gas: 8
        },
        {
          ...mint,
          contract: MEMELAB_CONTRACT,
          from_address: ACK_DEPLOYER,
          gas: 0.125
        }
      ]
    }
  ],
  () => {
    it.each([
      {
        range: 'date bounds',
        bounds: [firstDay, lastDay, undefined, undefined],
        gas: 0.75
      },
      {
        range: 'block bounds',
        bounds: [undefined, undefined, firstBlock, lastBlock],
        gas: 0.75
      },
      {
        range: 'no bounds',
        bounds: [undefined, undefined, undefined, undefined],
        gas: 3.75
      },
      {
        range: 'zero block bounds',
        bounds: [undefined, undefined, 0, 0],
        gas: 3.75
      }
    ] as const)(
      'aggregates primary gas with $range',
      async ({ bounds, gas }) => {
        const [fromDate, toDate, fromBlock, toBlock] = bounds;
        const results = await fetchGas(
          'memes',
          true,
          undefined,
          fromDate,
          toDate,
          fromBlock,
          toBlock
        );
        const metadata = {
          contract: MEMES_CONTRACT,
          name: null,
          artist: meme.artist,
          thumbnail: null
        };
        expect(results).toEqual([
          { ...metadata, token_id: 12, gas },
          { ...metadata, token_id: 13, gas: 0 }
        ]);
      }
    );

    it.each([
      { mode: 'primary', primary: true, gas: 0.125 },
      { mode: 'secondary', primary: false, gas: 0 }
    ])(
      'reports $mode gas for the Meme Lab distribution with both ranges',
      async ({ primary, gas }) => {
        const [result] = await fetchGas(
          'memelab',
          primary,
          undefined,
          firstDay,
          lastDay,
          firstBlock,
          lastBlock
        );
        expect(result.gas).toBe(gas);
      }
    );

    it('preserves secondary gas with both ranges', async () => {
      const [result] = await fetchGas(
        'memes',
        false,
        undefined,
        firstDay,
        lastDay,
        firstBlock,
        lastBlock
      );
      expect(result.gas).toBe(4);
    });
  }
);
