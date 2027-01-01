import 'reflect-metadata';
import fc from 'fast-check';
import {
  MANIFOLD,
  MEMES_CONTRACT,
  MEMES_EXTENDED_DATA_TABLE,
  NFTS_TABLE,
  NULL_ADDRESS,
  RESEARCH_6529_ADDRESS,
  SUBSCRIPTIONS_NFTS_FINAL_TABLE,
  TRANSACTIONS_TABLE
} from '@/constants';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  CommunityMintMetricsQueryParams,
  MetricsDb,
  readsMintMetricsPageFirst
} from './MetricsDb';

const OTHER_CONTRACT = '0xother';
const COLLECTOR = '0xcollector';
const BUYER = '0xbuyer';
const CARD_COUNT = 130;

// Mint dates rise with the id. Two pairs share a date: one inside the newest
// cards, one where the 100th and 101st newest cards meet.
const tiedWithNext = new Set([128, 30]);

function mintDate(id: number): Date {
  const day = tiedWithNext.has(id - 1) ? id - 1 : id;
  return new Date(Date.UTC(2024, 0, 1) + day * 86_400_000);
}

function aCard(id: number, contract: string) {
  return {
    id,
    contract,
    created_at: mintDate(id),
    mint_date: mintDate(id),
    supply: 1,
    edition_size_floor: 1,
    name: `Card ${id}`,
    mint_price: 0,
    collection: 'Memes',
    token_type: 'ERC1155',
    description: '',
    artist: 'Artist',
    artist_seize_handle: '',
    floor_price: 0,
    floor_price_from: null,
    market_cap: 0,
    total_volume_last_24_hours: 0,
    total_volume_last_7_days: 0,
    total_volume_last_1_month: 0,
    total_volume: 0,
    highest_offer: 0,
    highest_offer_from: null,
    hodl_rate: 0,
    boosted_tdh: 0,
    tdh: 0,
    tdh__raw: 0,
    tdh_rank: 0
  };
}

function anExtendedData(id: number) {
  return {
    id,
    created_at: mintDate(id),
    collection_size: CARD_COUNT,
    edition_size: 300 + id,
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
    meme_name: `Meme ${id}`
  };
}

interface SeedTransaction {
  readonly from_address: string;
  readonly to_address: string;
  readonly contract: string;
  readonly token_id: number;
  readonly token_count: number;
  readonly value: number;
}

function aTransaction(index: number, tx: SeedTransaction) {
  return {
    ...tx,
    transaction: `0xtx${index}`,
    created_at: mintDate(tx.token_id),
    transaction_date: mintDate(tx.token_id),
    block: index,
    primary_proceeds: 0,
    royalties: 0,
    gas_gwei: 0,
    gas_price: 0,
    gas_price_gwei: 0,
    gas: 0
  };
}

const cardIds = Array.from({ length: CARD_COUNT }, (_, index) => index + 1);

// Each card gets a different mix: paid mints from Manifold and the null
// address, airdrops to research, and rows that must not count (free mints to
// a collector, secondary sales, the same token id on another contract).
// Every seventh card has no rows at all.
const transactions: SeedTransaction[] = cardIds.flatMap((id) => {
  if (id % 7 === 0) {
    return [];
  }
  const memes = { contract: MEMES_CONTRACT, token_id: id };
  return [
    {
      ...memes,
      from_address: MANIFOLD,
      to_address: COLLECTOR,
      token_count: 1 + (id % 5),
      value: 0.06
    },
    ...(id % 2 === 0
      ? [
          {
            ...memes,
            from_address: NULL_ADDRESS,
            to_address: BUYER,
            token_count: 2,
            value: 0.1
          }
        ]
      : []),
    ...(id % 3 === 0
      ? [
          {
            ...memes,
            from_address: NULL_ADDRESS,
            to_address: RESEARCH_6529_ADDRESS,
            token_count: 1 + (id % 4),
            value: 0
          }
        ]
      : []),
    {
      ...memes,
      from_address: NULL_ADDRESS,
      to_address: COLLECTOR,
      token_count: 7,
      value: 0
    },
    {
      ...memes,
      from_address: COLLECTOR,
      to_address: BUYER,
      token_count: 1,
      value: 0.5
    },
    {
      contract: OTHER_CONTRACT,
      token_id: id,
      from_address: NULL_ADDRESS,
      to_address: BUYER,
      token_count: 9,
      value: 1
    }
  ];
});

