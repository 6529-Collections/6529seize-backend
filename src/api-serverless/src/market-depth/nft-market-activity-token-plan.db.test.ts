import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { GRADIENT_CONTRACT, MARKET_DEPTH_EVENTS_TABLE } from '@/constants';
import { resolveEns } from '@/db-api';
import {
  MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX,
  MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX,
  MARKET_DEPTH_TOKEN_ACTIVITY_INDEX,
  MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX,
  MarketDepthEventEntity
} from '@/entities/IMarketDepth';
import { env } from '@/env';
import { GetNftMarketActivityQuery } from '@/api/generated/routes/operations';
import { sqlExecutor, SqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyMarketDepthCollectionActivityIndex } from '@/dbMigrationsLoop/market-depth-collection-activity-index';
import { applyMarketDepthTokenKindActivityIndex } from '@/dbMigrationsLoop/market-depth-token-kind-activity-index';
import { applyMarketDepthKindFirstActivityIndex } from '@/dbMigrationsLoop/market-depth-kind-first-activity-index';
import { marketDepthApiDb } from './market-depth-api.db';
import { NftMarketActivityService } from './nft-market-activity.service';

jest.mock('@/db-api', () => ({
  ...jest.requireActual('@/db-api'),
  resolveEns: jest.fn()
}));

const gradient = GRADIENT_CONTRACT.toLowerCase();
const slug = '6529-gradient';
const wallet = '0x1111111111111111111111111111111111111111';
const tokenIndex = MARKET_DEPTH_TOKEN_ACTIVITY_INDEX.name;
const collectionIndex = MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX.name;
const tokenKindIndex = MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX.name;
const tokenIndexHint = `FORCE INDEX (\`${tokenIndex}\`)`;
const tokenKindIndexHint = `/*+ INDEX(e \`${tokenKindIndex}\`) */`;
const kindFirstIndex = MARKET_DEPTH_KIND_FIRST_ACTIVITY_INDEX.name;
const kindFirstIndexHint = `/*+ INDEX(e \`${kindFirstIndex}\`) */`;

interface RecordedQuery {
  sql: string;
  params: Record<string, any>;
}

/** Delegates to the test database and records the activity event queries. */
function recordingExecutor(recorded: RecordedQuery[]): SqlExecutor {
  return new Proxy(sqlExecutor, {
    get(target, property, receiver) {
      if (property !== 'execute')
        return Reflect.get(target, property, receiver);
      return (...args: Parameters<SqlExecutor['execute']>) => {
        const [sql, params] = args;
        if (sql.includes('ORDER BY e.occurred_at DESC'))
          recorded.push({ sql, params: params ?? {} });
        return target.execute(...args);
      };
    }
  });
}

async function tokenActivity(
  query: Omit<GetNftMarketActivityQuery, 'contract' | 'token_id'>
) {
  const recorded: RecordedQuery[] = [];
  const page = await new NftMarketActivityService(
    () => recordingExecutor(recorded),
    () => new Date('2026-12-08T12:00:00.000Z')
  ).getActivity({ contract: GRADIENT_CONTRACT, token_id: '96', ...query });
  expect(recorded).toHaveLength(1);
  const [{ sql, params }] = recorded;
  const [{ EXPLAIN: plan }] = await sqlExecutor.execute<{ EXPLAIN: string }>(
    `EXPLAIN FORMAT=TREE ${sql}`,
    params
  );
  return { page, sql, plan };
}

