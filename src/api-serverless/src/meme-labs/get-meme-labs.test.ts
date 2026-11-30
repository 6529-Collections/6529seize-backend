import { GetMemeLabsRequest } from '@/api/generated/routes/operations';
import {
  DISTRIBUTION_TABLE,
  LAB_EXTENDED_DATA_TABLE,
  MEMELAB_CONTRACT,
  NFTS_MEME_LAB_TABLE
} from '@/constants';
import { LabExtendedData, LabNFT } from '@/entities/INFT';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { handleGetMemeLabs } from './get-meme-labs.handler';

const date = new Date('2026-01-01T00:00:00Z');
const card: LabNFT = {
  id: 1,
  contract: MEMELAB_CONTRACT,
  name: 'First card',
  collection: 'Meme Lab',
  description: 'A card',
  artist: 'Lab artist',
  artist_seize_handle: '',
  created_at: date,
  mint_date: date,
  mint_price: 0,
  supply: 100,
  token_type: 'ERC1155',
  thumbnail: 'https://example.test/thumb.jpg',
  floor_price: 0.25,
  floor_price_from: null,
  market_cap: 25,
  total_volume_last_24_hours: 1,
  total_volume_last_7_days: 2,
  total_volume_last_1_month: 3,
  total_volume: 4,
  highest_offer: 0.2,
  highest_offer_from: null,
  meme_references: [2, 3],
  metadata: { animation_details: '{"format":"MP4"}' }
};
const stats: LabExtendedData = {
  id: 1,
  name: card.name!,
  created_at: date,
  meme_references: [2, 3],
  metadata_collection: 'Lab test',
  collection_size: 2,
  edition_size: 100,
  edition_size_rank: 1,
  museum_holdings: 1,
  museum_holdings_rank: 1,
  edition_size_cleaned: 99,
  edition_size_cleaned_rank: 1,
  hodlers: 4,
  hodlers_rank: 1,
  percent_unique: 0.04,
  percent_unique_rank: 1,
  percent_unique_cleaned: 0.04,
  percent_unique_cleaned_rank: 1,
  burnt: 0,
  edition_size_not_burnt: 100,
  edition_size_not_burnt_rank: 1,
  percent_unique_not_burnt: 0.04,
  percent_unique_not_burnt_rank: 1
};

function getCards(query: Record<string, string> = {}) {
  return handleGetMemeLabs({
    query,
    originalUrl: `/api/meme-labs?${new URLSearchParams(query)}`,
    get: () => undefined
  } as unknown as GetMemeLabsRequest);
}

describeWithSeed(
  'GET /api/meme-labs',
  [
    {
      table: NFTS_MEME_LAB_TABLE,
      rows: [
        card,
        {
          ...card,
          id: 2,
          name: undefined,
          meme_references: [2, 4, 'invalid'],
          metadata: { animation_details: 'legacy format' }
        }
      ]
    },
    { table: LAB_EXTENDED_DATA_TABLE, rows: [stats] },
    {
      table: DISTRIBUTION_TABLE,
      rows: ['1', '2'].map((suffix) => ({
        contract: MEMELAB_CONTRACT,
        card_id: 1,
        wallet: `0x${suffix.padStart(40, '0')}`,
        phase: 'allowlist',
        count: 1
      }))
    }
  ],
  () => {
    afterEach(() => jest.restoreAllMocks());

    it('paginates base cards and omits unrequested sections', async () => {
      const execute = jest.spyOn(sqlExecutor, 'execute');
      const result = await getCards({ page_size: '1', include_stats: 'false' });
      expect(execute.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(
        /nft\.metadata\b|nft\.floor_price\b|\bdistribution\b|\blab_extended_data\b/
      );
      expect(result).toMatchObject({ count: 2, page: 1 });
      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({
        id: 2,
        name: null,
        mint_date: date.getTime(),
        created_at: date.getTime(),
        media: { thumbnail: card.thumbnail, animation: null },
        meme_references: [2, 4]
      });
      expect(result.data[0]).not.toHaveProperty('stats');
      expect(result.data[0]).not.toHaveProperty('metadata');
      expect(result.data[0]).not.toHaveProperty('market_data');
      const next = new URL(result.next!, 'https://api.6529.io');
      expect(next.searchParams.get('page')).toBe('2');
      expect(next.searchParams.get('page_size')).toBe('1');
      expect(next.searchParams.get('include_stats')).toBe('false');
    });

    it('includes requested sections and retains a card pending stats', async () => {
      const result = await getCards({
        sort_direction: 'asc',
        include_stats: 'true',
        include_market_data: 'true',
        include_metadata: 'true'
      });
      expect(result).toMatchObject({ count: 2, page: 1, next: null });
      expect(result.data).toHaveLength(2);
      expect(result.data[0]).toMatchObject({
        id: 1,
        metadata: { animation_details: { format: 'MP4' } },
        market_data: { floor_price: 0.25, has_distribution: true },
        stats: {
          computed_at: date.getTime(),
          edition_size: 100,
          research_holdings: null,
          metadata_collection: 'Lab test',
          website: null
        }
      });
      expect(result.data[1]).toMatchObject({
        id: 2,
        meme_references: [2, 4],
        metadata: { animation_details: 'legacy format' },
        stats: null,
        market_data: { has_distribution: false }
      });
    });

    it('filters API cards independently of the response projection', async () => {
      const result = await getCards({
        collection: 'Lab test',
        id: '1,2',
        meme_id: '2,3'
      });
      expect(result.count).toBe(1);
      expect(result.data.map(({ id }) => id)).toEqual([1]);
      expect(result.data[0]).not.toHaveProperty('stats');
      const matchingReferences = await getCards({ meme_id: '2,3' });
      expect(matchingReferences.data.map(({ id }) => id)).toEqual([1]);
      const noMatch = await getCards({ meme_id: '3,4' });
      expect(noMatch).toEqual({ count: 0, page: 1, next: null, data: [] });
    });

    it('rejects invalid include values', async () => {
      await expect(getCards({ include_stats: 'no' })).rejects.toMatchObject({
        message: expect.stringContaining('include_stats')
      });
    });
  }
);
