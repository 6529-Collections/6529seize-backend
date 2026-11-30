import { Logger } from '../logging';
import { ExternalCollectionSaleDetector } from './external-collection-sale-detector';
import { ExternalCollectionLiveTailService } from './external-collection-live-tailing.service';
import { ExternalIndexerRpc } from './external-indexer-rpc';
import { ExternalIndexingRepository } from './external-indexing.repository';
import {
  LiveTailWindows,
  MIN_LIVE_TAIL_RANGE,
  RETRY_BASE_MS
} from './live-tail-windows';

const CONTRACT = '0x00000000000000000000000000000000000000c1';
const PARTITION = `1:${CONTRACT}`;
const HEAD = 1_000;
const SAFE_TARGET = 100_000;

function rangeRefusal() {
  return Object.assign(
    new Error(
      'Log response size exceeded (url="https://rpc.example.invalid/v2/secret-key")'
    ),
    { code: 'UNKNOWN_ERROR' }
  );
}

function setup() {
  let now = 1_700_000_000_000;
  const head = { block: HEAD };
  const advanced: number[] = [];
  const repo = {
    findLiveTailingCollections: jest.fn(async () => [
      {
        partition: PARTITION,
        chain: 1,
        contract: CONTRACT,
        safe_head_block: head.block,
        last_indexed_block: head.block
      }
    ]),
    refreshLagMetrics: jest.fn(),
    advanceHeadsIfNotSnapshotting: jest.fn(
      async ({ to_block }: { to_block: number }) => {
        advanced.push(to_block);
        head.block = to_block;
        return true;
      }
    ),
    upsertTransfers: jest.fn(),
    upsertOwnersHistory: jest.fn(),
    upsertOwners: jest.fn()
  };
  const getLogs = jest.fn();
  const rpc = {
    provider: {
      getBlockNumber: jest.fn(async () => SAFE_TARGET + 20),
      getBlock: jest.fn(async () => ({ timestamp: 1_700_000_000 })),
      getLogs
    }
  };
  const service = new ExternalCollectionLiveTailService(
    repo as unknown as ExternalIndexingRepository,
    rpc as unknown as ExternalIndexerRpc,
    {
      isSale: jest.fn().mockResolvedValue(false)
    } as unknown as ExternalCollectionSaleDetector,
    new LiveTailWindows(() => now)
  );
  /** The [from, to] windows getLogs was asked for. */
  const windows = () =>
    getLogs.mock.calls.map(([q]: [{ fromBlock: number; toBlock: number }]) => [
      q.fromBlock,
      q.toBlock
    ]);
  return {
    service,
    repo,
    getLogs,
    windows,
    advanced,
    advance: (ms: number) => {
      now += ms;
    }
  };
}

