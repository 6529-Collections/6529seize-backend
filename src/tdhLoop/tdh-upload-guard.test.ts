import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ConsolidatedTDH, TDH } from '../entities/ITDH';
import { SqlExecutor } from '../sql-executor';

jest.mock('../db', () => ({
  fetchAllConsolidatedTdh: jest.fn(),
  fetchAllTDH: jest.fn(),
  fetchLatestTDHBDate: jest.fn()
}));
jest.mock('../priority-alerts.context', () => ({
  sendPriorityAlert: jest.fn()
}));
jest.mock('./tdh_upload', () => ({ uploadTDH: jest.fn() }));

import {
  TdhUploadGuard,
  TdhUploadGuardDb,
  TdhUploadGuardStore,
  TdhUploadKind
} from './tdh-upload-guard';
import { TdhUploadMarkers } from './tdh-upload-markers';
import { UploadTdhOptions } from './tdh_upload';

const BLOCK = 23_900_000;
const BLOCK_TIMESTAMP = new Date('2026-11-29T23:59:59.000Z');
const WALLETS = [{ wallet: '0x00000000000000000000000000000000000000a1' }];
const CONSOLIDATED = [
  { consolidation_key: '0x00000000000000000000000000000000000000a1' }
];

/** tdh_blocks, the two upload tables and the stored TDH rows, in memory. */
class FakeStore implements TdhUploadGuardStore {
  latest: { block: number; timestamp: Date } | null = {
    block: BLOCK,
    timestamp: BLOCK_TIMESTAMP
  };
  lastFull: number | null = BLOCK;
  readonly rows: Record<TdhUploadKind, Set<number>> = {
    wallets: new Set(),
    consolidated: new Set()
  };
  walletRowsStored: unknown[] = WALLETS;
  consolidatedRowsStored: unknown[] = CONSOLIDATED;
  consolidatedCount: number | null = null;
  /** Runs while the consolidated rows are read. */
  duringConsolidatedRead: () => void = () => undefined;

  async latestBlock() {
    return this.latest;
  }
  async lastFullWriteBlock() {
    return this.lastFull;
  }
  async uploadedKinds(block: number) {
    return new Set(
      (['wallets', 'consolidated'] as const).filter((kind) =>
        this.rows[kind].has(block)
      )
    );
  }
  async walletRows() {
    return this.walletRowsStored as TDH[];
  }
  async consolidatedRows() {
    const rows = this.consolidatedRowsStored as ConsolidatedTDH[];
    this.duringConsolidatedRead();
    return rows;
  }
  async consolidatedRowCount() {
    return this.consolidatedCount ?? this.consolidatedRowsStored.length;
  }
}

/** The S3 markers, in memory. */
class FakeMarkers implements TdhUploadMarkers {
  readonly held = new Set<string>();
  readonly urls = new Map<string, string>();
  unavailable = false;

  private key(kind: TdhUploadKind, block: number) {
    return `${kind}@${block}`;
  }
  describe(kind: TdhUploadKind, block: number) {
    return `tdh-upload-markers/${kind}/${block}.json`;
  }
  async exists(kind: TdhUploadKind, block: number) {
    if (this.unavailable) throw new Error('S3 unavailable');
    return this.held.has(this.key(kind, block));
  }
  async claim(kind: TdhUploadKind, block: number) {
    if (this.unavailable) throw new Error('S3 unavailable');
    if (this.held.has(this.key(kind, block))) return false;
    this.held.add(this.key(kind, block));
    return true;
  }
  async complete(kind: TdhUploadKind, block: number, url: string) {
    this.urls.set(this.key(kind, block), url);
  }
}

/**
 * How an upload ends: 'before' fails before the paid call (balances, CSV,
 * key: no marker); 'unposted' fails after the marker, before Arweave takes
 * it; 'crash' dies after Arweave took (and was paid for) the upload, before
 * its row is written.
 */
type Failure = 'before' | 'unposted' | 'crash';

