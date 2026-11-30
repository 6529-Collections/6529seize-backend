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
jest.mock('./tdh_upload', () => ({
  uploadTDH: jest.fn(),
  uploadDateString: jest.requireActual('./tdh_upload').uploadDateString
}));

import {
  TdhUploadGuard,
  TdhUploadGuardDb,
  TdhUploadGuardStore,
  TdhUploadKind
} from './tdh-upload-guard';
import {
  TdhUploadClaim,
  TdhUploadMarkers,
  TdhUploadRef
} from './tdh-upload-markers';
import { uploadDateString, UploadTdhOptions } from './tdh_upload';

const BLOCK = 23_900_000;
const BLOCK_TIMESTAMP = new Date('2026-11-29T23:59:59.000Z');
const DATE = '20261130';
const WALLETS = [{ wallet: '0x00000000000000000000000000000000000000a1' }];
const CONSOLIDATED = [
  { consolidation_key: '0x00000000000000000000000000000000000000a1' }
];

/** A block's timestamp, at 12 seconds a block: 7200 blocks a day. */
const timestampOf = (block: number) =>
  new Date(BLOCK_TIMESTAMP.getTime() + (block - BLOCK) * 12_000);

/** tdh_blocks, the two upload tables and the stored TDH rows, in memory. */
class FakeStore implements TdhUploadGuardStore {
  latest: { block: number; timestamp: Date } | null = {
    block: BLOCK,
    timestamp: BLOCK_TIMESTAMP
  };
  lastFull: number | null = BLOCK;
  /** Upload rows: block to date, per kind. */
  readonly rows: Record<TdhUploadKind, Map<number, string>> = {
    wallets: new Map(),
    consolidated: new Map()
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
  async uploadedBlocksOnDate(kind: TdhUploadKind, date: string) {
    return Array.from(this.rows[kind].entries())
      .filter(([, d]) => d === date)
      .map(([block]) => block);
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

/** The S3 markers, in memory: key to the signed transaction id, if any. */
/** Markers as S3 keeps them: each write gets a new ETag. */
class FakeMarkers implements TdhUploadMarkers {
  readonly held = new Map<string, string | null>();
  readonly etags = new Map<string, string>();
  readonly urls = new Map<string, string>();
  unavailable = false;
  recordFails = false;
  releaseFails = false;
  private writes = 0;

  key(ref: TdhUploadRef) {
    return `${ref.kind}@${ref.date}`;
  }
  describe(ref: TdhUploadRef) {
    return `tdh-upload-markers/local/${ref.kind}/${ref.date}.json`;
  }
  /** Another writer's version of the marker (a claim or an id write). */
  overwrite(ref: TdhUploadRef, transactionId: string | null) {
    this.held.set(this.key(ref), transactionId);
    this.etags.set(this.key(ref), `"etag-${++this.writes}"`);
  }
  async claim(ref: TdhUploadRef): Promise<TdhUploadClaim | null> {
    if (this.unavailable) throw new Error('S3 unavailable');
    if (this.held.has(this.key(ref))) return null;
    this.overwrite(ref, null);
    return { etag: this.etags.get(this.key(ref)) };
  }
  async release(ref: TdhUploadRef, claim: TdhUploadClaim) {
    if (this.releaseFails) throw new Error('S3 delete refused');
    const key = this.key(ref);
    if (!this.held.has(key)) return true;
    if (this.etags.get(key) !== claim.etag) return false;
    this.held.delete(key);
    this.etags.delete(key);
    return true;
  }
  async record(ref: TdhUploadRef, transactionId: string) {
    if (this.recordFails) throw new Error('marker write failed');
    this.overwrite(ref, transactionId);
  }
  async complete(ref: TdhUploadRef, _transactionId: string, url: string) {
    this.urls.set(this.key(ref), url);
  }
}

/**
 * How an upload ends: 'before' fails before the paid call (balances, CSV,
 * key: no marker); 'unsigned' fails after the claim and before signing (a
 * gateway error on the anchor or price: nothing posted); 'unposted' fails
 * after the marker and the signed id, before Arweave takes the header;
 * 'crash' dies after Arweave took (and was paid for) the upload, before its
 * row is written.
 */
type Failure = 'before' | 'unsigned' | 'unposted' | 'crash';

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
  /** Runs where an 'unsigned' upload fails, before the guard sees it. */
  let onUnsigned: (kind: TdhUploadKind) => Promise<void> = async () =>
    undefined;
  // Like uploadTDH: the claim hook runs right before the paid call, the
  // signed id is handed over before the header is posted, and the row is
  // written once the upload succeeded.
  const uploader = jest.fn(
    async (
      block: number,
      ts: Date,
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
      if (failure === 'unsigned') {
        await onUnsigned(kind);
        throw new Error(`${kind} anchor request failed`);
      }
      await options.onSigned?.(`tx-${kind}-${block}`);
      if (failure === 'unposted') throw new Error(`${kind} gateway down`);
      accepted[kind].push(block);
      if (failure === 'crash') throw new Error(`${kind} run died`);
      store.rows[kind].set(block, uploadDateString(ts));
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
    guard,
    beforeUnsignedFailure: (run: (kind: TdhUploadKind) => Promise<void>) => {
      onUnsigned = run;
    }
  };
}

const computed = (guard: TdhUploadGuard, block = BLOCK) =>
  guard.uploadComputed(
    block,
    timestampOf(block),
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
      expect.objectContaining({
        beforePaidUpload: expect.any(Function),
        onSigned: expect.any(Function)
      })
    );
    expect(uploader).toHaveBeenNthCalledWith(
      2,
      BLOCK,
      BLOCK_TIMESTAMP,
      CONSOLIDATED,
      true,
      true,
      expect.anything()
    );
    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    // Each marker carries its signed id and, at the end, its URL.
    expect(markers.held.get(`wallets@${DATE}`)).toBe(`tx-wallets-${BLOCK}`);
    expect(markers.urls).toEqual(
      new Map([
        [`wallets@${DATE}`, 'https://example.invalid/wallets'],
        [`consolidated@${DATE}`, 'https://example.invalid/consolidated']
      ])
    );
  });

