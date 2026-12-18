import 'reflect-metadata';
import { DataSource } from 'typeorm';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  MEMES_CONTRACT,
  MEMELAB_CONTRACT
} from '@/constants';
import { applyDistributionNormalizedPhasesIndex } from '@/dbMigrationsLoop/distribution-normalized-phases-index';
import {
  DISTRIBUTION_NORMALIZED_PHASES_INDEX,
  DistributionNormalized
} from '@/entities/IDistribution';
import { env } from '@/env';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  DistributionFilters,
  fetchDistributions
} from '@/api/distributions/api.distributions.db';

const memes = MEMES_CONTRACT.toLowerCase();
const lab = MEMELAB_CONTRACT.toLowerCase();
const [walletA, walletB, walletC, walletD, walletE] = [1, 2, 3, 4, 5].map(
  (n) => `0x${String(n).padStart(40, '0')}`
);

function aDistribution(
  contract: string,
  cardId: number,
  wallet: string,
  phases: string[] | null,
  airdrops = 0
) {
  return {
    card_id: cardId,
    contract,
    wallet,
    wallet_display: wallet,
    card_name: `Card ${cardId}`,
    mint_date: `2026-01-0${cardId} 00:00:00`,
    airdrops,
    total_spots: 1,
    total_count: airdrops + 1,
    minted: 0,
    allowlist: [],
    phases
  };
}