function setup() {
  const store = new FakeStore();
  const markers = new FakeMarkers();
  /** Arweave uploads accepted (paid for), per kind and block. */
  const accepted: Record<TdhUploadKind, number[]> = {
    wallets: [],
    consolidated: []
  };
  const failures = new Map<TdhUploadKind, Failure>();
  /** Calls made although the export already had its row. */
  const repeated: string[] = [];
  // Like uploadTDH: the hook runs right before the paid call, and the row is
  // written once the upload succeeded.
  const uploader = jest.fn(
    async (
      block: number,
      _ts: Date,
      _rows: unknown[],
      isConsolidation: boolean,
      _useOwnerBalances: boolean,
      options: UploadTdhOptions = {}
    ) => {
      const kind: TdhUploadKind = isConsolidation ? 'consolidated' : 'wallets';
      if (store.rows[kind].has(block)) repeated.push(`${kind}@${block}`);
      const failure = failures.get(kind);
      failures.delete(kind);
      if (failure === 'before') throw new Error(`${kind} balances failed`);
      await options.beforePaidUpload?.();
      if (failure === 'unposted') throw new Error(`${kind} gateway down`);
      accepted[kind].push(block);
      if (failure === 'crash') throw new Error(`${kind} run died`);
      store.rows[kind].add(block);
      return `https://example.invalid/${kind}`;
    }
  );
  const alert = jest.fn().mockResolvedValue(undefined);
  const guard = new TdhUploadGuard(store, markers, uploader, alert);
  return {
    store,
    markers,
    accepted,
    failures,
    repeated,
    uploader,
    alert,
    guard
  };
}

const computed = (guard: TdhUploadGuard, block = BLOCK) =>
  guard.uploadComputed(
    block,
    BLOCK_TIMESTAMP,
    WALLETS as unknown as TDH[],
    CONSOLIDATED as unknown as ConsolidatedTDH[]
  );

const manualCheck = (kind: TdhUploadKind, block = BLOCK) =>
  expect.objectContaining({
    message: expect.stringContaining(
      `TDH ${kind} export of block ${block} was started but has no upload row`
    )
  });