  it('never uploads an export whose row is present, at the start or after a compute', async () => {
    const { guard, store, uploader } = setup();
    store.rows.wallets.set(BLOCK, DATE);
    store.rows.consolidated.set(BLOCK, DATE);

    await guard.uploadMissingForLatestBlock();
    await computed(guard);

    expect(uploader).not.toHaveBeenCalled();
  });

  it('refuses an export whose date already has an upload of another block', async () => {
    const { guard, store, uploader, alert, markers } = setup();
    // A retry found another midnight block for the same day.
    store.rows.wallets.set(BLOCK - 3, DATE);

    await computed(guard);

    expect(
      uploader.mock.calls.filter(([, , , isConsolidation]) => !isConsolidation)
    ).toHaveLength(0);
    expect(markers.held.has(`wallets@${DATE}`)).toBe(false);
    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          `its date ${DATE} already has an upload of block ${BLOCK - 3}`
        )
      })
    );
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

  it('never pays twice when a run dies after the upload and before its row, and leaves the id to check', async () => {
    const { guard, failures, accepted, alert, markers } = setup();
    failures.set('consolidated', 'crash');

    await expect(computed(guard)).rejects.toThrow('consolidated run died');
    // The retry, before and after it computes the day again, and the next
    // run's start.
    await guard.uploadMissingForLatestBlock();
    await computed(guard);
    await guard.uploadMissingForLatestBlock();

    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    expect(markers.held.get(`consolidated@${DATE}`)).toBe(
      `tx-consolidated-${BLOCK}`
    );
    // Once per run: the retry's two passes, and the next run.
    expect(alert).toHaveBeenCalledTimes(2);
    expect(alert).toHaveBeenCalledWith(manualCheck('consolidated'));
  });

  it('alerts for a manual check, with the gateway check, and does not upload, when a marker has no row', async () => {
    const { guard, markers, alert, accepted } = setup();
    markers.held.set(`wallets@${DATE}`, 'tx-earlier');

    await computed(guard);

    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
    const [error] = alert.mock.calls[0] as [Error];
    expect(error.message).toContain(
      `Read the transaction id in the marker tdh-upload-markers/local/wallets/${DATE}.json`
    );
    expect(error.message).toContain('GET /tx/<id>/status');
    expect(error.message).toContain(
      'only once GET https://arweave.net/<id> returns all data_size bytes'
    );
    expect(error.message).toContain('(a second payment)');
    expect(error.message).toContain(
      `if block ${BLOCK} is still the newest TDH block, delete the marker`
    );
    expect(error.message).toContain(
      'For an older block no run uploads it again'
    );
  });

  it('alerts a held export once per run, not from both of its passes', async () => {
    const { guard, markers, alert } = setup();
    markers.held.set(`wallets@${DATE}`, 'tx-earlier');

    for (let run = 0; run < 2; run++) {
      await guard.uploadMissingForLatestBlock();
      await computed(guard);
    }

    expect(
      alert.mock.calls.filter(([e]) =>
        String((e as Error).message).includes('TDH wallets export')
      )
    ).toHaveLength(2);
  });

  it('holds an export whose upload failed after its marker, even if nothing was paid', async () => {
    const { guard, failures, accepted, alert } = setup();
    failures.set('wallets', 'unposted');

    await expect(computed(guard)).rejects.toThrow('wallets gateway down');
    await computed(guard);

    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
  });

  it('posts nothing when the signed id cannot be written to the marker, and releases the claim for the next run', async () => {
    const { guard, markers, accepted, alert } = setup();
    markers.recordFails = true;

    await expect(computed(guard)).rejects.toThrow('marker write failed');

    expect(accepted).toEqual({ wallets: [], consolidated: [] });
    // Claimed, no id: nothing was posted, and the claim is gone.
    expect(markers.held.has(`wallets@${DATE}`)).toBe(false);

    markers.recordFails = false;
    await guard.uploadMissingForLatestBlock();
    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    expect(alert).not.toHaveBeenCalled();
  });

  it('releases its claim when the upload fails before signing, and the next run uploads it once', async () => {
    const { guard, failures, markers, accepted, alert } = setup();
    failures.set('wallets', 'unsigned');

    await expect(computed(guard)).rejects.toThrow(
      'wallets anchor request failed'
    );
    expect(markers.held.has(`wallets@${DATE}`)).toBe(false);
    expect(accepted).toEqual({ wallets: [], consolidated: [] });

    await guard.uploadMissingForLatestBlock();
    await computed(guard);
    await guard.uploadMissingForLatestBlock();

    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    expect(markers.held.get(`wallets@${DATE}`)).toBe(`tx-wallets-${BLOCK}`);
    expect(alert).not.toHaveBeenCalled();
  });

  it('never releases a marker that changed after its claim', async () => {
    const { guard, failures, markers, accepted, alert, beforeUnsignedFailure } =
      setup();
    failures.set('wallets', 'unsigned');
    // Between this run's claim and its release the marker was written
    // again: an id write that landed though it seemed to fail, or another
    // run's claim after an operator removed this one.
    beforeUnsignedFailure(async (kind) => {
      markers.overwrite({ kind, date: DATE, block: BLOCK }, `tx-other-${kind}`);
    });

    await expect(computed(guard)).rejects.toThrow(
      'wallets anchor request failed'
    );
    expect(markers.held.get(`wallets@${DATE}`)).toBe('tx-other-wallets');

    // The next run uploads the other export, and holds this one.
    await guard.uploadMissingForLatestBlock();
    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
  });

  it('keeps the claim, and the export held, when the release fails', async () => {
    const { guard, failures, markers, accepted, alert } = setup();
    failures.set('wallets', 'unsigned');
    markers.releaseFails = true;

    // The upload's own error, not the release's.
    await expect(computed(guard)).rejects.toThrow(
      'wallets anchor request failed'
    );
    expect(markers.held.get(`wallets@${DATE}`)).toBeNull();

    markers.releaseFails = false;
    // The next run uploads the other export, and holds this one.
    await guard.uploadMissingForLatestBlock();
    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
  });

  it('does not upload when another run claimed the marker first', async () => {
    const { guard, markers, accepted, alert } = setup();
    const claim = markers.claim.bind(markers);
    jest.spyOn(markers, 'claim').mockImplementationOnce(async (ref) => {
      // The other run's conditional write lands first.
      markers.held.set(`${ref.kind}@${ref.date}`, null);
      return claim(ref);
    });

    await computed(guard);

    expect(accepted).toEqual({ wallets: [], consolidated: [BLOCK] });
    expect(alert).toHaveBeenCalledWith(manualCheck('wallets'));
  });

  it('does not upload while the marker store cannot be written', async () => {
    const { guard, markers, accepted } = setup();
    markers.unavailable = true;

    await expect(computed(guard)).rejects.toThrow('S3 unavailable');
    await guard.uploadMissingForLatestBlock();

    expect(accepted).toEqual({ wallets: [], consolidated: [] });
  });

  it('routes a historic consolidated upload through the same gate', async () => {
    const { guard, store, uploader, accepted, alert } = setup();
    const old = BLOCK - 7200;

    await guard.uploadHistoricConsolidated(
      old,
      timestampOf(old),
      CONSOLIDATED as unknown as ConsolidatedTDH[]
    );
    // Again, for a block whose date already has its upload.
    store.rows.consolidated.set(old - 1, uploadDateString(timestampOf(old)));
    store.rows.consolidated.delete(old);
    await guard.uploadHistoricConsolidated(
      old,
      timestampOf(old),
      CONSOLIDATED as unknown as ConsolidatedTDH[]
    );

    expect(accepted.consolidated).toEqual([old]);
    // Without owner balances, as the historic tool uploads.
    expect(uploader.mock.calls[0][4]).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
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
    store.rows.wallets.set(BLOCK, DATE);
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
    store.rows.wallets.set(BLOCK, DATE);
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
    store.rows.wallets.set(BLOCK, DATE);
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

  it('pays at most once per export and block (and date) over any runs, failures and crashes', async () => {
    type Step = {
      stage: 'start' | 'compute';
      block: number;
      fail: [TdhUploadKind, Failure][];
    };
    const failure = fc.tuple(
      fc.constantFrom<TdhUploadKind>('wallets', 'consolidated'),
      fc.constantFrom<Failure>('before', 'unsigned', 'unposted', 'crash')
    );
    const step = fc.record<Step>({
      stage: fc.constantFrom('start', 'compute'),
      // Two days, and a second midnight block for the first one.
      block: fc.constantFrom(BLOCK, BLOCK + 1, BLOCK + 7200),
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
            store.latest = { block: s.block, timestamp: timestampOf(s.block) };
            store.lastFull = s.block;
            await computed(guard, s.block).catch(() => undefined);
          } else {
            await guard.uploadMissingForLatestBlock();
          }
        }
        for (const kind of ['wallets', 'consolidated'] as const) {
          const blocks = accepted[kind];
          expect(new Set(blocks).size).toBe(blocks.length);
          // At most one paid upload per date.
          const dates = blocks.map((b) => uploadDateString(timestampOf(b)));
          expect(new Set(dates).size).toBe(dates.length);
          // Every paid upload had its marker, with its id, first.
          for (const block of blocks) {
            const date = uploadDateString(timestampOf(block));
            expect(markers.held.get(`${kind}@${date}`)).toBe(
              `tx-${kind}-${block}`
            );
          }
        }
        expect(repeated).toEqual([]);
        // A failure before signing leaves no claim behind.
        for (const id of Array.from(markers.held.values())) {
          expect(id).not.toBeNull();
        }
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

  it('reads the blocks an export is filed under for a date', async () => {
    const execute = jest.fn().mockResolvedValue([{ block: String(BLOCK) }]);
    const db = dbWith(execute, jest.fn());

    await expect(
      db.uploadedBlocksOnDate('consolidated', DATE)
    ).resolves.toEqual([BLOCK]);
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('from uploads_consolidation where date = :date');
    expect(params).toEqual({ date: DATE });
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
