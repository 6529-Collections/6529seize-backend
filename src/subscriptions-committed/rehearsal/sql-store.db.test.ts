import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { sqlExecutor } from '@/sql-executor';
import { SubscriptionTrial } from '../trial';
import { SqlTrialStore } from './sql-store';

const wallet = '0x' + 'a'.repeat(40);

async function createTrialTables() {
  await sqlExecutor.execute(`
    CREATE TABLE commitment_trial_heads (
      wallet VARBINARY(42) PRIMARY KEY,
      revision VARBINARY(36),
      expires_ms BIGINT
    ) ENGINE=InnoDB`);
  await sqlExecutor.execute(`
    CREATE TABLE commitment_trial_revisions (
      wallet VARBINARY(42) NOT NULL,
      revision VARBINARY(36) NOT NULL,
      document JSON NOT NULL,
      PRIMARY KEY (wallet, revision)
    ) ENGINE=InnoDB`);
}

async function revisions() {
  return sqlExecutor.execute<{ document: string }>(
    'SELECT CAST(document AS CHAR CHARACTER SET utf8mb4) AS document FROM commitment_trial_revisions'
  );
}

function candidate() {
  return { revision: randomUUID(), expiresAtMs: Date.now() + 60_000 };
}

describe('Committed subscriptions on disposable MySQL', () => {
  // These tables exist only in the disposable worker. There are no seed
  // entities or dependencies on other tables to truncate between tests.
  beforeEach(createTrialTables);
  afterEach(async () => {
    await sqlExecutor.execute(
      'DROP TABLE IF EXISTS commitment_trial_revisions, commitment_trial_heads'
    );
  });
  it('charges the exact synthetic total once through retry, restart and reset', async () => {
    const store = new SqlTrialStore(sqlExecutor);
    const api = new SubscriptionTrial(store);
    const selection = { seasons: 4, quantity: 2 } as const;
    const { quote } = await api.preview(wallet, selection);
    const body = {
      ...selection,
      quote_id: quote.quote_id,
      idempotency_key: randomUUID(),
      accept_terms: true
    };
    const [receipt, ...retries] = await Promise.all(
      Array.from({ length: 8 }, () => api.confirm(wallet, body))
    );
    for (const replay of retries) expect(replay).toEqual(receipt);
    const bill =
      BigInt(quote.price_wei) *
      BigInt(quote.card_count) *
      BigInt(selection.quantity);
    expect(receipt.quote.total_wei).toBe(bill.toString());
    expect(receipt.remaining_wei).toBe(
      (BigInt('50000000000000000000') - bill).toString()
    );
    const restarted = new SubscriptionTrial(new SqlTrialStore(sqlExecutor));
    expect(await restarted.confirm(wallet, body)).toEqual(receipt);
    await expect(
      restarted.confirm(wallet, { ...body, idempotency_key: randomUUID() })
    ).rejects.toThrow();
    expect(await revisions()).toHaveLength(2);
    await restarted.reset(wallet, receipt.id);
    await expect(api.confirm(wallet, body)).rejects.toThrow();
    expect(await revisions()).toHaveLength(3);
    expect((await api.preview(wallet, selection)).available_wei).toBe(
      '50000000000000000000'
    );
  });

  it('rejects a real or misdirected receipt without storing a debit', async () => {
    const store = new SqlTrialStore(sqlExecutor);
    const trial = new SubscriptionTrial(store);
    const selection = { seasons: 1, quantity: 1 } as const;
    const { quote } = await trial.preview(wallet, selection);
    const receipt = await trial.confirm(wallet, {
      ...selection,
      quote_id: quote.quote_id,
      idempotency_key: randomUUID(),
      accept_terms: true
    });
    const other = '0x' + 'b'.repeat(40);
    const next = { ...candidate(), commitment: receipt };
    await expect(
      store.compareAndSet(other, null, next, next.expiresAtMs)
    ).rejects.toThrow('Invalid trial state');
    const real = {
      ...next,
      commitment: { ...receipt, wallet: other, simulation: false }
    };
    await expect(
      store.compareAndSet(other, null, real, next.expiresAtMs)
    ).rejects.toThrow('Invalid trial state');
    expect(await store.get(other)).toBeNull();
    expect(await revisions()).toHaveLength(2);
  });

  it('checks the quote deadline after waiting for the wallet lock', async () => {
    const store = new SqlTrialStore(sqlExecutor);
    const current = candidate();
    await store.compareAndSet(wallet, null, current, current.expiresAtMs);
    const pending = await sqlExecutor.executeNativeQueriesInTransaction(
      async (wrappedConnection) => {
        const opts = { wrappedConnection };
        await sqlExecutor.execute(
          'SELECT wallet FROM commitment_trial_heads WHERE wallet = :wallet FOR UPDATE',
          { wallet },
          opts
        );
        const until = Date.now() + 1500;
        const result = store.compareAndSet(
          wallet,
          current.revision,
          candidate(),
          until
        );
        result.catch(() => undefined);
        // Prove that the request reached MySQL before expiry. Poll only
        // for waits on this worker's head, ignoring unrelated transactions.
        while (Date.now() < until) {
          const waiting = await sqlExecutor.oneOrNull(
            `SELECT 1 FROM performance_schema.data_locks
              WHERE OBJECT_SCHEMA = DATABASE()
                AND OBJECT_NAME = 'commitment_trial_heads'
                AND LOCK_STATUS = 'WAITING' LIMIT 1`,
            {},
            opts
          );
          if (waiting) {
            await new Promise((resolve) =>
              setTimeout(resolve, until - Date.now() + 100)
            );
            return { result };
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(
          'Writer did not wait for the wallet lock before expiry'
        );
      }
    );
    expect(await pending.result).toBe(false);
    expect(await store.get(wallet)).toEqual(current);
    expect(await revisions()).toHaveLength(1);
  });

  it('serializes concurrent initial writes and concurrent resets', async () => {
    const store = new SqlTrialStore(sqlExecutor);
    const states = Array.from({ length: 12 }, candidate);
    const insert = await Promise.all(
      states.map((s) => store.compareAndSet(wallet, null, s, s.expiresAtMs))
    );
    expect(insert.filter(Boolean)).toHaveLength(1);
    const first = states[insert.indexOf(true)];
    expect(await store.get(wallet)).toEqual(first);
    const reset = await Promise.all(
      states.map(() =>
        store.compareAndSet(
          wallet,
          first.revision,
          candidate(),
          first.expiresAtMs
        )
      )
    );
    expect(reset.filter(Boolean)).toHaveLength(1);
    expect(await revisions()).toHaveLength(2);
  });

  it('rolls back the head update if the revision insert fails', async () => {
    const store = new SqlTrialStore(sqlExecutor);
    const first = candidate();
    const second = candidate();
    await store.compareAndSet(wallet, null, first, first.expiresAtMs);
    await store.compareAndSet(
      wallet,
      first.revision,
      second,
      second.expiresAtMs
    );
    await expect(
      store.compareAndSet(wallet, second.revision, first, first.expiresAtMs)
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    expect(await store.get(wallet)).toEqual(second);
    expect(await revisions()).toHaveLength(2);
  });

  it('retains expired receipts, ignores expired heads and rejects stale revisions', async () => {
    const store = new SqlTrialStore(sqlExecutor);
    const first = candidate();
    const second = candidate();
    expect(await store.compareAndSet(wallet, null, first, 0)).toBe(false);
    expect(
      await store.compareAndSet(
        wallet,
        null,
        { ...first, expiresAtMs: 0 },
        first.expiresAtMs
      )
    ).toBe(false);
    expect(
      await store.compareAndSet(wallet, null, first, first.expiresAtMs)
    ).toBe(true);
    await sqlExecutor.execute(
      'UPDATE commitment_trial_heads SET expires_ms = 0 WHERE wallet = :wallet',
      { wallet }
    );
    expect(await store.get(wallet)).toBeNull();
    expect(
      await store.compareAndSet(
        wallet,
        first.revision,
        second,
        second.expiresAtMs
      )
    ).toBe(false);
    expect(
      await store.compareAndSet(wallet, null, second, second.expiresAtMs)
    ).toBe(true);
    expect((await revisions()).map((r) => JSON.parse(r.document))).toEqual(
      expect.arrayContaining([first, second])
    );
  });
});