describe('TdhUploadGuard', () => {
  it('uploads each missing export of the newest full block once, from its stored rows', async () => {
    const { guard, uploader, accepted, markers } = setup();

    await guard.uploadMissingForLatestBlock();

    expect(uploader).toHaveBeenCalledTimes(2);
    expect(uploader).toHaveBeenNthCalledWith(
      1,
      BLOCK,
      BLOCK_TIMESTAMP,
      WALLETS,
      false,
      true,
      expect.objectContaining({ beforePaidUpload: expect.any(Function) })
    );
    expect(uploader).toHaveBeenNthCalledWith(
      2,
      BLOCK,
      BLOCK_TIMESTAMP,
      CONSOLIDATED,
      true,
      true,
      expect.objectContaining({ beforePaidUpload: expect.any(Function) })
    );
    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    // The normal path leaves each marker with its upload's URL.
    expect(markers.urls).toEqual(
      new Map([
        [`wallets@${BLOCK}`, 'https://example.invalid/wallets'],
        [`consolidated@${BLOCK}`, 'https://example.invalid/consolidated']
      ])
    );
  });

  it('never uploads an export whose row is present, at the start or after a compute', async () => {
    const { guard, store, uploader } = setup();
    store.rows.wallets.add(BLOCK);
    store.rows.consolidated.add(BLOCK);

    await guard.uploadMissingForLatestBlock();
    await computed(guard);

    expect(uploader).not.toHaveBeenCalled();
  });

  it('retries an export whose run failed before the paid call', async () => {
    const { guard, failures, accepted, alert } = setup();
    failures.set('consolidated', 'before');

    await expect(computed(guard)).rejects.toThrow(
      'consolidated balances failed'
    );
    await guard.uploadMissingForLatestBlock();
    await computed(guard);

    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    expect(alert).not.toHaveBeenCalled();
  });

  it('never pays twice when a run dies after the upload and before its row', async () => {
    const { guard, failures, accepted, alert, uploader } = setup();
    failures.set('consolidated', 'crash');

    await expect(computed(guard)).rejects.toThrow('consolidated run died');
    // The retry, before and after it computes the day again, and the next
    // run's start.
    await guard.uploadMissingForLatestBlock();
    await computed(guard);
    await guard.uploadMissingForLatestBlock();

    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    // After the crash the consolidated export never reaches the uploader.
    expect(
      uploader.mock.calls.filter(([, , , isConsolidation]) => isConsolidation)
    ).toHaveLength(1);
    expect(alert).toHaveBeenCalledTimes(3);
    expect(alert).toHaveBeenCalledWith(manualCheck('consolidated'));
  });

  it('alerts for a manual check, and does not upload, when a marker has no row', async () => {
    const { guard, markers, uploader, alert, accepted } = setup();
    markers.held.add(`wallets@${BLOCK}`);

    await computed(guard);

    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(uploader).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
    const [error] = alert.mock.calls[0] as [Error];
    expect(error.message).toContain(
      `still the newest TDH block, delete the marker tdh-upload-markers/wallets/${BLOCK}.json`
    );
    expect(error.message).toContain(
      'For an older block no run uploads it again'
    );
  });

  it('holds an export whose upload failed after its marker, even if nothing was paid', async () => {
    const { guard, failures, accepted, alert } = setup();
    failures.set('wallets', 'unposted');

    await expect(computed(guard)).rejects.toThrow('wallets gateway down');
    await computed(guard);

    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
  });

  it('does not upload when another run claimed the marker first', async () => {
    const { guard, markers, accepted, alert } = setup();
    // The marker appears between the check and the claim.
    const exists = markers.exists.bind(markers);
    jest
      .spyOn(markers, 'exists')
      .mockImplementationOnce(async (kind, block) => {
        const found = await exists(kind, block);
        markers.held.add(`${kind}@${block}`);
        return found;
      });

    await computed(guard);

    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
  });

  it('does not upload while the markers cannot be read', async () => {
    const { guard, markers, uploader } = setup();
    markers.unavailable = true;

    await expect(computed(guard)).rejects.toThrow('S3 unavailable');
    await guard.uploadMissingForLatestBlock();

    expect(uploader).not.toHaveBeenCalled();
  });

  it('leaves a block a partial write made alone', async () => {
    const { guard, store, uploader } = setup();
    // delegationsLoop wrote a few wallets at a new block before the full run.
    store.latest = { block: BLOCK + 7200, timestamp: BLOCK_TIMESTAMP };

    await guard.uploadMissingForLatestBlock();

    expect(uploader).not.toHaveBeenCalled();
  });

  it('uploads nothing when no full write is recorded', async () => {
    const { guard, store, uploader } = setup();
    store.lastFull = null;

    await guard.uploadMissingForLatestBlock();

    expect(uploader).not.toHaveBeenCalled();
  });

  it('uploads nothing without a TDH block', async () => {
    const { guard, store, uploader } = setup();
    store.latest = null;

    await guard.uploadMissingForLatestBlock();

    expect(uploader).not.toHaveBeenCalled();
  });

  it('alerts and lets the run go on when the recovery upload fails', async () => {
    const { guard, failures, alert, accepted } = setup();
    failures.set('wallets', 'before');

    await expect(guard.uploadMissingForLatestBlock()).resolves.toBeUndefined();

    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'wallets balances failed' })
    );
    expect(accepted).toEqual({ wallets: [], consolidated: [] });
  });

  it('uploads nothing from a read a partial write at a newer block may have torn', async () => {
    const { guard, store, markers, uploader, accepted } = setup();
    store.rows.wallets.add(BLOCK);
    // delegationsLoop commits a partial write at the next block while the
    // consolidated rows are read: its replaced keys move to that block.
    store.duringConsolidatedRead = () => {
      store.latest = { block: BLOCK + 7200, timestamp: BLOCK_TIMESTAMP };
    };

    await guard.uploadMissingForLatestBlock();

    expect(uploader).not.toHaveBeenCalled();
    expect(accepted).toEqual({ wallets: [], consolidated: [] });
    expect(markers.held.size).toBe(0);
  });

  it('uploads the whole re-inserted set after a partial write at the same block', async () => {
    const { guard, store, uploader } = setup();
    store.rows.wallets.add(BLOCK);
    // delegationsLoop committed a partial write at the same block before the
    // read: two keys merged into one, re-inserted at that block, and the
    // other rows re-ranked, in one transaction. The block, the full write and
    // the count read after it all still agree.
    const rewritten = [
      { consolidation_key: '0xa1-0xb2', block: BLOCK },
      { consolidation_key: '0xc3', block: BLOCK }
    ];
    store.consolidatedRowsStored = rewritten;

    await guard.uploadMissingForLatestBlock();

    expect(uploader).toHaveBeenCalledTimes(1);
    expect(uploader).toHaveBeenCalledWith(
      BLOCK,
      BLOCK_TIMESTAMP,
      rewritten,
      true,
      true,
      expect.anything()
    );
  });

  it('uploads nothing when the consolidated row count moved during the read', async () => {
    const { guard, store, markers, uploader } = setup();
    store.rows.wallets.add(BLOCK);
    store.consolidatedCount = CONSOLIDATED.length + 1;

    await guard.uploadMissingForLatestBlock();

    expect(uploader).not.toHaveBeenCalled();
    expect(markers.held.size).toBe(0);
  });

  it('never uploads an empty export', async () => {
    const { guard, store, uploader, alert } = setup();
    store.walletRowsStored = [];

    await guard.uploadMissingForLatestBlock();

    expect(uploader).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: `TDH upload guard: no wallets TDH rows stored for block ${BLOCK}`
      })
    );
  });

  it('pays at most once per export and block over any runs, failures and crashes', async () => {
    type Step = {
      stage: 'start' | 'compute';
      block: number;
      fail: [TdhUploadKind, Failure][];
    };
    const failure = fc.tuple(
      fc.constantFrom<TdhUploadKind>('wallets', 'consolidated'),
      fc.constantFrom<Failure>('before', 'unposted', 'crash')
    );
    const step = fc.record<Step>({
      stage: fc.constantFrom('start', 'compute'),
      block: fc.constantFrom(BLOCK, BLOCK + 7200),
      fail: fc.array(failure, { maxLength: 2 })
    });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
        const { guard, store, failures, accepted, repeated, markers } = setup();
        for (const s of steps) {
          failures.clear();
          for (const [kind, how] of s.fail) failures.set(kind, how);
          if (s.stage === 'compute') {
            // A compute commits the block as the newest full write.
            store.latest = { block: s.block, timestamp: BLOCK_TIMESTAMP };
            store.lastFull = s.block;
            await computed(guard, s.block).catch(() => undefined);
          } else {
            await guard.uploadMissingForLatestBlock();
          }
        }
        for (const kind of ['wallets', 'consolidated'] as const) {
          const blocks = accepted[kind];
          expect(new Set(blocks).size).toBe(blocks.length);
          // Every paid upload had its marker first.
          for (const block of blocks) {
            expect(markers.held.has(`${kind}@${block}`)).toBe(true);
          }
        }
        expect(repeated).toEqual([]);
        // A first run with no failures leaves its block with both exports.
        const first = steps[0];
        if (first?.stage === 'compute' && first.fail.length === 0) {
          expect(accepted.wallets).toContain(first.block);
          expect(accepted.consolidated).toContain(first.block);
        }
      })
    );
  });
});

