import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { GRADIENT_CONTRACT, MARKET_DEPTH_EVENTS_TABLE } from '@/constants';
import {
  MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX,
  MarketDepthEventEntity
} from '@/entities/IMarketDepth';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyMarketDepthTokenKindActivityIndex } from './market-depth-token-kind-activity-index';

const tokenKindIndex = MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX.name;

describeWithSeed(
  'Market depth token kind activity index',
  {
    table: MARKET_DEPTH_EVENTS_TABLE,
    rows: [
      {
        event_id: 'token-kind-index-test',
        kind: 'item_listed',
        source: 'opensea_stream',
        contract: GRADIENT_CONTRACT.toLowerCase(),
        collection_slug: '6529-gradient',
        token_id: '96',
        observed_at: new Date('2026-12-08T12:00:00.000Z'),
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
    const indexColumns = async () =>
      source.query(
        `SELECT column_name AS column_name, is_visible AS visibility
         FROM information_schema.statistics
         WHERE table_schema=DATABASE() AND table_name=? AND index_name=?
         ORDER BY seq_in_index`,
        [MARKET_DEPTH_EVENTS_TABLE, tokenKindIndex]
      );
    const visibleIndex = MARKET_DEPTH_TOKEN_KIND_ACTIVITY_INDEX.columns.map(
      (column_name) => ({ column_name, visibility: 'YES' })
    );
    beforeAll(async () => {
      await source.initialize();
      // Each Jest worker reuses one database across test files, and
      // bounded-schema-sync.db.test.ts can leave it without this
      // migration-managed index (see the wallet activity index test).
      await applyMarketDepthTokenKindActivityIndex(source);
    });
    afterAll(async () => {
      await source.destroy();
    });

    it('creates the index and keeps it through full entity sync and retries', async () => {
      await source.query(
        `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${tokenKindIndex}\``
      );
      await expect(
        applyMarketDepthTokenKindActivityIndex(source)
      ).resolves.toBe(1);
      await source.synchronize();
      await expect(
        applyMarketDepthTokenKindActivityIndex(source)
      ).resolves.toBe(0);
      expect(await indexColumns()).toEqual(visibleIndex);
      expect(
        await source.query(
          `SELECT event_id FROM \`${MARKET_DEPTH_EVENTS_TABLE}\``
        )
      ).toEqual([{ event_id: 'token-kind-index-test' }]);
    });

    it('makes a matching invisible index visible in place', async () => {
      await source.query(
        `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` ALTER INDEX \`${tokenKindIndex}\` INVISIBLE`
      );
      await expect(
        applyMarketDepthTokenKindActivityIndex(source)
      ).resolves.toBe(1);
      await expect(
        applyMarketDepthTokenKindActivityIndex(source)
      ).resolves.toBe(0);
      expect(await indexColumns()).toEqual(visibleIndex);
    });

    it('rejects a conflicting index definition without changing it', async () => {
      await source.query(
        `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${tokenKindIndex}\`,
         ADD INDEX \`${tokenKindIndex}\` (chain_id, contract, token_id, occurred_at)`
      );
      try {
        await expect(
          applyMarketDepthTokenKindActivityIndex(source)
        ).rejects.toThrow(`${tokenKindIndex} is incompatible`);
        expect(
          (await indexColumns()).map(
            ({ column_name }: { column_name: string }) => column_name
          )
        ).toEqual(['chain_id', 'contract', 'token_id', 'occurred_at']);
      } finally {
        await source.query(
          `ALTER TABLE \`${MARKET_DEPTH_EVENTS_TABLE}\` DROP INDEX \`${tokenKindIndex}\``
        );
        await expect(
          applyMarketDepthTokenKindActivityIndex(source)
        ).resolves.toBe(1);
      }
    });
  }
);
