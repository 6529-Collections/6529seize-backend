import 'reflect-metadata';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { MarketDepthDb } from './market-depth.db';
import { MARKET_DEPTH_EVENT_PURGE_BATCH_SIZE } from './market-depth-retention';
import { MarketDepthEventInput } from './market-depth.types';

const CONTRACT = '0x1234567890abcdef1234567890abcdef12345678';
const CUTOFF = new Date('2026-09-20T00:00:00.000Z');
const EXPIRED_AT = new Date('2026-09-10T00:00:00.000Z');
const KEPT_EVENTS = 3_000;
const APPEND_CHUNK = 1_000;

function event(eventId: string, observedAt: Date): MarketDepthEventInput {
  return {
    event_id: eventId,
    kind: 'order_created',
    source: 'opensea-stream',
    source_evidence: 'stream',
    provider_at: observedAt,
    observed_at: observedAt,
    order_id: null,
    contract: CONTRACT,
    collection_slug: 'project-a',
    token_id: '1',
    maker: null,
    taker: null,
    quantity: '1',
    currency_contract: null,
    currency_symbol: 'ETH',
    currency_decimals: 18,
    price_raw: '1000000000000000000',
    price_decimal: null,
    transaction_hash: null,
    raw: {}
  };
}

async function appendAll(
  db: MarketDepthDb,
  events: MarketDepthEventInput[]
): Promise<void> {
  for (let start = 0; start < events.length; start += APPEND_CHUNK) {
    await db.appendEvents({
      source: 'opensea-stream',
      contract: CONTRACT,
      collection_slug: 'project-a',
      expected_cursor: null,
      expected_watermark: null,
      next_cursor: null,
      provider_watermark: null,
      provider_at: null,
      observed_at: new Date('2026-09-21T00:00:00.000Z'),
      events: events.slice(start, start + APPEND_CHUNK)
    });
  }
}

describeWithSeed('market-depth event purge plan', [] as never[], () => {
  // A full batch of long event ids once exhausted MySQL's range optimizer
  // memory, so the DELETE scanned and locked the contract's whole history
  // and blocked event saves for minutes.
  it('deletes a full retention batch by primary key', async () => {
    const db = new MarketDepthDb(() => sqlExecutor);
    const expired = Array.from(
      { length: MARKET_DEPTH_EVENT_PURGE_BATCH_SIZE },
      (_, i) =>
        event(
          `opensea-stream:expired-event-with-a-provider-length-id-${i}`,
          EXPIRED_AT
        )
    );
    const kept = Array.from({ length: KEPT_EVENTS }, (_, i) =>
      event(
        `opensea-stream:kept-event-with-a-provider-length-id-${i}`,
        new Date(CUTOFF.getTime() + (i + 1) * 60_000)
      )
    );
    await appendAll(db, [...expired, ...kept]);
    await sqlExecutor.execute('ANALYZE TABLE market_depth_events');

    const plans: Record<string, unknown>[] = [];
    const execute = sqlExecutor.execute.bind(sqlExecutor);
    const spy = jest.spyOn(sqlExecutor, 'execute').mockImplementation((async (
      sql: string,
      params?: Record<string, any>,
      options?: Parameters<typeof execute>[2]
    ) => {
      if (/^\s*DELETE\b/i.test(sql)) {
        plans.push(...(await execute(`EXPLAIN ${sql}`, params, options)));
      }
      return execute(sql, params, options);
    }) as typeof execute);
    let deleted: number;
    try {
      ({ deleted } = await db.purgeEventsObservedBefore({
        contract: CONTRACT,
        cutoff: CUTOFF,
        after: null,
        limit: MARKET_DEPTH_EVENT_PURGE_BATCH_SIZE
      }));
    } finally {
      spy.mockRestore();
    }

    expect(deleted).toBe(MARKET_DEPTH_EVENT_PURGE_BATCH_SIZE);
    expect(plans).toEqual([
      expect.objectContaining({
        table: 'market_depth_events',
        type: 'range',
        key: 'PRIMARY',
        rows: MARKET_DEPTH_EVENT_PURGE_BATCH_SIZE
      })
    ]);
    const [{ remaining }] = await sqlExecutor.execute<{ remaining: number }>(
      'SELECT COUNT(*) AS remaining FROM market_depth_events'
    );
    expect(Number(remaining)).toBe(KEPT_EVENTS);
  }, 120_000);
});
