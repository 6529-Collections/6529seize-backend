import 'reflect-metadata';
import { Logger } from '@/logging';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { MarketDepthDb } from './market-depth.db';
import {
  MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE,
  MARKET_DEPTH_SLOW_WRITE_MESSAGE
} from './market-depth-lock-diagnostics';
import { AppendMarketDepthEventsInput } from './market-depth.types';

const CONTRACT = '0x1234567890abcdef1234567890abcdef12345678';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function page(): AppendMarketDepthEventsInput {
  return {
    source: 'opensea-rest',
    contract: CONTRACT,
    collection_slug: 'project-a',
    expected_cursor: null,
    expected_watermark: null,
    next_cursor: null,
    provider_watermark: null,
    provider_at: null,
    observed_at: new Date('2026-09-10T00:00:01.000Z'),
    events: []
  };
}

async function waitForLockWaits(count: number): Promise<void> {
  // MySQL refreshes innodb_trx only when it was last read over 0.1 s ago.
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const [row] = await sqlExecutor.execute<{ count: number }>(
      `SELECT COUNT(*) AS count FROM information_schema.innodb_trx
        WHERE trx_state = 'LOCK WAIT'`
    );
    if (Number(row.count) >= count) return;
  }
  throw new Error(`expected ${count} market-depth writers to wait`);
}

describeWithSeed('market-depth lock diagnostics', [] as never[], () => {
  it('names the transaction that holds the lock when an event save times out', async () => {
    const db = new MarketDepthDb(() => sqlExecutor);
    const input = page();
    await db.appendEvents(input);
    const warn = jest
      .spyOn(Logger.get('MARKET_DEPTH_LOCKS'), 'warn')
      .mockImplementation(() => undefined);
    const info = jest
      .spyOn(Logger.get('MARKET_DEPTH_LOCKS'), 'info')
      .mockImplementation(() => undefined);
    const locked = deferred();
    const release = deferred();
    let blockerThreadId = 0;
    const blocker = sqlExecutor.executeNativeQueriesInTransaction(
      async (connection) => {
        const [row] = await sqlExecutor.execute<{ id: number }>(
          'SELECT CONNECTION_ID() AS id',
          {},
          { wrappedConnection: connection }
        );
        blockerThreadId = Number(row.id);
        await sqlExecutor.execute(
          `SELECT source FROM market_depth_cursors
            WHERE source=:source AND chain_id='1' AND contract=:contract
              AND collection_slug=:collection_slug FOR UPDATE`,
          { ...input },
          { wrappedConnection: connection }
        );
        locked.resolve();
        await release.promise;
      }
    );
    try {
      await locked.promise;
      // The first save times out while the second still waits, so the
      // first snapshot sees a live wait as well as the holder.
      const first = db.appendEvents(input);
      first.catch(() => undefined);
      await waitForLockWaits(1);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const second = db.appendEvents(input);
      second.catch(() => undefined);
      await waitForLockWaits(2);
      await expect(first).rejects.toMatchObject({
        code: 'ER_LOCK_WAIT_TIMEOUT'
      });
      await expect(second).rejects.toMatchObject({
        code: 'ER_LOCK_WAIT_TIMEOUT'
      });
    } finally {
      release.resolve();
      await blocker;
    }

    const calls = [...warn.mock.calls];
    const infoCalls = [...info.mock.calls];
    warn.mockRestore();
    info.mockRestore();
    // Both blocked saves report themselves as slow writes stuck on the cursor.
    const slow = infoCalls.filter(
      ([message]) => message === MARKET_DEPTH_SLOW_WRITE_MESSAGE
    );
    expect(slow).toHaveLength(2);
    for (const [, logged] of slow) {
      expect(logged).toMatchObject({
        operation: 'append_events',
        outcome: 'error',
        phase: 'cursor'
      });
      expect(logged.phase_ms.cursor).toBeGreaterThanOrEqual(2900);
    }
    const logs = calls.filter(
      ([message]) => message === MARKET_DEPTH_LOCK_DIAGNOSTICS_MESSAGE
    );
    expect(logs).toHaveLength(2);
    // One snapshot per cooldown: the second failure logs without one.
    expect(logs[1][1]).toMatchObject({
      operation: 'append_events',
      mysql_code: 'ER_LOCK_WAIT_TIMEOUT',
      snapshot_skipped: 'cooldown'
    });
    expect(logs[1][1]).not.toHaveProperty('transactions');
    const [, firstLog] = logs[0];
    expect(firstLog).toMatchObject({
      operation: 'append_events',
      contract: CONTRACT,
      collection_slug: 'project-a',
      phase: 'cursor',
      mysql_code: 'ER_LOCK_WAIT_TIMEOUT',
      unavailable: {}
    });
    expect(firstLog.elapsed_ms).toBeGreaterThanOrEqual(2900);
    const holder = firstLog.transactions.find(
      (trx: { thread_id: number }) => trx.thread_id === blockerThreadId
    );
    expect(holder).toMatchObject({
      state: 'RUNNING',
      rows_locked: expect.any(Number),
      query: null,
      last_statement: expect.stringMatching(
        /^SELECT `?source`? FROM `market_depth_cursors` WHERE .* FOR UPDATE$/i
      ),
      last_statement_running: false
    });
    expect(holder.last_statement).not.toContain(CONTRACT);
    expect(firstLog.lock_waits).toContainEqual(
      expect.objectContaining({
        blocking_trx_id: holder.trx_id,
        blocking_thread_id: blockerThreadId,
        table_name: 'market_depth_cursors',
        index_name: 'PRIMARY',
        lock_type: 'RECORD'
      })
    );
    expect(firstLog.locks).toContainEqual(
      expect.objectContaining({
        trx_id: holder.trx_id,
        table_name: 'market_depth_cursors',
        index_name: 'PRIMARY',
        lock_type: 'RECORD',
        lock_status: 'GRANTED'
      })
    );
  }, 20_000);
});
