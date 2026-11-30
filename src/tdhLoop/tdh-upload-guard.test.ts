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
    return this.consolidatedRowsStored as ConsolidatedTDH[];
  }
}

function setup() {
  const store = new FakeStore();
  /** Arweave uploads accepted, per kind and block. */
  const accepted: Record<TdhUploadKind, number[]> = {
    wallets: [],
    consolidated: []
  };
  const failures: TdhUploadKind[] = [];
  /** Calls made although the export already had its row. */
  const repeated: string[] = [];
  // Like uploadTDH: the upload row is written once the upload succeeded.
  const uploader = jest.fn(
    async (
      block: number,
      _ts: Date,
      _rows: unknown[],
      isConsolidation: boolean
    ) => {
      const kind: TdhUploadKind = isConsolidation ? 'consolidated' : 'wallets';
      if (store.rows[kind].has(block)) repeated.push(`${kind}@${block}`);
      const failAt = failures.indexOf(kind);
      if (failAt >= 0) {
        failures.splice(failAt, 1);
        throw new Error(`${kind} upload failed`);
      }
      accepted[kind].push(block);
      store.rows[kind].add(block);
      return `https://example.invalid/${kind}`;
    }
  );
  const alert = jest.fn().mockResolvedValue(undefined);
  const guard = new TdhUploadGuard(store, uploader, alert);
  return { store, accepted, failures, repeated, uploader, alert, guard };
}

describe('TdhUploadGuard', () => {
  it('uploads each missing export of the newest full block once, from its stored rows', async () => {
    const { guard, uploader, accepted } = setup();

    await guard.uploadMissingForLatestBlock();

    expect(uploader).toHaveBeenCalledTimes(2);
    expect(uploader).toHaveBeenNthCalledWith(
      1,
      BLOCK,
      BLOCK_TIMESTAMP,
      WALLETS,
      false,
      true
    );
    expect(uploader).toHaveBeenNthCalledWith(
      2,
      BLOCK,
      BLOCK_TIMESTAMP,
      CONSOLIDATED,
      true,
      true
    );
    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
  });

  it('never uploads an export whose row is present, at the start or after a compute', async () => {
    const { guard, store, uploader } = setup();
    store.rows.wallets.add(BLOCK);
    store.rows.consolidated.add(BLOCK);

    await guard.uploadMissingForLatestBlock();
    await guard.uploadComputed(
      BLOCK,
      BLOCK_TIMESTAMP,
      WALLETS as unknown as TDH[],
      CONSOLIDATED as unknown as ConsolidatedTDH[]
    );

    expect(uploader).not.toHaveBeenCalled();
  });

  it('uploads only the export a failed run left out', async () => {
    const { guard, failures, accepted, alert } = setup();
    failures.push('consolidated');

    // The day's run: the wallets upload succeeds, the consolidated one fails
    // and fails the run.
    await expect(
      guard.uploadComputed(
        BLOCK,
        BLOCK_TIMESTAMP,
        WALLETS as unknown as TDH[],
        CONSOLIDATED as unknown as ConsolidatedTDH[]
      )
    ).rejects.toThrow('consolidated upload failed');
    // The retry, before and after it computes the day again.
    await guard.uploadMissingForLatestBlock();
    await guard.uploadComputed(
      BLOCK,
      BLOCK_TIMESTAMP,
      WALLETS as unknown as TDH[],
      CONSOLIDATED as unknown as ConsolidatedTDH[]
    );

    expect(accepted).toEqual({ wallets: [BLOCK], consolidated: [BLOCK] });
    expect(alert).not.toHaveBeenCalled();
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
    failures.push('wallets');

    await expect(guard.uploadMissingForLatestBlock()).resolves.toBeUndefined();

    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'wallets upload failed' })
    );
    expect(accepted).toEqual({ wallets: [], consolidated: [] });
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

  it('accepts at most one upload per export and block over any runs and failures', async () => {
    type Step = {
      stage: 'start' | 'compute';
      block: number;
      fail: TdhUploadKind[];
    };
    const step = fc.record<Step>({
      stage: fc.constantFrom('start', 'compute'),
      block: fc.constantFrom(BLOCK, BLOCK + 7200),
      fail: fc.subarray<TdhUploadKind>(['wallets', 'consolidated'])
    });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
        const { guard, store, failures, accepted, repeated } = setup();
        for (const s of steps) {
          failures.splice(0, failures.length, ...s.fail);
          if (s.stage === 'compute') {
            // A compute commits the block as the newest full write.
            store.latest = { block: s.block, timestamp: BLOCK_TIMESTAMP };
            store.lastFull = s.block;
            await guard
              .uploadComputed(
                s.block,
                BLOCK_TIMESTAMP,
                WALLETS as unknown as TDH[],
                CONSOLIDATED as unknown as ConsolidatedTDH[]
              )
              .catch(() => undefined);
          } else {
            await guard.uploadMissingForLatestBlock();
          }
        }
        for (const kind of ['wallets', 'consolidated'] as const) {
          const blocks = accepted[kind];
          expect(new Set(blocks).size).toBe(blocks.length);
        }
        expect(repeated).toEqual([]);
        // A run with no failures leaves its block with both exports.
        const last = steps.at(-1);
        if (last?.stage === 'compute' && last.fail.length === 0) {
          expect(accepted.wallets).toContain(last.block);
          expect(accepted.consolidated).toContain(last.block);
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
  it('keeps reserved concurrency 1, so two runs never check the upload rows at once', () => {
    const config = parse(
      readFileSync(join(__dirname, 'serverless.yaml'), 'utf8'),
      {
        customTags: [{ tag: '!Sub', resolve: (value: string) => value }]
      }
    ) as { functions: { tdhLoop: { reservedConcurrency: number } } };
    expect(config.functions.tdhLoop.reservedConcurrency).toBe(1);
  });
});
