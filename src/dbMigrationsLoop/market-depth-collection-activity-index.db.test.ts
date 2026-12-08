import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { MARKET_DEPTH_EVENTS_TABLE, MEMES_CONTRACT } from '@/constants';
import {
  MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX,
  MarketDepthEventEntity
} from '@/entities/IMarketDepth';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyMarketDepthCollectionActivityIndex } from './market-depth-collection-activity-index';

const collectionIndex = MARKET_DEPTH_COLLECTION_ACTIVITY_INDEX.name;
const memes = MEMES_CONTRACT.toLowerCase();

// The collection-wide listings query of GET /api/nft-activity
// (NftMarketActivityService.marketEvents without token or wallet).
const LISTINGS_QUERY = `SELECT e.event_id, e.kind, e.contract, e.occurred_at
  FROM \`${MARKET_DEPTH_EVENTS_TABLE}\` e
  WHERE e.chain_id='1' AND e.contract IN (?)
    AND LOWER(e.kind) NOT IN ('sale','sold','item_sold','transfer','item_transferred','mint')
    AND e.occurred_at >= ?
    AND LOWER(e.kind) IN ('listing','item_listed','listing_created')
  ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 101`;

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

    it('serves the collection-wide listings query in index order', async () => {
      // Recent events of many collections, few of them Memes listings: the
      // shape that made the time-only index read thousands of rows.
      await source.query(
        `INSERT INTO \`${MARKET_DEPTH_EVENTS_TABLE}\`
           (event_id, kind, source, contract, collection_slug, observed_at, raw)
         WITH RECURSIVE digit (d) AS (SELECT 0 UNION ALL SELECT d + 1 FROM digit WHERE d < 63),
           seq (n) AS (SELECT high.d * 64 + low.d + 1 FROM digit high CROSS JOIN digit low)
         SELECT CONCAT('plan-', n),
                IF(n % 5 = 0 AND n % 20 = 0, 'item_listed', 'collection_offer'),
                'opensea_stream',
                IF(n % 5 = 0, ?, CONCAT('0x', LPAD(HEX(n % 40), 40, '0'))),
                'collection',
                TIMESTAMP('2026-12-08 12:00:00') - INTERVAL n SECOND,
                '{}'
         FROM seq`,
        [memes]
      );
      await source.query(`ANALYZE TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\``);

      const params = [memes, new Date('2026-11-08T12:00:00.000Z')];
      const [{ EXPLAIN: plan }] = await source.query(
        `EXPLAIN FORMAT=TREE ${LISTINGS_QUERY}`,
        params
      );
      expect(plan).toContain(`using ${collectionIndex} `);
      expect(plan).not.toMatch(/\bSort\b/);

      const rows = await source.query(LISTINGS_QUERY, params);
      expect(rows).toHaveLength(101);
      expect(
        rows.every(
          (row: { kind: string; contract: string }) =>
            row.kind === 'item_listed' && row.contract === memes
        )
      ).toBe(true);
    });
  }
);
