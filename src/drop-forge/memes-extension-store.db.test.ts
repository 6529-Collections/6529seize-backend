import { sqlExecutor } from '@/sql-executor';
import {
  MEMES_CONTRACT,
  SUBSCRIPTION_COVERAGE_REFRESH_REQUESTS_TABLE,
  SUBSCRIPTIONS_ID_CURSORS_TABLE,
  SIGNED_RECORD_LOG_ENTRIES_TABLE,
  SUBSCRIPTIONS_ID_STATE_TABLE,
  MEMES_OPERATIONS,
  MEMES_HOLDS,
  MEMES_RUNS
} from '@/constants';
import { describeWithSeed } from '@/tests/_setup/seed';
import { chainDaySeed } from '@/tests/fixtures/chain-tdh.fixture';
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
import { id, Provider } from 'ethers';
import { MemesExtensionWorker } from './memes-extension-worker';
import { dropForgeRepository, launchId } from './drop-forge.repository';
import { testLaunchData } from './drop-forge.test-fixtures';

describeWithSeed('Extension accounting', chainDaySeed, () => {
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

  it('never resubmits an ambiguous action or confirms a different block', async () => {
    const { arm } = await seedMemes();
    await arm();
    const first = await readRun(592);
    const { target, data, value } = first.plan.initialize;
    const digest = id(JSON.stringify([target, data, '0']));
    const hash = id('original');
    const canonical = id('canonical');
    const getTransaction = jest.fn().mockResolvedValue({
      from: first.snapshot.payer,
      chainId: BigInt(1),
      to: target,
      data,
      value,
      blockHash: canonical
    });
    const getTransactionReceipt = jest.fn().mockResolvedValue(null);
    const rpc = {
      getNetwork: async () => ({ chainId: BigInt(1) }),
      getTransaction,
      getTransactionReceipt,
      getBlock: async () => ({
        number: 100,
        hash: canonical,
        timestamp: 1800000000
      })
    } as unknown as Provider;
    const submit = jest.fn();
    const worker = new MemesExtensionWorker(rpc, submit);
    await claimStep(first, 'initialize', digest);
    expect(await worker.tick(592)).toEqual({
      state: 'RECOVERY',
      step: 'initialize'
    });
    getTransaction.mockResolvedValueOnce({
      from: first.snapshot.payer,
      chainId: BigInt(1),
      to: target,
      data,
      value: BigInt(1)
    });
    await expect(worker.recover(592, id('different'))).rejects.toThrow(
      'Recovery transaction differs'
    );
    await worker.recover(592, hash);
    expect(await worker.tick(592)).toEqual({
      state: 'RECEIPT',
      step: 'initialize'
    });
    getTransactionReceipt.mockResolvedValueOnce({
      status: 1,
      blockHash: id('orphan'),
      blockNumber: 100
    });
    await expect(worker.tick(592)).rejects.toThrow('reorganized');
    expect((await readRun(592)).operations[0].block_hash).toBeNull();
    getTransactionReceipt.mockResolvedValueOnce({
      status: 1,
      blockHash: canonical,
      blockNumber: 100
    });
    expect(await worker.tick(592)).toEqual({
      state: 'CONFIRMED',
      step: 'initialize'
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it('honors the paid batch when an outside debit leaves a future hold unfunded', async () => {
    const { arm, t } = await seedMemes();
    await arm();
    const first = await readRun(592);
    const batch = first.plan.deliveries[3].batches[0];
    const { key, allocation } = batch.debits[0];
    const digest = id('call');
    const tx = id('paid');
    await sqlExecutor.execute(
      'INSERT INTO ' +
        MEMES_HOLDS +
        ' (token,allocation,account,wei) SELECT 593,allocation,account,wei FROM ' +
        MEMES_HOLDS +
        ' WHERE allocation=:allocation',
      { allocation }
    );
    const setBalance = (balance: number) =>
      sqlExecutor.execute(
        'UPDATE ' +
          t.balances +
          ' SET balance=:balance WHERE consolidation_key=:key',
        { key, balance }
      );
    await setBalance(0.2);
    await expect(claimStep(first, 'delivery', digest, batch)).rejects.toThrow(
      'Insufficient unreserved balance'
    );
    await setBalance(1);
    await claimStep(first, 'delivery', digest, batch);
    await recordHash(await readRun(592), 'delivery', digest, tx);
    const sent = await readRun(592);
    const apply = () =>
      confirmStep(
        sent,
        sent.operations[0],
        { number: 900, hash: id('block'), time: 1800000000 },
        batch
      );
    await setBalance(0.1);
    await expect(apply()).rejects.toThrow('Negative subscription balance');
    await setBalance(0.2);
    await apply();
    const [row] = await sqlExecutor.execute(
      'SELECT balance FROM ' + t.balances + ' WHERE consolidation_key=:key',
      { key }
    );
    expect(row.balance).toBe(0.06942);
    expect(
      await sqlExecutor.execute(
        'SELECT token FROM ' + MEMES_HOLDS + ' WHERE allocation=:allocation',
        { allocation }
      )
    ).toEqual([{ token: 593 }]);
    expect(
      await sqlExecutor.execute(
        'SELECT reason FROM ' +
          SUBSCRIPTION_COVERAGE_REFRESH_REQUESTS_TABLE +
          ' WHERE consolidation_key=:key',
        { key }
      )
    ).toEqual([{ reason: 'MEMES_DELIVERY' }]);
  });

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
