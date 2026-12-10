import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { GRADIENT_CONTRACT, MARKET_DEPTH_EVENTS_TABLE } from '@/constants';
import { resolveEns } from '@/db-api';
import {
  MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX,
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
        size: 25
      },
      {
        // No collection-level listing exists, so the collection-level branch
        // reads its whole 30-day window: the shape that timed out.
        name: 'no collection-level match',
        filter: 'listings',
        action: 'listing',
        size: 1
      }
    ] as const)(
      'tests the action on kind index entries in both branches with $name',
      async ({ filter, action, size }) => {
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
        expect(sql.split(tokenKindIndexHint)).toHaveLength(3);
        expect(sql).not.toContain('FORCE INDEX');
        // The token's own branch needs nothing outside the index, and the
        // collection-level branch reads only rows whose kind matched.
        expect(plan).toContain(
          `Covering index range scan on e using ${tokenKindIndex} over (chain_id = '1' AND contract = '${gradient}' AND token_id = '96'`
        );
        expect(plan).toMatch(
          new RegExp(
            `Index range scan on e using ${tokenKindIndex} over \\([^\\n]*token_id = NULL[^\\n]*with index condition: [^\\n]*lower\\(e\\.kind\\) in`
          )
        );
        expect(plan).not.toContain(`using ${tokenIndex} `);
        expect(plan).not.toContain(collectionIndex);
      }
    );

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
        expect(sql).toMatch(
          new RegExp(`token_events AS \\(\\s*SELECT[^)]*${named.index}`)
        );
      }
    );

    it('still answers while the kind index is missing', async () => {
      await source.query(
        `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${tokenKindIndex}\``
      );
      try {
        const { page, plan } = await tokenActivity({
          filter: 'listings',
          page_size: 25
        });
        expect(page.data.map((event) => event.action)).toEqual(['listing']);
        expect(plan).not.toContain(tokenKindIndex);
      } finally {
        await expect(
          applyMarketDepthTokenKindActivityIndex(source)
        ).resolves.toBe(1);
      }
    });
  }
);
