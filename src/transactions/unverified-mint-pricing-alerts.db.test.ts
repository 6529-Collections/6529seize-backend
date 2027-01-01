import { UNVERIFIED_MINT_PRICING_ALERTS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { TransactionsDiscoveryDb } from './transactions.discovery.db';

const scope = { chainId: 1, contract: '0x' + '11'.repeat(20) };
const BLOCK = 26542872;
const B = '0x' + 'bb'.repeat(32);
const C = '0x' + 'cc'.repeat(32);

describe('durable unverified mint pricing alerts', () => {
  const db = new TransactionsDiscoveryDb(() => sqlExecutor);
  const mint = (tx_hash: string, block = BLOCK) => ({
    block,
    tx_hash,
    row_count: 2,
    trace_categories: 'TIMEOUT'
  });
  const enqueue = (...mints: ReturnType<typeof mint>[]) =>
    sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      db.recordMintPricingAlerts(
        { ...scope, mints, resolvedHashes: [] },
        { connection }
      )
    );
  const claim = (dropId: string, now = 1000) =>
    sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      db.claimUnverifiedMintPricingAlerts(scope, BLOCK, now, dropId, {
        connection
      })
    );

  beforeEach(async () => {
    await sqlExecutor.execute(
      `DELETE FROM ${UNVERIFIED_MINT_PRICING_ALERTS_TABLE} WHERE contract = :contract`,
      { contract: scope.contract }
    );
  });

  it('rolls back a pending item with the transaction that queues it', async () => {
    await expect(
      sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
        await db.recordMintPricingAlerts(
          { ...scope, mints: [mint(B)], resolvedHashes: [] },
          { connection }
        );
        throw new Error('mint save failed');
      })
    ).rejects.toThrow('mint save failed');
    expect(await db.pendingMintPricingAlertBlocks(scope, 1000)).toEqual([]);
  });

  it('retries a rolled-back alert after its delay and keeps its receipt across scans', async () => {
    await enqueue(mint(B), mint(C, BLOCK + 1));
    expect(await db.pendingMintPricingAlertBlocks(scope, 1000)).toEqual([
      BLOCK,
      BLOCK + 1
    ]);
    await expect(
      sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
        expect(
          await db.claimUnverifiedMintPricingAlerts(
            scope,
            BLOCK,
            1000,
            'failed-drop',
            { connection }
          )
        ).toEqual([mint(B)]);
        throw new Error('notification insert failed');
      })
    ).rejects.toThrow('notification insert failed');

    await db.deferMintPricingAlertBlock(scope, BLOCK, 1000, 2000);
    await enqueue(mint(B));
    expect(await db.pendingMintPricingAlertBlocks(scope, 1999)).toEqual([
      BLOCK + 1
    ]);
    expect(await claim('early-drop', 1999)).toEqual([]);
    expect(await claim('retry-drop', 2000)).toEqual([mint(B)]);
    await enqueue(mint(B));
    expect(await claim('replay-drop', 2001)).toEqual([]);
    expect(await db.pendingMintPricingAlertBlocks(scope, 2001)).toEqual([
      BLOCK + 1
    ]);
  });

  it('cancels a pending alert when a later scan resolves it and retains posted receipts', async () => {
    await enqueue(mint(B), mint(C, BLOCK + 1));
    expect(await claim('posted-drop')).toEqual([mint(B)]);
    await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      db.recordMintPricingAlerts(
        { ...scope, mints: [], resolvedHashes: [B, C] },
        { connection }
      )
    );
    expect(await db.pendingMintPricingAlertBlocks(scope, 1000)).toEqual([]);
    await enqueue(mint(B));
    expect(await claim('replayed-drop')).toEqual([]);
  });

  it('refreshes pending metadata after a reorg without resetting backoff or changing its receipt', async () => {
    await enqueue(mint(B));
    await db.deferMintPricingAlertBlock(scope, BLOCK, 1000, 2000);
    const moved = {
      ...mint(B, BLOCK + 1),
      row_count: 7,
      trace_categories: 'NETWORK_ERROR'
    };
    await enqueue(moved);
    expect(await db.pendingMintPricingAlertBlocks(scope, 1999)).toEqual([]);
    expect(await db.pendingMintPricingAlertBlocks(scope, 2000)).toEqual([
      BLOCK + 1
    ]);
    expect(
      await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        db.claimUnverifiedMintPricingAlerts(
          scope,
          BLOCK + 1,
          2000,
          'posted-drop',
          { connection }
        )
      )
    ).toEqual([moved]);

    await enqueue(mint(B, BLOCK + 2));
    expect(await db.pendingMintPricingAlertBlocks(scope, 2001)).toEqual([]);
    const [receipt] = await sqlExecutor.execute(
      `SELECT block, row_count, trace_categories, drop_id FROM ${UNVERIFIED_MINT_PRICING_ALERTS_TABLE}
       WHERE chain_id = :chainId AND contract = :contract AND tx_hash = :hash`,
      { ...scope, hash: B }
    );
    expect(receipt).toEqual({
      block: moved.block,
      row_count: moved.row_count,
      trace_categories: moved.trace_categories,
      drop_id: 'posted-drop'
    });
  });

  it('clears pending alerts at both ends of a large resolved hash list', async () => {
    const hashes = Array.from(
      { length: 301 },
      (_, index) => `0x${index.toString(16).padStart(64, '0')}`
    );
    await enqueue(mint(hashes[0]), mint(hashes[300], BLOCK + 1));
    await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      db.recordMintPricingAlerts(
        { ...scope, mints: [], resolvedHashes: hashes },
        { connection }
      )
    );
    expect(await db.pendingMintPricingAlertBlocks(scope, 1000)).toEqual([]);
  });

  it('grants the same pending hash to only one concurrent transaction', async () => {
    await enqueue(mint(B));
    const racingClaims = await Promise.all([
      claim('live-drop'),
      claim('finalized-drop')
    ]);
    expect(racingClaims.flat()).toEqual([mint(B)]);
  });
});