// Every card but each fifth has data; subscriptions go to two of three cards,
// some with two subscribers, and the other contract's rows must not count.
const extendedData = cardIds.filter((id) => id % 5 !== 0).map(anExtendedData);
const subscriptions = cardIds
  .filter((id) => id % 3 !== 1)
  .flatMap((id) => [
    {
      consolidation_key: `0xsub-a-${id}`,
      contract: MEMES_CONTRACT,
      token_id: id,
      redeemed_count: id % 4
    },
    ...(id % 2 === 0
      ? [
          {
            consolidation_key: `0xsub-b-${id}`,
            contract: MEMES_CONTRACT,
            token_id: id,
            redeemed_count: 1
          }
        ]
      : []),
    {
      consolidation_key: `0xsub-c-${id}`,
      contract: OTHER_CONTRACT,
      token_id: id,
      redeemed_count: 5
    }
  ])
  .map((row) => ({
    ...row,
    airdrop_address: row.consolidation_key,
    balance: 0
  }));

interface ExpectedRow {
  readonly token_id: number;
  readonly mint_date: number;
  readonly minted: number;
  readonly subscriptions: number;
  readonly edition_size: number | null;
  readonly unminted: number;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

const isMint = (tx: SeedTransaction) =>
  tx.contract === MEMES_CONTRACT &&
  [MANIFOLD, NULL_ADDRESS].includes(tx.from_address);

// Mint dates as the database stores them: the seed writes a Date in the
// machine's time zone, so they are read back rather than computed here.
function expectedByCard(mintDates: Map<number, number>): ExpectedRow[] {
  return cardIds.map((id) => expectedCard(id, mintDates.get(id) ?? NaN));
}

function expectedCard(id: number, mint_date: number): ExpectedRow {
  const card = transactions.filter((tx) => isMint(tx) && tx.token_id === id);
  return {
    token_id: id,
    mint_date,
    minted: sum(card.filter((tx) => tx.value > 0).map((tx) => tx.token_count)),
    subscriptions: sum(
      subscriptions
        .filter((row) => row.contract === MEMES_CONTRACT && row.token_id === id)
        .map((row) => row.redeemed_count)
    ),
    edition_size:
      extendedData.find((row) => row.id === id)?.edition_size ?? null,
    unminted: sum(
      card
        .filter(
          (tx) => tx.value === 0 && tx.to_address === RESEARCH_6529_ADDRESS
        )
        .map((tx) => tx.token_count)
    )
  };
}

function expectedPage(
  query: CommunityMintMetricsQueryParams,
  mintDates: Map<number, number>
): ExpectedRow[] {
  const direction = query.sort_direction === 'ASC' ? 1 : -1;
  const sorted = expectedByCard(mintDates).sort(
    (a, b) => direction * (a.mint_date - b.mint_date || a.token_id - b.token_id)
  );
  const offset = (query.page - 1) * query.page_size;
  return sorted.slice(offset, offset + query.page_size);
}

function asNumbers(row: Record<string, unknown>): ExpectedRow {
  return {
    token_id: Number(row.token_id),
    mint_date: Number(row.mint_date),
    minted: Number(row.minted),
    subscriptions: Number(row.subscriptions),
    edition_size: row.edition_size === null ? null : Number(row.edition_size),
    unminted: Number(row.unminted)
  };
}

const queryArbitrary: fc.Arbitrary<CommunityMintMetricsQueryParams> = fc.record(
  {
    page: fc.integer({ min: 1, max: 30 }),
    page_size: fc.integer({ min: 1, max: CARD_COUNT + 20 }),
    sort_direction: fc.constantFrom<'ASC' | 'DESC'>('ASC', 'DESC')
  }
);

describe('readsMintMetricsPageFirst', () => {
  it.each([
    [1, 5, true],
    [1, 50, true],
    [1, 100, true],
    [4, 25, true],
    [2, 50, true],
    [1, 101, false],
    [5, 25, false],
    [3, 50, false],
    [1, 2000, false]
  ])(
    'page %i of %i descending: page first is %s',
    (page, page_size, expected) => {
      expect(
        readsMintMetricsPageFirst({ page, page_size, sort_direction: 'DESC' })
      ).toBe(expected);
    }
  );

  it('never reads ascending pages page first', () => {
    fc.assert(
      fc.property(queryArbitrary, (query) => {
        expect(
          readsMintMetricsPageFirst({ ...query, sort_direction: 'ASC' })
        ).toBe(false);
      })
    );
  });
});

describeWithSeed(
  'MetricsDb.getCommunityMintMetrics',
  [
    {
      table: NFTS_TABLE,
      rows: [
        ...cardIds.map((id) => aCard(id, MEMES_CONTRACT)),
        // The same ids on another contract are not Memes cards.
        ...[1, 2, CARD_COUNT].map((id) => aCard(id, OTHER_CONTRACT))
      ]
    },
    { table: MEMES_EXTENDED_DATA_TABLE, rows: extendedData },
    {
      table: TRANSACTIONS_TABLE,
      rows: transactions.map((tx, index) => aTransaction(index, tx))
    },
    { table: SUBSCRIPTIONS_NFTS_FINAL_TABLE, rows: subscriptions }
  ],
  () => {
    const ctx: RequestContext = { timer: undefined };
    let mintDates = new Map<number, number>();

    beforeEach(async () => {
      const rows = await sqlExecutor.execute<{ id: number; ms: number }>(
        `select id, unix_timestamp(mint_date) * 1000 as ms from ${NFTS_TABLE} where contract = :contract`,
        { contract: MEMES_CONTRACT }
      );
      mintDates = new Map(rows.map((row) => [Number(row.id), Number(row.ms)]));
    });

    // The executor is set up per test, so the repository is too.
    const read = async (query: CommunityMintMetricsQueryParams) =>
      (
        await new MetricsDb(() => sqlExecutor).getCommunityMintMetrics(
          query,
          ctx,
          SUBSCRIPTIONS_NFTS_FINAL_TABLE
        )
      ).map((row) => asNumbers(row as unknown as Record<string, unknown>));

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns the same page whichever way it is summed', async () => {
      await fc.assert(
        fc.asyncProperty(queryArbitrary, async (query) => {
          expect(await read(query)).toEqual(expectedPage(query, mintDates));
        }),
        {
          numRuns: 150,
          examples: [
            [{ page: 1, page_size: 5, sort_direction: 'DESC' }],
            [{ page: 1, page_size: 100, sort_direction: 'DESC' }],
            [{ page: 1, page_size: 101, sort_direction: 'DESC' }],
            [{ page: 1, page_size: 5, sort_direction: 'ASC' }],
            [{ page: 3, page_size: 50, sort_direction: 'DESC' }],
            [{ page: 1, page_size: 2000, sort_direction: 'DESC' }]
          ]
        }
      );
    });

    it('tiles the newest cards across the boundary without gaps or repeats', async () => {
      // Pages 1-4 end within the newest 100 cards, pages 5-6 do not; the
      // 100th and 101st newest cards share a mint date.
      const pages = await Promise.all(
        [1, 2, 3, 4, 5, 6].map((page) =>
          read({ page, page_size: 25, sort_direction: 'DESC' })
        )
      );
      expect(pages.flat()).toEqual(
        expectedPage(
          { page: 1, page_size: 150, sort_direction: 'DESC' },
          mintDates
        )
      );
    });

    it('sums only the page cards when the page is among the newest', async () => {
      const execute = jest.spyOn(sqlExecutor, 'execute');
      await read({ page: 2, page_size: 50, sort_direction: 'DESC' });
      await read({ page: 3, page_size: 50, sort_direction: 'DESC' });
      await read({ page: 1, page_size: 5, sort_direction: 'ASC' });
      const statements = execute.mock.calls.map(([sql]) => sql as string);
      expect(
        statements.map((sql) => sql.includes('token_id in (select id from p)'))
      ).toEqual([true, false, false]);
    });
  }
);
