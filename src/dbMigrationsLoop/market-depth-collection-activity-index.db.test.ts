import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { MARKET_DEPTH_EVENTS_TABLE, MEMES_CONTRACT } from '@/constants';
import {
  MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX,
  MarketDepthEventEntity
} from '@/entities/IMarketDepth';
import { env } from '@/env';
import { sqlExecutor, SqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { NftMarketActivityService } from '@/api/market-depth/nft-market-activity.service';
import { applyMarketDepthCollectionActivityIndex } from './market-depth-collection-activity-index';

const collectionIndex = MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX.name;
const memes = MEMES_CONTRACT.toLowerCase();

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

describeWithSeed(
  'Market depth collection activity index',
  {
    table: MARKET_DEPTH_EVENTS_TABLE,
    rows: [
      {
        event_id: 'collection-index-test',
        kind: 'item_listed',
        source: 'opensea_stream',
        contract: memes,
        collection_slug: 'thememes6529',
        observed_at: new Date('2026-09-10T12:00:00.000Z'),
        raw: {}
      }
    ]
  },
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
    const visibility = async () =>
      source.query(
        `SELECT DISTINCT is_visible AS visibility FROM information_schema.statistics
         WHERE table_schema=DATABASE() AND table_name=? AND index_name=?`,
        [MARKET_DEPTH_EVENTS_TABLE, collectionIndex]
      );
    beforeAll(async () => {
      await source.initialize();
      // Each Jest worker reuses one database across test files, and
      // bounded-schema-sync.db.test.ts can leave it without this
      // migration-managed index (see the wallet activity index test).
      await applyMarketDepthCollectionActivityIndex(source);
    });
    afterAll(async () => {
      await source.destroy();
    });

    it('creates the index and keeps it through full entity sync and retries', async () => {
      await source.query(
        `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${collectionIndex}\``
      );
      await expect(
        applyMarketDepthCollectionActivityIndex(source)
      ).resolves.toBe(1);
      await source.synchronize();
      await expect(
        applyMarketDepthCollectionActivityIndex(source)
      ).resolves.toBe(0);
      expect(await visibility()).toEqual([{ visibility: 'YES' }]);
      expect(
        await source.query(
          `SELECT event_id FROM \`${MARKET_DEPTH_EVENTS_TABLE}\``
        )
      ).toEqual([{ event_id: 'collection-index-test' }]);
    });

    it('makes a matching invisible index visible in place', async () => {
      await source.query(
        `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` ALTER INDEX \`${collectionIndex}\` INVISIBLE`
      );
      await expect(
        applyMarketDepthCollectionActivityIndex(source)
      ).resolves.toBe(1);
      await expect(
        applyMarketDepthCollectionActivityIndex(source)
      ).resolves.toBe(0);
      expect(await visibility()).toEqual([{ visibility: 'YES' }]);
    });

    it('rejects a conflicting index definition without changing it', async () => {
      await source.query(
        `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${collectionIndex}\`,
         ADD INDEX \`${collectionIndex}\` (contract, occurred_at)`
      );
      try {
        await expect(
          applyMarketDepthCollectionActivityIndex(source)
        ).rejects.toThrow(`${collectionIndex} is incompatible`);
      } finally {
        await source.query(
          `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${collectionIndex}\``
        );
        await expect(
          applyMarketDepthCollectionActivityIndex(source)
        ).resolves.toBe(1);
      }
    });

    it('serves the activity listings page for one collection from the index without a sort', async () => {
      // Recent events of many collections, few of them Memes listings: the
      // shape that made the time-only index read thousands of rows.
      await source.query(
        `INSERT INTO \`${MARKET_DEPTH_EVENTS_TABLE}\`
           (event_id, kind, source, contract, collection_slug, observed_at, raw)
         WITH RECURSIVE digit (d) AS (SELECT 0 UNION ALL SELECT d + 1 FROM digit WHERE d < 63),
           seq (n) AS (SELECT high.d * 64 + low.d + 1 FROM digit high CROSS JOIN digit low)
         SELECT CONCAT('plan-', n),
                IF(n % 20 = 0, 'item_listed', 'collection_offer'),
                'opensea_stream',
                IF(n % 5 = 0, ?, CONCAT('0x', LPAD(HEX(n % 40), 40, '0'))),
                'collection',
                TIMESTAMP('2026-12-08 12:00:00') - INTERVAL n SECOND,
                '{}'
         FROM seq`,
        [memes]
      );
      await source.query(`ANALYZE TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\``);

      // Run the query the API builds, then explain exactly that statement.
      const recorded: RecordedQuery[] = [];
      const page = await new NftMarketActivityService(
        () => recordingExecutor(recorded),
        () => new Date('2026-12-08T12:00:00.000Z')
      ).getActivity({
        contract: MEMES_CONTRACT,
        filter: 'listings',
        page_size: 100
      });
      expect(page.data).toHaveLength(100);
      expect(
        page.data.every(
          (event) => event.action === 'listing' && event.contract === memes
        )
      ).toBe(true);
      expect(recorded).toHaveLength(1);

      const [{ sql, params }] = recorded;
      const [{ EXPLAIN: plan }] = await sqlExecutor.execute<{
        EXPLAIN: string;
      }>(`EXPLAIN FORMAT=TREE ${sql}`, params);
      expect(plan).toContain(`using ${collectionIndex} `);
      expect(plan).not.toMatch(/\bSort\b/);
    });
  }
);