describeWithSeed(
  'NFT token activity plan',
  { table: MARKET_DEPTH_EVENTS_TABLE, rows: [] },
  () => {
    const source = new DataSource({
      type: 'mysql',
      host: env.getStringOrThrow('DB_HOST'),
      port: env.getIntOrThrow('DB_PORT'),
      username: env.getStringOrThrow('DB_USER'),
      password: env.getStringOrThrow('DB_PASS'),
      database: env.getStringOrThrow('DB_NAME'),
      entities: [MarketDepthEventEntity],
      synchronize: false
    });
    beforeAll(async () => {
      await source.initialize();
      // These indexes are migration-managed, and a shared test database can
      // be missing them (see their own index tests).
      await applyMarketDepthCollectionActivityIndex(source);
      await applyMarketDepthTokenKindActivityIndex(source);
      await applyMarketDepthKindFirstActivityIndex(source);
    });
    afterAll(async () => {
      await source.destroy();
    });
    beforeEach(async () => {
      jest.spyOn(marketDepthApiDb, 'getToken').mockResolvedValue({
        contract: gradient,
        token_id: '96',
        collection_id: null
      });
      jest
        .spyOn(marketDepthApiDb, 'getActivityPartitions')
        .mockResolvedValue([{ source: 'opensea', collection_slug: slug }]);
      jest.mocked(resolveEns).mockResolvedValue([wallet]);
      // One collection's events: most for other tokens, a collection-level
      // offer every few minutes and two events of the requested token. With
      // these statistics MySQL chose the collection index for the
      // collection-level branch.
      await source.query(
        `INSERT INTO \`${MARKET_DEPTH_EVENTS_TABLE}\`
           (event_id, kind, source, contract, collection_slug, token_id, maker, observed_at, raw)
         WITH RECURSIVE digit (d) AS (SELECT 0 UNION ALL SELECT d + 1 FROM digit WHERE d < 63),
           seq (n) AS (SELECT high.d * 64 + low.d + 1 FROM digit high CROSS JOIN digit low)
         SELECT CONCAT('token-plan-', n),
                IF(n % 4 = 0, 'collection_offer', 'item_listed'),
                'opensea_stream',
                ?,
                ?,
                CASE WHEN n IN (4000, 4001) THEN '96'
                     WHEN n % 4 = 0 THEN NULL
                     ELSE CAST(n % 95 + 1 AS CHAR) END,
                IF(n % 8 = 0, ?, NULL),
                TIMESTAMP('2026-12-08 12:00:00') - INTERVAL n MINUTE,
                '{}'
         FROM seq`,
        [gradient, slug, wallet]
      );
      await source.query(`ANALYZE TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\``);
    });
    afterEach(() => jest.restoreAllMocks());

    it('reads both token branches through the token index', async () => {
      const { page, sql, plan } = await tokenActivity({
        filter: 'all',
        page_size: 25
      });
      expect(page.data).toHaveLength(25);
      expect(
        page.data.every(
          (event) => event.token_id === null || event.token_id === '96'
        )
      ).toBe(true);
      expect(sql.split(tokenIndexHint)).toHaveLength(3);
      expect(plan).toContain(`using ${tokenIndex} `);
      expect(plan).not.toContain(collectionIndex);
    });

    it.each([
      {
        name: 'collection-level matches',
        filter: 'offers',
        action: 'offer',
        size: 25,
        kinds: [
          'offer',
          'item_received_bid',
          'offer_created',
          'collection_offer',
          'trait_offer'
        ]
      },
      {
        // No collection-level listing exists. A time-ordered index reads the
        // collection-level branch's whole 30-day window to find none: the
        // shape that was slow.
        name: 'no collection-level match',
        filter: 'listings',
        action: 'listing',
        size: 1,
        kinds: ['listing', 'item_listed', 'listing_created']
      }
    ] as const)(
      'reads collection-level events kind by kind with $name',
      async ({ filter, action, size, kinds }) => {
        const { page, sql, plan } = await tokenActivity({
          filter,
          page_size: 25
        });
        expect(page.data).toHaveLength(size);
        expect(
          page.data.every(
            (event) =>
              (event.token_id === null || event.token_id === '96') &&
              event.action === action
          )
        ).toBe(true);
        expect(sql.split(tokenKindIndexHint)).toHaveLength(2);
        expect(sql.split(kindFirstIndexHint)).toHaveLength(kinds.length + 1);
        expect(sql).not.toContain('FORCE INDEX');
        // The token's own branch tests the kind on index entries.
        expect(plan).toContain(
          `Covering index range scan on e using ${tokenKindIndex} over (chain_id = '1' AND contract = '${gradient}' AND token_id = '96'`
        );
        // Each kind's collection-level events come newest first from the
        // index, so its branch stops at the row limit and a kind without
        // events is one lookup.
        for (const kind of kinds)
          expect(plan).toMatch(
            new RegExp(
              `Index range scan on e using ${kindFirstIndex} over \\(chain_id = '1' AND contract = '${gradient}' AND token_id = NULL AND kind = '${kind}' AND [^\\n]*\\(reverse\\)`
            )
          );
        expect(plan).not.toContain('Sort: e.occurred_at');
        expect(plan).not.toContain(`using ${tokenIndex} `);
        expect(plan).not.toContain(collectionIndex);
      }
    );

    it('matches a collection-level kind stored in another case', async () => {
      // `e.kind=:kindN` relies on the column's case-insensitive collation to
      // match what `LOWER(e.kind) IN` matches.
      await source.query(
        `INSERT INTO \`${MARKET_DEPTH_EVENTS_TABLE}\`
           (event_id, kind, source, contract, collection_slug, token_id, observed_at, raw)
         VALUES ('token-plan-mixed-case', 'Collection_Offer', 'opensea_stream', ?, ?, NULL,
                 TIMESTAMP('2026-12-08 11:59:30'), '{}')`,
        [gradient, slug]
      );
      const { page } = await tokenActivity({ filter: 'offers', page_size: 25 });
      expect(page.data[0]).toMatchObject({
        event_id: 'm:token-plan-mixed-case',
        token_id: null,
        action: 'offer'
      });
    });

    it.each([
      {
        name: 'without an action filter',
        query: { filter: 'all', wallet, page_size: 25 },
        named: { index: tokenIndex, hint: tokenIndexHint },
        unnamed: tokenKindIndexHint,
        matches: () => true
      },
      {
        name: 'with an action filter',
        query: { filter: 'offers', wallet, page_size: 25 },
        named: { index: tokenKindIndex, hint: tokenKindIndexHint },
        unnamed: tokenIndexHint,
        matches: (event: { action: string }) => event.action === 'offer'
      }
    ] as const)(
      'leaves the collection-level branch to MySQL for a wallet $name',
      async ({ query, named, unnamed, matches }) => {
        const { page, sql } = await tokenActivity(query);
        expect(page.data).toHaveLength(25);
        expect(
          page.data.every(
            (event) =>
              (event.token_id === null || event.token_id === '96') &&
              event.maker === wallet &&
              matches(event as never)
          )
        ).toBe(true);
        // Only the token's own branch names an index.
        expect(sql.split(named.hint)).toHaveLength(2);
        expect(sql).not.toContain(unnamed);
        expect(sql).not.toContain(kindFirstIndexHint);
        expect(sql).toMatch(
          new RegExp(`token_events AS \\(\\s*SELECT[^)]*${named.index}`)
        );
      }
    );

    it.each([
      {
        name: 'token/time/kind',
        index: tokenKindIndex,
        apply: applyMarketDepthTokenKindActivityIndex
      },
      {
        name: 'kind-first',
        index: kindFirstIndex,
        apply: applyMarketDepthKindFirstActivityIndex
      }
    ])(
      'still answers while the $name index is missing',
      async ({ index, apply }) => {
        await source.query(
          `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${index}\``
        );
        try {
          const { page, plan } = await tokenActivity({
            filter: 'listings',
            page_size: 25
          });
          expect(page.data.map((event) => event.action)).toEqual(['listing']);
          expect(plan).not.toContain(index);
        } finally {
          await expect(apply(source)).resolves.toBe(1);
        }
      }
    );
  }
);
