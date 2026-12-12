import 'reflect-metadata';
import { IDENTITY_SUBSCRIPTIONS_TABLE } from '@/constants';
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
        }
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
        }
      ]);
    });
  }
);