describe('ExternalCollectionLiveTailService live tail windows', () => {
  const env = { ...process.env };
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    process.env.NFT_INDEXER_REORG_DEPTH_BLOCKS = '20';
    process.env.NFT_INDEXER_LIVE_TAIL_RANGE = '2000';
    warn = jest.spyOn(Logger.prototype, 'warn');
    error = jest.spyOn(Logger.prototype, 'error');
  });

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  function logged(): string {
    return JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
  }

  it('halves a refused window until the provider answers, and keeps that range', async () => {
    const { service, getLogs, windows, advanced } = setup();
    getLogs
      .mockRejectedValueOnce(rangeRefusal())
      .mockRejectedValueOnce(rangeRefusal())
      .mockResolvedValue([]);

    await service.liveTailCycle();
    await service.liveTailCycle();

    expect(windows()).toEqual([
      [HEAD + 1, HEAD + 2000],
      [HEAD + 1, HEAD + 1000],
      [HEAD + 1, HEAD + 500],
      [HEAD + 501, HEAD + 1000]
    ]);
    expect(advanced).toEqual([HEAD + 500, HEAD + 1000]);
    expect(service.stuckPartitions()).toEqual([]);
    expect(logged()).not.toMatch(/secret-key|https?:/);
  });

  it('keeps a halved range when a later, smaller window fails otherwise', async () => {
    const { service, getLogs, windows, advance } = setup();
    getLogs
      .mockRejectedValueOnce(rangeRefusal())
      .mockRejectedValueOnce(
        Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
      )
      .mockResolvedValue([]);

    await service.liveTailCycle();
    advance(RETRY_BASE_MS);
    await service.liveTailCycle();

    expect(windows()).toEqual([
      [HEAD + 1, HEAD + 2000],
      [HEAD + 1, HEAD + 1000],
      // After the backoff: the halved window, not the refused 2,000 again.
      [HEAD + 1, HEAD + 1000]
    ]);
  });

  it('keeps a halved range when storing the events of that window fails', async () => {
    const { service, getLogs, windows, advance } = setup();
    const transferTopic =
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const word = (n: number) => '0x' + n.toString(16).padStart(64, '0');
    getLogs.mockRejectedValueOnce(rangeRefusal()).mockResolvedValueOnce([
      {
        topics: [transferTopic, word(1), word(2), word(3)],
        data: '0x',
        blockNumber: HEAD + 10,
        index: 0,
        transactionHash: '0x' + 'f'.repeat(64)
      }
    ]);
    getLogs.mockResolvedValue([]);
    // The block timestamp lookup fails while the events are stored.
    const { getBlock } = (
      service as unknown as {
        rpc: { provider: { getBlock: jest.Mock } };
      }
    ).rpc.provider;
    getBlock.mockRejectedValueOnce(
      Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
    );

    await service.liveTailCycle();
    advance(RETRY_BASE_MS);
    await service.liveTailCycle();

    expect(windows()).toEqual([
      [HEAD + 1, HEAD + 2000],
      [HEAD + 1, HEAD + 1000],
      [HEAD + 1, HEAD + 1000]
    ]);
  });

  it('stores the transfer, history and owner rows of each event', async () => {
    const { service, repo, getLogs, advanced } = setup();
    const transferTopic =
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const word = (n: number) => '0x' + n.toString(16).padStart(64, '0');
    getLogs.mockResolvedValueOnce([
      {
        topics: [transferTopic, word(0xa1), word(0xb2), word(3)],
        data: '0x',
        blockNumber: HEAD + 10,
        index: 4,
        transactionHash: '0x' + 'f'.repeat(64)
      }
    ]);

    await service.liveTailCycle();

    const from = '0x' + 'a1'.padStart(40, '0');
    const to = '0x' + 'b2'.padStart(40, '0');
    expect(repo.upsertTransfers.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        partition: PARTITION,
        block_number: HEAD + 10,
        log_index: 4,
        chain: 1,
        contract: CONTRACT,
        token_id: 3,
        from,
        to,
        is_monetary_sale: 0
      })
    ]);
    expect(repo.upsertOwnersHistory.mock.calls[0][0]).toEqual([
      expect.objectContaining({ token_id: '3', owner: to, acquired_as_sale: 0 })
    ]);
    expect(repo.upsertOwners.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        token_id: '3',
        owner: to,
        free_transfers_since_epoch: 1,
        sale_epoch_start_block: HEAD + 10
      })
    ]);
    expect(advanced).toEqual([HEAD + 2000]);
  });

  it('moves a backing-off partition to the back of the order without asking for logs', async () => {
    const { service, repo, getLogs } = setup();
    getLogs.mockRejectedValue(
      Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
    );

    await service.liveTailCycle();
    repo.refreshLagMetrics.mockClear();
    await service.liveTailCycle();

    expect(getLogs).toHaveBeenCalledTimes(1);
    expect(repo.refreshLagMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        partition: PARTITION,
        lag_blocks: SAFE_TARGET - HEAD
      }),
      expect.anything()
    );
  });

  it('counts a failed head advance once per attempt, so the partition can become stuck', async () => {
    const { service, repo, getLogs, advance } = setup();
    getLogs.mockResolvedValue([]);
    repo.advanceHeadsIfNotSnapshotting.mockRejectedValue(
      Object.assign(new Error('lock wait'), { code: 'ER_LOCK_WAIT_TIMEOUT' })
    );

    let delay = RETRY_BASE_MS;
    for (let i = 0; i < 3; i++) {
      await service.liveTailCycle();
      advance(delay);
      delay *= 2;
    }

    expect(service.stuckPartitions()).toEqual([
      expect.objectContaining({
        partition: PARTITION,
        failures: 3,
        category: 'ER_LOCK_WAIT_TIMEOUT'
      })
    ]);
  });

  it('backs off when even the smallest window is refused', async () => {
    const { service, getLogs, windows, advance } = setup();
    getLogs.mockRejectedValue(rangeRefusal());

    await service.liveTailCycle();
    const calls = windows().length;
    expect(windows().at(-1)).toEqual([HEAD + 1, HEAD + MIN_LIVE_TAIL_RANGE]);

    // The next minute's cycle waits; the one after tries the smallest window.
    advance(RETRY_BASE_MS - 1);
    await service.liveTailCycle();
    expect(windows()).toHaveLength(calls);
    advance(1);
    await service.liveTailCycle();
    expect(windows().slice(calls)).toEqual([
      [HEAD + 1, HEAD + MIN_LIVE_TAIL_RANGE]
    ]);
  });

  it('retries any other failure with the same window, backing off, and reports the partition stuck', async () => {
    const { service, getLogs, windows, advance, advanced } = setup();
    getLogs.mockRejectedValue(
      Object.assign(new Error('https://rpc.example.invalid/v2/secret-key'), {
        code: 'TIMEOUT'
      })
    );

    let delay = RETRY_BASE_MS;
    for (let i = 0; i < 3; i++) {
      await service.liveTailCycle();
      advance(delay);
      delay *= 2;
    }

    expect(windows()).toEqual([
      [HEAD + 1, HEAD + 2000],
      [HEAD + 1, HEAD + 2000],
      [HEAD + 1, HEAD + 2000]
    ]);
    // Heads stay where they were; lag metrics keep being written.
    expect(new Set(advanced)).toEqual(new Set([HEAD]));
    expect(service.stuckPartitions()).toEqual([
      expect.objectContaining({
        partition: PARTITION,
        failures: 3,
        category: 'TIMEOUT'
      })
    ]);
    expect(warn).toHaveBeenCalledWith(
      '[LIVE TAIL PARTITION STUCK]',
      expect.objectContaining({
        event: 'external_live_tail_partition_stuck',
        partition: PARTITION,
        failures: 3,
        category: 'TIMEOUT'
      })
    );
    expect(logged()).not.toMatch(/secret-key|https?:/);

    // The provider is back: the partition moves on and is no longer stuck.
    getLogs.mockResolvedValue([]);
    advance(delay);
    await service.liveTailCycle();
    expect(advanced.at(-1)).toBe(HEAD + 2000);
    expect(service.stuckPartitions()).toEqual([]);
  });
});