describeWithSeed(
  'fetchDistributions phase filter',
  {
    table: DISTRIBUTION_NORMALIZED_TABLE,
    rows: [
      aDistribution(memes, 1, walletA, ['Airdrop', 'Phase 0'], 1),
      aDistribution(memes, 1, walletB, ['Phase 0', 'Phase 1', 'Phase 2']),
      aDistribution(memes, 1, walletC, ['Phase 2']),
      aDistribution(memes, 2, walletA, ['Phase 0']),
      // Phase names match exactly: neither of these is "Phase 0".
      aDistribution(memes, 2, walletD, ['phase 0']),
      aDistribution(memes, 2, walletE, ['Phase 0 ']),
      aDistribution(memes, 3, walletB, ['Phase 1']),
      aDistribution(memes, 3, walletC, null),
      aDistribution(lab, 1, walletA, ['Phase 0'])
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

    beforeAll(async () => {
      await source.initialize();
    });
    afterAll(async () => {
      await source.destroy();
    });

    async function dropPhasesIndex() {
      const existing: unknown[] = await source.query(
        `SELECT 1 FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
        [
          DISTRIBUTION_NORMALIZED_TABLE,
          DISTRIBUTION_NORMALIZED_PHASES_INDEX.name
        ]
      );
      if (existing.length)
        await source.query(
          `ALTER TABLE \`${DISTRIBUTION_NORMALIZED_TABLE}\` DROP INDEX \`${DISTRIBUTION_NORMALIZED_PHASES_INDEX.name}\``
        );
    }

    /** The answer without the phases index, then the same with it. */
    async function fetchWithoutAndWithIndex(
      filters: Partial<DistributionFilters>,
      pageSize: number,
      page = 1
    ) {
      const all: DistributionFilters = {
        search: undefined,
        cards: undefined,
        contracts: undefined,
        wallets: undefined,
        phases: undefined,
        minted: undefined,
        ...filters
      };
      await dropPhasesIndex();
      const without = await fetchDistributions(all, pageSize, page);
      await applyDistributionNormalizedPhasesIndex(source);
      const withIndex = await fetchDistributions(all, pageSize, page);
      return { without, withIndex };
    }

    const rowsOf = (result: Awaited<ReturnType<typeof fetchDistributions>>) =>
      result.data.map(({ card_id, wallet, phases }) => ({
        card_id,
        wallet,
        phases
      }));

    it('reads a selective phase through the index for both the count and the page', async () => {
      await applyDistributionNormalizedPhasesIndex(source);
      // Other cards' rows, so a scan costs more than the index lookup.
      await source.query(
        `INSERT INTO \`${DISTRIBUTION_NORMALIZED_TABLE}\`
           (card_id, contract, wallet, wallet_display, card_name, mint_date,
            airdrops, total_spots, total_count, minted, allowlist, phases)
         WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
         SELECT 100 + i, ?, ?, ?, 'Other card', '2026-02-01 00:00:00',
                0, 1, 1, 0, JSON_ARRAY(), JSON_ARRAY('Phase 2')
         FROM n`,
        [memes, walletC, walletC]
      );
      await source.query(`ANALYZE TABLE \`${DISTRIBUTION_NORMALIZED_TABLE}\``);
      const execute = jest.spyOn(sqlExecutor, 'execute');
      let statements: { sql: string; params: unknown }[];
      try {
        const result = await fetchDistributions(
          {
            search: undefined,
            cards: undefined,
            contracts: memes,
            wallets: undefined,
            phases: 'Airdrop',
            minted: undefined
          },
          10,
          1
        );
        expect(result.count).toBe(1);
        statements = execute.mock.calls.map(([sql, params]) => ({
          sql,
          params
        }));
      } finally {
        execute.mockRestore();
      }

      expect(statements).toHaveLength(2);
      for (const { sql, params } of statements) {
        const plan: { key: string | null }[] = await sqlExecutor.execute(
          `EXPLAIN ${sql}`,
          params as Record<string, unknown>
        );
        expect(plan.map(({ key }) => key)).toContain(
          DISTRIBUTION_NORMALIZED_PHASES_INDEX.name
        );
      }
    });

    it('answers a phase-only request the same with and without the index', async () => {
      const pages = [];
      for (const page of [1, 2]) {
        const { without, withIndex } = await fetchWithoutAndWithIndex(
          { contracts: memes, phases: 'Phase 0' },
          2,
          page
        );
        expect(withIndex).toEqual(without);
        pages.push(withIndex);
      }

      expect(
        pages.map(({ count, page, next }) => ({ count, page, next }))
      ).toEqual([
        { count: 3, page: 1, next: 'true' },
        { count: 3, page: 2, next: null }
      ]);
      expect(pages.map(rowsOf)).toEqual([
        [
          { card_id: 2, wallet: walletA, phases: ['Phase 0'] },
          { card_id: 1, wallet: walletA, phases: ['Airdrop', 'Phase 0'] }
        ],
        [
          {
            card_id: 1,
            wallet: walletB,
            phases: ['Phase 0', 'Phase 1', 'Phase 2']
          }
        ]
      ]);
    });

    it('answers a phase request with a card filter the same with and without the index', async () => {
      const { without, withIndex } = await fetchWithoutAndWithIndex(
        { contracts: memes, cards: '2', phases: 'Phase 0' },
        10
      );

      expect(withIndex).toEqual(without);
      expect(withIndex.count).toBe(1);
      expect(withIndex.next).toBeNull();
      expect(rowsOf(withIndex)).toEqual([
        { card_id: 2, wallet: walletA, phases: ['Phase 0'] }
      ]);
    });

    it('answers several phases, an unknown phase and no contract the same with and without the index', async () => {
      const several = await fetchWithoutAndWithIndex(
        { contracts: memes, phases: 'Phase 1,Airdrop' },
        10
      );
      expect(several.withIndex).toEqual(several.without);
      expect(rowsOf(several.withIndex)).toEqual([
        { card_id: 3, wallet: walletB, phases: ['Phase 1'] },
        { card_id: 1, wallet: walletA, phases: ['Airdrop', 'Phase 0'] },
        {
          card_id: 1,
          wallet: walletB,
          phases: ['Phase 0', 'Phase 1', 'Phase 2']
        }
      ]);

      const unknown = await fetchWithoutAndWithIndex(
        { contracts: memes, phases: 'Airdrop - Artist' },
        10
      );
      expect(unknown.withIndex).toEqual(unknown.without);
      expect(unknown.withIndex).toEqual({
        count: 0,
        page: 1,
        next: null,
        data: []
      });

      const anyContract = await fetchWithoutAndWithIndex(
        { phases: 'Phase 0' },
        10
      );
      expect(anyContract.withIndex).toEqual(anyContract.without);
      expect(anyContract.withIndex.count).toBe(4);
      expect(
        anyContract.withIndex.data.map(({ contract }) => contract)
      ).toContain(lab);
    });
  }
);
