import { constructFilters } from '@/api/api-helpers';
import { ApiMemeLab } from '@/api/generated/models/ApiMemeLab';
import { ApiMemeLabMarketData } from '@/api/generated/models/ApiMemeLabMarketData';
import { ApiMemeLabMedia } from '@/api/generated/models/ApiMemeLabMedia';
import { ApiMemeLabStats } from '@/api/generated/models/ApiMemeLabStats';
import {
  DISTRIBUTION_TABLE,
  LAB_EXTENDED_DATA_TABLE,
  MEMELAB_CONTRACT,
  NFTS_MEME_LAB_TABLE
} from '@/constants';
import { fetchPaginated } from '@/db-api';

export interface MemeLabsQuery {
  readonly id?: string;
  readonly collection?: string;
  readonly meme_id?: string;
  readonly sort_direction: 'asc' | 'desc';
  readonly page: number;
  readonly page_size: number;
  readonly include_stats: boolean;
  readonly include_metadata: boolean;
  readonly include_market_data: boolean;
}

const cardColumns = [
  'id',
  'name',
  'description',
  'contract',
  'collection',
  'artist',
  'artist_seize_handle',
  'token_type',
  'uri',
  'supply',
  'mint_price'
] as const;

const mediaColumns = [
  'icon',
  'thumbnail',
  'scaled',
  'image',
  'animation',
  'compressed_animation'
] as const satisfies readonly (keyof ApiMemeLabMedia)[];

const marketColumns = [
  'floor_price',
  'floor_price_from',
  'market_cap',
  'highest_offer',
  'highest_offer_from',
  'total_volume_last_24_hours',
  'total_volume_last_7_days',
  'total_volume_last_1_month',
  'total_volume'
] as const satisfies readonly (keyof ApiMemeLabMarketData)[];

const statColumns = [
  'metadata_collection',
  'website',
  'collection_size',
  'edition_size',
  'edition_size_rank',
  'burnt',
  'edition_size_not_burnt',
  'edition_size_not_burnt_rank',
  'edition_size_cleaned',
  'edition_size_cleaned_rank',
  'museum_holdings',
  'museum_holdings_rank',
  'research_holdings',
  'research_holdings_rank',
  'edition_size_ex_research',
  'edition_size_ex_research_rank',
  'edition_size_ex_museum_and_research',
  'edition_size_ex_museum_and_research_rank',
  'hodlers',
  'hodlers_rank',
  'percent_unique',
  'percent_unique_rank',
  'percent_unique_not_burnt',
  'percent_unique_not_burnt_rank',
  'percent_unique_cleaned',
  'percent_unique_cleaned_rank'
] as const satisfies readonly (keyof ApiMemeLabStats)[];

// Projection columns are populated only when the query selects their section.
type MemeLabRow = Pick<ApiMemeLab, (typeof cardColumns)[number]> &
  ApiMemeLabMedia &
  Pick<ApiMemeLabMarketData, (typeof marketColumns)[number]> &
  Pick<ApiMemeLabStats, (typeof statColumns)[number]> & {
    created_at: string;
    mint_date: string | null;
    meme_references: string;
    metadata: string | null;
    has_distribution: number;
    computed_at: string | null;
  };

function pickColumns<T extends object, K extends keyof T>(
  row: T,
  columns: readonly K[]
): Pick<T, K> {
  return Object.fromEntries(
    columns.map((column) => [column, row[column]])
  ) as Pick<T, K>;
}

function parseJson(value: string | null): unknown {
  try {
    return value === null ? null : JSON.parse(value);
  } catch {
    return null;
  }
}

function parseMetadata(
  value: string | null
): NonNullable<ApiMemeLab['metadata']> | null {
  const parsed = parseJson(value);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const metadata = parsed as Record<string, unknown>;
  const animationDetails = metadata.animation_details;
  if (typeof animationDetails === 'string' && animationDetails) {
    metadata.animation_details =
      parseJson(animationDetails) ?? animationDetails;
  }
  return metadata;
}

function parseMemeReferences(value: string): number[] {
  const parsed = parseJson(value);
  return Array.isArray(parsed)
    ? parsed.filter(
        (id): id is number => typeof id === 'number' && Number.isSafeInteger(id)
      )
    : [];
}

function serializeCard(row: MemeLabRow, query: MemeLabsQuery): ApiMemeLab {
  const card: ApiMemeLab = {
    ...pickColumns(row, cardColumns),
    created_at: Date.parse(row.created_at),
    mint_date: row.mint_date === null ? null : Date.parse(row.mint_date),
    meme_references: parseMemeReferences(row.meme_references),
    media: pickColumns(row, mediaColumns)
  };
  if (query.include_metadata) {
    card.metadata = parseMetadata(row.metadata);
  }
  if (query.include_market_data) {
    card.market_data = {
      ...pickColumns(row, marketColumns),
      has_distribution: Boolean(row.has_distribution)
    };
  }
  if (query.include_stats) {
    card.stats = row.computed_at
      ? {
          ...pickColumns(row, statColumns),
          computed_at: Date.parse(row.computed_at)
        }
      : null;
  }
  return card;
}

function selectFields(query: MemeLabsQuery): string {
  const fields = [
    ...cardColumns,
    ...mediaColumns,
    'created_at',
    'mint_date',
    'meme_references'
  ].map((field) => `nft.${field}`);
  if (query.include_metadata) {
    fields.push('nft.metadata');
  }
  if (query.include_market_data) {
    fields.push(
      ...marketColumns.map((field) => `nft.${field}`),
      `EXISTS (
        SELECT 1 FROM ${DISTRIBUTION_TABLE} d
        WHERE d.card_id = nft.id AND d.contract = nft.contract
      ) AS has_distribution`
    );
  }
  if (query.include_stats) {
    fields.push(
      ...statColumns.map((field) => `stats.${field}`),
      'stats.created_at AS computed_at'
    );
  }
  return fields.join(', ');
}

export async function fetchMemeLabs(query: MemeLabsQuery) {
  const params: Record<string, string | string[]> = {
    contract: MEMELAB_CONTRACT
  };
  let filters = 'WHERE nft.contract = :contract';
  if (query.id) {
    filters = constructFilters(filters, 'nft.id IN (:ids)');
    params.ids = query.id.split(',');
  }
  if (query.collection) {
    filters = constructFilters(
      filters,
      'stats.metadata_collection IN (:collections)'
    );
    params.collections = query.collection.split(',');
  }
  query.meme_id?.split(',').forEach((id, index) => {
    const parameter = `meme_id${index}`;
    filters = constructFilters(
      filters,
      `JSON_CONTAINS(nft.meme_references, CAST(:${parameter} AS JSON), '$')`
    );
    params[parameter] = id;
  });

  // Stats has one row per card ID because ExtendedDataBase.id is its primary
  // key. Sharing this join keeps both queries aligned when filtering by collection.
  const joins =
    query.include_stats || query.collection
      ? `LEFT JOIN ${LAB_EXTENDED_DATA_TABLE} stats ON stats.id = nft.id`
      : undefined;
  const page = await fetchPaginated<MemeLabRow>(
    `${NFTS_MEME_LAB_TABLE} nft`,
    params,
    query.sort_direction === 'asc' ? 'nft.id asc' : 'nft.id desc',
    query.page_size,
    query.page,
    filters,
    selectFields(query),
    joins
  );
  return { ...page, data: page.data.map((row) => serializeCard(row, query)) };
}
