import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { DISTRIBUTION_NORMALIZED_TABLE } from '@/constants';
import {
  DISTRIBUTION_NORMALIZED_PHASES_INDEX,
  DistributionNormalized
} from '@/entities/IDistribution';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { applyDistributionNormalizedPhasesIndex } from './distribution-normalized-phases-index';

const table = DISTRIBUTION_NORMALIZED_TABLE;
const index = DISTRIBUTION_NORMALIZED_PHASES_INDEX.name;

describeWithSeed(
  'Distribution normalized phases index',
  {
    table,
    rows: [
      {
        card_id: 1,
        contract: '0xcontract',
        wallet: '0xwallet',
        wallet_display: '0xwallet',
        card_name: 'Card 1',
        mint_date: '2026-12-18 00:00:00',
        airdrops: 0,
        total_spots: 1,
        total_count: 1,
        minted: 0,
        allowlist: [],
        phases: ['Phase 1']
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
      entities: [DistributionNormalized],
      synchronize: false
    });

    function keyParts(): Promise<
      { expression: string | null; is_visible: string }[]
    > {
      return source.query(
        `SELECT expression AS expression, is_visible AS is_visible
         FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
        [table, index]
      );
    }

    beforeAll(async () => {
      await source.initialize();
      // Each Jest worker reuses one database across test files, and entity
      // sync never creates this synchronize: false index. Every test starts
      // with it in place.
      await applyDistributionNormalizedPhasesIndex(source);
    });
    afterAll(async () => {
      await source.destroy();
    });

    it('creates the index and keeps it through full entity sync and retries', async () => {
      await source.query(`ALTER TABLE \`${table}\` DROP INDEX \`${index}\``);
      await expect(
        applyDistributionNormalizedPhasesIndex(source)
      ).resolves.toBe(1);
      expect(await keyParts()).toEqual([
        { expression: 'cast(`phases` as char(50) array)', is_visible: 'YES' }
      ]);
      await source.synchronize();
      await expect(
        applyDistributionNormalizedPhasesIndex(source)
      ).resolves.toBe(0);
      expect(await keyParts()).toHaveLength(1);
      expect(
        await source.query(
          `SELECT wallet AS wallet FROM \`${table}\` WHERE 'Phase 1' MEMBER OF (phases)`
        )
      ).toEqual([{ wallet: '0xwallet' }]);
    });

    it('makes a matching invisible index visible', async () => {
      await source.query(
        `ALTER TABLE \`${table}\` ALTER INDEX \`${index}\` INVISIBLE`
      );
      await expect(
        applyDistributionNormalizedPhasesIndex(source)
      ).resolves.toBe(1);
      expect(await keyParts()).toEqual([
        expect.objectContaining({ is_visible: 'YES' })
      ]);
      await expect(
        applyDistributionNormalizedPhasesIndex(source)
      ).resolves.toBe(0);
    });

    it('refuses to build while a row holds phases the index would read differently', async () => {
      await source.query(`ALTER TABLE \`${table}\` DROP INDEX \`${index}\``);
      try {
        for (const phases of ['[1]', '["Phase 1", true]', '"Phase 1"']) {
          await source.query(
            `UPDATE \`${table}\` SET phases = CAST(? AS JSON) WHERE wallet = '0xwallet'`,
            [phases]
          );
          await expect(
            applyDistributionNormalizedPhasesIndex(source)
          ).rejects.toThrow(
            'Distribution normalized phases index not built: 1 row(s) hold phases that are not an array of strings of at most 50 characters'
          );
          expect(await keyParts()).toEqual([]);
        }
      } finally {
        await source.query(
          `UPDATE \`${table}\` SET phases = JSON_ARRAY('Phase 1') WHERE wallet = '0xwallet'`
        );
        await expect(
          applyDistributionNormalizedPhasesIndex(source)
        ).resolves.toBe(1);
      }
    });

    it('refuses a phase name longer than 50 characters once the index is in place', async () => {
      await expect(
        source.query(
          `UPDATE \`${table}\` SET phases = JSON_ARRAY(REPEAT('x', 51)) WHERE wallet = '0xwallet'`
        )
      ).rejects.toThrow('Data too long for functional index');
      await source.query(
        `UPDATE \`${table}\` SET phases = JSON_ARRAY(REPEAT('x', 50)) WHERE wallet = '0xwallet'`
      );
      const [stored]: { length: number | string }[] = await source.query(
        `SELECT CHAR_LENGTH(phases->>'$[0]') AS length FROM \`${table}\` WHERE wallet = '0xwallet'`
      );
      expect(Number(stored.length)).toBe(50);
    });

    it('rejects another index under the same name and leaves it alone', async () => {
      await source.query(
        `ALTER TABLE \`${table}\` DROP INDEX \`${index}\`, ADD INDEX \`${index}\` (wallet)`
      );
      try {
        await expect(
          applyDistributionNormalizedPhasesIndex(source)
        ).rejects.toThrow(
          `Distribution normalized phases index ${index} is incompatible`
        );
        expect(await keyParts()).toEqual([
          { expression: null, is_visible: 'YES' }
        ]);
      } finally {
        await source.query(`ALTER TABLE \`${table}\` DROP INDEX \`${index}\``);
        await expect(
          applyDistributionNormalizedPhasesIndex(source)
        ).resolves.toBe(1);
      }
    });
  }
);
