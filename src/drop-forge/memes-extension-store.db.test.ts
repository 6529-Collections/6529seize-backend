import { sqlExecutor } from '@/sql-executor';
import {
  MEMES_CONTRACT,
  SUBSCRIPTIONS_ID_CURSORS_TABLE,
  SIGNED_RECORD_LOG_ENTRIES_TABLE,
  SUBSCRIPTIONS_ID_STATE_TABLE,
  MEMES_OPERATIONS,
  MEMES_HOLDS,
  MEMES_RUNS
} from '@/constants';
import { clearMemesTest, seedMemes } from './memes-extension-db-fixture';
import {
  claimStep,
  readRun,
  confirmStep,
  recordHash
} from './memes-extension-store';
import {
  WRITES_CLOSED_ID,
  closeSubscriptionWrites,
  JOURNAL_BEHIND_ID
} from '@/subscriptions-identity/identity/identity-switch';
import { wallet } from './memes-extension-fixture';
import { finalizeDistribution } from './drop-forge.preparation';
import { id } from 'ethers';
import { dropForgeRepository, launchId } from './drop-forge.repository';
import { testLaunchData } from './drop-forge.test-fixtures';

describe('Extension accounting', () => {
  beforeEach(clearMemesTest);
  afterEach(clearMemesTest);

  it.each([false, true])(
    'holds balances once and serializes competing workers with identity mode %s',
    async (identity) => {
      const { arm, plan, t } = await seedMemes(identity);
      expect(plan.reserved).toBe(106);
      await arm();
      await expect(arm()).rejects.toThrow('already armed');
      await expect(finalizeDistribution(MEMES_CONTRACT, 592)).rejects.toThrow(
        'Distribution is frozen'
      );
      await expect(
        dropForgeRepository.putDraft(
          launchId(1, MEMES_CONTRACT, 592),
          0,
          { ...testLaunchData(), contract: MEMES_CONTRACT, claim_id: 592 },
          {}
        )
      ).rejects.toThrow('Extension release already armed');
      const first = await readRun(592);
      expect(first.plan.reviewId).toEqual(plan.reviewId);
      const batch = first.plan.deliveries[0].batches[0];
      expect(batch.debits[0].key.startsWith('synthetic-identity-')).toBe(
        identity
      );
      const attempts = await Promise.allSettled(
        [1, 2].map(() => claimStep(first, 'initialize', id('initialize')))
      );
      expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        await sqlExecutor.execute('SELECT * FROM ' + MEMES_OPERATIONS)
      ).toHaveLength(1);
      expect(
        await sqlExecutor.execute('SELECT * FROM ' + MEMES_HOLDS)
      ).toHaveLength(105);
      expect(
        await sqlExecutor.execute(
          'SELECT * FROM ' + t.redeemed + ' WHERE token_id=592'
        )
      ).toHaveLength(0);
    }
  );

  it('rolls back the debit on a conflicting redemption, then commits exactly once', async () => {
    const { arm, t } = await seedMemes();
    await arm();
    const first = await readRun(592);
    const batch = first.plan.deliveries[3].batches[0];
    const { key, allocation } = batch.debits[0];
    const step = 'deliver-test';
    const tx = id('transaction');
    const digest = id('call');
    const block = { number: 100, hash: id('block'), time: 1800000000 };
    const balance = async () =>
      (
        await sqlExecutor.execute(
          'SELECT balance FROM ' + t.balances + ' WHERE consolidation_key=:key',
          { key }
        )
      )[0].balance;
    await claimStep(first, step, digest, batch);
    await recordHash(await readRun(592), step, digest, tx);
    const sent = await readRun(592);
    const apply = () => confirmStep(sent, sent.operations[0], block, batch);
    await sqlExecutor.execute(
      'INSERT INTO ' +
        t.redeemed +
        ' (contract,token_id,address,transaction,consolidation_key,value,balance_after) SELECT contract,token_id,airdrop_address,:tx,consolidation_key,0,1 FROM ' +
        t.final +
        ' WHERE id=:allocation',
      { tx, allocation }
    );
    await expect(apply()).rejects.toThrow(/Duplicate entry/);
    expect(await balance()).toBe(1);
    expect((await readRun(592)).operations[0].block_hash).toBeNull();
    expect(
      await sqlExecutor.execute('SELECT allocation FROM ' + MEMES_HOLDS)
    ).toHaveLength(105);
    await sqlExecutor.execute(
      'DELETE FROM ' + t.redeemed + ' WHERE transaction=:tx',
      { tx }
    );
    await apply();
    await expect(apply()).rejects.toThrow('Run changed');
    expect(await balance()).toBe(0.86942);
    expect((await readRun(592)).operations[0].block_hash).toBe(block.hash);
    expect(
      await sqlExecutor.execute('SELECT allocation FROM ' + MEMES_HOLDS)
    ).toHaveLength(104);
  });
  it('rolls back a paid batch when the identity journal refuses a write', async () => {
    const { arm, t } = await seedMemes(true);
    await arm();
    const run = await readRun(592);
    const batch = run.plan.deliveries[3].batches[0];
    const key = batch.debits[0].key;
    const tx = id('identity-payment');
    const digest = id('call');
    await claimStep(run, 'delivery', digest, batch);
    await recordHash(await readRun(592), 'delivery', digest, tx);
    const sent = await readRun(592);
    const apply = () =>
      confirmStep(
        sent,
        sent.operations[0],
        { number: 900, hash: id('block'), time: 1800000000 },
        batch
      );
    const balance = async () =>
      (
        await sqlExecutor.execute(
          'SELECT balance FROM ' + t.balances + ' WHERE identity_key=:key',
          { key }
        )
      )[0].balance;
    const params = { id: JOURNAL_BEHIND_ID };
    await sqlExecutor.execute(
      'INSERT INTO ' +
        SUBSCRIPTIONS_ID_CURSORS_TABLE +
        ' (id,block,updated_at) VALUES (:id,999,1)',
      params
    );
    try {
      await expect(apply()).rejects.toThrow('behind the posted journal');
      expect(await balance()).toBe(1);
      expect(
        await sqlExecutor.execute(
          'SELECT id FROM ' + t.redeemed + ' WHERE transaction=:tx',
          { tx }
        )
      ).toHaveLength(0);
      expect((await readRun(592)).revision).toBe(sent.revision);
    } finally {
      await sqlExecutor.execute(
        'DELETE FROM ' + SUBSCRIPTIONS_ID_CURSORS_TABLE + ' WHERE id=:id',
        params
      );
    }
    await apply();
    expect(await balance()).toBe(0.86942);
    const log = await sqlExecutor.execute<{ entry: string }>(
      'SELECT entry FROM ' +
        SIGNED_RECORD_LOG_ENTRIES_TABLE +
        " WHERE lane='subs' ORDER BY id DESC LIMIT 1"
    );
    const body = JSON.parse(log[0].entry).body;
    expect(body.kind).toBe('redemption');
    expect(body.inputs.charges).toHaveLength(2);
    expect(body.inputs.charges[0]).toMatchObject({
      identity_key: key,
      transaction: tx,
      token_count: 2
    });
  });
  it('refuses to submit against a changed account or switched table', async () => {
    const { arm, t } = await seedMemes(true);
    await arm();
    const run = await readRun(592);
    const batch = run.plan.deliveries[3].batches[0];
    const send = () => claimStep(run, 'deliver-test', id('call'), batch);
    await closeSubscriptionWrites();
    try {
      await expect(send()).rejects.toThrow('Subscription writes paused');
    } finally {
      await sqlExecutor.execute(
        'DELETE FROM ' + SUBSCRIPTIONS_ID_CURSORS_TABLE + ' WHERE id=:id',
        { id: WRITES_CLOSED_ID }
      );
    }
    await sqlExecutor.execute(
      'UPDATE ' + t.final + ' SET identity_key=:other WHERE id=:allocation',
      {
        other: 'synthetic-identity-other',
        allocation: batch.debits[0].allocation
      }
    );
    await expect(send()).rejects.toThrow('Final allocation changed');
    await sqlExecutor.execute(
      'UPDATE ' + SUBSCRIPTIONS_ID_STATE_TABLE + ' SET suspended_at=2'
    );
    await expect(send()).rejects.toThrow('Subscription authority changed');
    expect((await readRun(592)).operations).toHaveLength(0);
  });
  it('rolls back the whole reservation if the actual balance no longer covers the snapshot', async () => {
    const { arm, t } = await seedMemes();
    await sqlExecutor.execute(
      'UPDATE ' + t.balances + ' SET balance=0 WHERE consolidation_key=:key',
      { key: 'synthetic-' + wallet(2000).toLowerCase() }
    );
    await expect(arm()).rejects.toThrow('balance');
    expect(
      await sqlExecutor.execute('SELECT * FROM ' + MEMES_RUNS)
    ).toHaveLength(0);
    expect(
      await sqlExecutor.execute('SELECT * FROM ' + MEMES_HOLDS)
    ).toHaveLength(0);
  });
});
