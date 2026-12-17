import 'reflect-metadata';
import { IDENTITY_SUBSCRIPTIONS_TABLE, WAVE_METRICS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';

const { addChainWaveCreatorFollows } =
  require('../../migrations/20261212190100-chain-wave-creator-follows.js') as {
    addChainWaveCreatorFollows: (db: {
      runSql: (sql: string) => Promise<unknown>;
    }) => Promise<void>;
  };

/** Waves made on the 6529 Network: their 6529.io ids are their chain ids. */
const CHAIN_WAVE = `0x${'ab'.repeat(32)}`;
const FOLLOWED_CHAIN_WAVE = `0x${'cd'.repeat(32)}`;
const CHAIN_DIRECT_MESSAGE = `0x${'ef'.repeat(32)}`;
const SITE_WAVE = '6f1d2b1e-6a0c-4f43-9e47-0d3f0b4c2a11';

const runSql = (sql: string) => sqlExecutor.execute(sql);

describeWithSeed(
  'chain wave creator follows, in MySQL',
  [
    withWaves([
      aWave({ created_by: 'carol' }, { id: CHAIN_WAVE, name: 'Card talk' }),
      aWave(
        { created_by: 'dave' },
        { id: FOLLOWED_CHAIN_WAVE, name: 'Already followed' }
      ),
      aWave(
        { created_by: 'erin', is_direct_message: true },
        { id: CHAIN_DIRECT_MESSAGE, name: 'Direct message' }
      ),
      aWave({ created_by: 'frank' }, { id: SITE_WAVE, name: 'Site wave' })
    ]),
    {
      table: IDENTITY_SUBSCRIPTIONS_TABLE,
      rows: [
        {
          subscriber_id: 'dave',
          target_id: FOLLOWED_CHAIN_WAVE,
          target_type: 'WAVE',
          target_action: 'DROP_CREATED',
          wave_id: FOLLOWED_CHAIN_WAVE,
          subscribed_to_all_drops: true
        },
        {
          subscriber_id: 'grace',
          target_id: SITE_WAVE,
          target_type: 'WAVE',
          target_action: 'DROP_CREATED',
          wave_id: SITE_WAVE,
          subscribed_to_all_drops: false
        }
      ]
    },
    {
      // The mirror's description drop writes each chain wave's row at 0.
      table: WAVE_METRICS_TABLE,
      rows: [
        { wave_id: CHAIN_WAVE, subscribers_count: 0 },
        { wave_id: FOLLOWED_CHAIN_WAVE, subscribers_count: 1 },
        // Leaving a wave one didn't follow still lowers its count.
        { wave_id: CHAIN_DIRECT_MESSAGE, subscribers_count: -1 },
        // Out of step with its one follow, so a recount would change it.
        { wave_id: SITE_WAVE, subscribers_count: 5 }
      ]
    }
  ],
  () => {
    it("adds each chain wave's creator follow once, and nothing else", async () => {
      await addChainWaveCreatorFollows({ runSql });
      // db-migrate runs it once; a second run still adds nothing.
      await addChainWaveCreatorFollows({ runSql });

      const rows: Record<string, unknown>[] = await sqlExecutor.execute(
        `SELECT subscriber_id, target_id, target_type, target_action, wave_id,
                subscribed_to_all_drops
           FROM ${IDENTITY_SUBSCRIPTIONS_TABLE}
          ORDER BY subscriber_id`
      );
      expect(
        rows.map((row) => ({
          ...row,
          subscribed_to_all_drops: Boolean(row.subscribed_to_all_drops)
        }))
      ).toEqual([
        {
          subscriber_id: 'carol',
          target_id: CHAIN_WAVE,
          target_type: 'WAVE',
          target_action: 'DROP_CREATED',
          wave_id: CHAIN_WAVE,
          subscribed_to_all_drops: false
        },
        {
          subscriber_id: 'dave',
          target_id: FOLLOWED_CHAIN_WAVE,
          target_type: 'WAVE',
          target_action: 'DROP_CREATED',
          wave_id: FOLLOWED_CHAIN_WAVE,
          subscribed_to_all_drops: true
        },
        {
          subscriber_id: 'grace',
          target_id: SITE_WAVE,
          target_type: 'WAVE',
          target_action: 'DROP_CREATED',
          wave_id: SITE_WAVE,
          subscribed_to_all_drops: false
        }
      ]);
    });

    it("sets each chain wave's follower count to match its follows, and leaves other waves as they were", async () => {
      await addChainWaveCreatorFollows({ runSql });
      await addChainWaveCreatorFollows({ runSql });

      const rows: { wave_id: string; subscribers_count: unknown }[] =
        await sqlExecutor.execute(
          `SELECT wave_id, subscribers_count FROM ${WAVE_METRICS_TABLE}`
        );
      const counts = Object.fromEntries(
        rows.map((row) => [row.wave_id, Number(row.subscribers_count)])
      );
      expect(counts).toEqual({
        [CHAIN_WAVE]: 1,
        [FOLLOWED_CHAIN_WAVE]: 1,
        // No follow, so its count is 0, wherever it was.
        [CHAIN_DIRECT_MESSAGE]: 0,
        // A 6529.io wave keeps its count even when its follows disagree.
        [SITE_WAVE]: 5
      });
    });
  }
);