describe('TdhUploadGuardDb', () => {
  function dbWith(execute: jest.Mock, oneOrNull: jest.Mock) {
    return new TdhUploadGuardDb(
      () => ({ execute, oneOrNull }) as unknown as SqlExecutor
    );
  }

  it('reads which exports a block has from both upload tables', async () => {
    const execute = jest.fn().mockResolvedValue([{ kind: 'consolidated' }]);
    const db = dbWith(execute, jest.fn());

    await expect(db.uploadedKinds(BLOCK)).resolves.toEqual(
      new Set(['consolidated'])
    );
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('from uploads');
    expect(sql).toContain('from uploads_consolidation');
    expect(params).toEqual({ block: BLOCK });
  });

  it('reads the newest full write block, and none for a zero', async () => {
    const oneOrNull = jest
      .fn()
      .mockResolvedValueOnce({ block: String(BLOCK) })
      .mockResolvedValueOnce({ block: 0 })
      .mockResolvedValueOnce(null);
    const db = dbWith(jest.fn(), oneOrNull);

    await expect(db.lastFullWriteBlock()).resolves.toBe(BLOCK);
    await expect(db.lastFullWriteBlock()).resolves.toBeNull();
    await expect(db.lastFullWriteBlock()).resolves.toBeNull();
    expect(oneOrNull.mock.calls[0][1]).toEqual({ id: 'full_announce' });
  });
});

describe('tdhLoop deployment', () => {
  it('keeps reserved concurrency 1: one run at a time, besides the conditional marker write', () => {
    const config = parse(
      readFileSync(join(__dirname, 'serverless.yaml'), 'utf8'),
      {
        customTags: [{ tag: '!Sub', resolve: (value: string) => value }]
      }
    ) as { functions: { tdhLoop: { reservedConcurrency: number } } };
    expect(config.functions.tdhLoop.reservedConcurrency).toBe(1);
  });
});
