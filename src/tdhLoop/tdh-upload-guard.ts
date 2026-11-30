import {
  CONSOLIDATED_UPLOADS_TABLE,
  CONSOLIDATED_WALLETS_TDH_TABLE,
  IDENTITY_TDH_SYNC_STATE_TABLE,
  UPLOADS_TABLE
} from '@/constants';
import {
  fetchAllConsolidatedTdh,
  fetchAllTDH,
  fetchLatestTDHBDate
} from '@/db';
import { ConsolidatedTDH, TDH } from '@/entities/ITDH';
import { Logger } from '@/logging';
import { sendPriorityAlert } from '@/priority-alerts.context';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import { uploadTDH, UploadTdhOptions } from '@/tdhLoop/tdh_upload';
import {
  S3TdhUploadMarkers,
  TdhUploadKind,
  TdhUploadMarkers
} from '@/tdhLoop/tdh-upload-markers';

export type { TdhUploadKind } from '@/tdhLoop/tdh-upload-markers';

const KINDS: readonly TdhUploadKind[] = ['wallets', 'consolidated'];

/**
 * The row of identity_tdh_sync_state whose `block` the full TDH write sets in
 * its own transaction (identityTdhSyncStateDb.markPending, announceFull) and
 * nothing resets. A partial write (delegationsLoop) leaves it alone.
 */
const FULL_WRITE_ROW = 'full_announce';

export interface TdhUploadGuardStore {
  /** The newest tdh_blocks row, or null when there is none. */
  latestBlock(): Promise<{ block: number; timestamp: Date } | null>;
  /** The block of the newest full TDH write, or null when none is recorded. */
  lastFullWriteBlock(): Promise<number | null>;
  /** The exports that already have a row for this block. */
  uploadedKinds(block: number): Promise<Set<TdhUploadKind>>;
  walletRows(block: number): Promise<TDH[]>;
  consolidatedRows(block: number): Promise<ConsolidatedTDH[]>;
  /** How many consolidated rows carry this block now. */
  consolidatedRowCount(block: number): Promise<number>;
}

export class TdhUploadGuardDb
  extends LazyDbAccessCompatibleService
  implements TdhUploadGuardStore
{
  async latestBlock(): Promise<{ block: number; timestamp: Date } | null> {
    const latest = await fetchLatestTDHBDate();
    return latest.block > 0
      ? { block: latest.block, timestamp: latest.timestamp.toDate() }
      : null;
  }

  async lastFullWriteBlock(): Promise<number | null> {
    const row = await this.db.oneOrNull<{ block: number | string }>(
      `select block from ${IDENTITY_TDH_SYNC_STATE_TABLE} where id = :id`,
      { id: FULL_WRITE_ROW }
    );
    const block = Number(row?.block ?? 0);
    return Number.isSafeInteger(block) && block > 0 ? block : null;
  }

  async uploadedKinds(block: number): Promise<Set<TdhUploadKind>> {
    const rows = await this.db.execute<{ kind: TdhUploadKind }>(
      `(select 'wallets' as kind from ${UPLOADS_TABLE}
         where block = :block limit 1)
       union all
       (select 'consolidated' as kind from ${CONSOLIDATED_UPLOADS_TABLE}
         where block = :block limit 1)`,
      { block }
    );
    return new Set(rows.map((row) => row.kind));
  }

  // Each export's rows come from ONE select (fetchAllTDH,
  // fetchAllConsolidatedTdh: a single find()), which InnoDB answers from one
  // consistent snapshot. A partial write is one transaction (db.ts
  // persistTDH, persistConsolidatedTDH): at the same block it replaces its
  // keys' rows in place, so the select sees all of it or none of it, a
  // complete set either way. Keep these reads single statements.
  async walletRows(block: number): Promise<TDH[]> {
    return (await fetchAllTDH(block)) as TDH[];
  }

  async consolidatedRowCount(block: number): Promise<number> {
    const row = await this.db.oneOrNull<{ cnt: number | string }>(
      `select count(*) as cnt from ${CONSOLIDATED_WALLETS_TDH_TABLE} where block = :block`,
      { block }
    );
    return Number(row?.cnt ?? 0);
  }

  async consolidatedRows(block: number): Promise<ConsolidatedTDH[]> {
    return (await fetchAllConsolidatedTdh()).filter(
      (row) => Number(row.block) === block
    );
  }
}

type Uploader = (
  block: number,
  blockTimestamp: Date,
  tdh: TDH[] | ConsolidatedTDH[],
  isConsolidation: boolean,
  useOwnerBalances: boolean,
  options?: UploadTdhOptions
) => Promise<string>;

/** Another run started this export: its marker is there. */
class TdhUploadMarkerHeld extends Error {
  constructor() {
    super('TDH upload marker already held');
    this.name = 'TdhUploadMarkerHeld';
    // Compiled to ES5, a subclass of Error needs its prototype restored.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Runs each paid Arweave export of a TDH block at most once, also across a
 * run that dies between the upload and its row.
 *
 * The TDH rows and their tdh_blocks row commit before the two uploads. An
 * upload that then fails used to be lost: a retry either saw the day as done
 * and skipped it, or computed the day again and paid for both uploads again.
 * Now an export is uploaded only when, checked right before the paid call:
 * - its `uploads` / `uploads_consolidation` row for the block is missing;
 * - and no upload marker (tdh-upload-markers.ts) exists for it, and this run
 *   creates one with a conditional write right before the Arweave call.
 * A marker without a row means an earlier run started a paid upload and did
 * not record it: it may have been paid. No run uploads it again; the guard
 * alerts for an operator to check instead. A failure before the paid call
 * (balances, CSV, key) leaves no marker, so the next run retries it.
 */
export class TdhUploadGuard {
  private readonly logger = Logger.get('TDH_UPLOAD_GUARD');

  constructor(
    private readonly store: TdhUploadGuardStore,
    private readonly markers: TdhUploadMarkers,
    private readonly upload: Uploader,
    private readonly alert: (error: unknown) => Promise<void>
  ) {}

  /**
   * At the start of a run: the exports the newest committed TDH block still
   * lacks, from its stored rows, before this run can replace them. Only a
   * block a full write produced: a partial write can make a new block with
   * a few wallets' rows, which is no export. A failure here is logged and
   * alerted, and never stops the day's TDH run.
   */
  async uploadMissingForLatestBlock(): Promise<void> {
    try {
      await this.resumeLatestBlock();
    } catch (error) {
      this.logger.error(
        `[TDH UPLOAD GUARD] [LOOP START] [RECOVERY UPLOAD FAILED] [THE TDH RUN CONTINUES]`,
        error
      );
      await this.alert(error);
    }
  }

  /** After a run computed and committed `block`: its exports, each once. */
  async uploadComputed(
    block: number,
    blockTimestamp: Date,
    wallets: TDH[],
    consolidated: ConsolidatedTDH[]
  ): Promise<void> {
    for (const kind of KINDS) {
      await this.uploadOnce(
        'AFTER COMPUTE',
        kind,
        block,
        blockTimestamp,
        kind === 'wallets' ? wallets : consolidated
      );
    }
  }

  private async resumeLatestBlock(): Promise<void> {
    const latest = await this.store.latestBlock();
    if (!latest) {
      this.logger.info(`[TDH UPLOAD GUARD] [LOOP START] [NO TDH BLOCK]`);
      return;
    }
    const { block, timestamp } = latest;
    const uploaded = await this.store.uploadedKinds(block);
    const missing = KINDS.filter((kind) => !uploaded.has(kind));
    if (!missing.length) {
      this.logger.info(
        `[TDH UPLOAD GUARD] [LOOP START] [BLOCK ${block}] [BOTH UPLOADS PRESENT]`
      );
      return;
    }
    const lastFull = await this.store.lastFullWriteBlock();
    if (lastFull !== block) {
      this.logger.warn(
        `[TDH UPLOAD GUARD] [LOOP START] [BLOCK ${block}] [MISSING ${missing.join(
          ', '
        )}] [NOT A FULL TDH WRITE: LAST FULL WRITE ${lastFull ?? 'NONE'}] [SKIPPING]`
      );
      return;
    }
    for (const kind of missing) {
      const rows =
        kind === 'wallets'
          ? await this.store.walletRows(block)
          : await this.store.consolidatedRows(block);
      if (!rows.length) {
        throw new Error(
          `TDH upload guard: no ${kind} TDH rows stored for block ${block}`
        );
      }
      if (!(await this.unchangedSinceLoad(kind, block, rows.length))) {
        this.logger.warn(
          `[TDH UPLOAD GUARD] [LOOP START] [BLOCK ${block}] [${kind.toUpperCase()}] [TDH WRITE DURING THE READ] [SKIPPING: NOT UPLOADED, NO MARKER]`
        );
        return;
      }
      await this.uploadOnce('LOOP START', kind, block, timestamp, rows);
    }
  }

  /**
   * After the rows are read: the block is still the newest and its full
   * write's, and (consolidated) the table still holds as many rows for it.
   * delegationsLoop's partial write at a new block moves the replaced keys'
   * consolidated rows to that block, in one transaction with its tdh_blocks
   * row, so a read that may have missed them sees a newer block here and
   * uploads nothing.
   */
  private async unchangedSinceLoad(
    kind: TdhUploadKind,
    block: number,
    loaded: number
  ): Promise<boolean> {
    const latest = await this.store.latestBlock();
    if (latest?.block !== block) return false;
    if ((await this.store.lastFullWriteBlock()) !== block) return false;
    return (
      kind !== 'consolidated' ||
      (await this.store.consolidatedRowCount(block)) === loaded
    );
  }

  private async uploadOnce(
    stage: 'LOOP START' | 'AFTER COMPUTE',
    kind: TdhUploadKind,
    block: number,
    blockTimestamp: Date,
    rows: TDH[] | ConsolidatedTDH[]
  ): Promise<void> {
    const prefix = `[TDH UPLOAD GUARD] [${stage}] [BLOCK ${block}] [${kind.toUpperCase()}]`;
    if ((await this.store.uploadedKinds(block)).has(kind)) {
      this.logger.warn(`${prefix} [ALREADY UPLOADED] [SKIPPING PAID UPLOAD]`);
      return;
    }
    if (await this.markers.exists(kind, block)) {
      await this.reportUnrecordedUpload(prefix, kind, block);
      return;
    }
    const message = `${prefix} [NO UPLOAD ROW] [UPLOADING ${rows.length} ROWS]`;
    if (stage === 'LOOP START') {
      this.logger.warn(message);
    } else {
      this.logger.info(message);
    }
    let url: string;
    try {
      url = await this.upload(
        block,
        blockTimestamp,
        rows,
        kind === 'consolidated',
        true,
        {
          beforePaidUpload: async () => {
            if (!(await this.markers.claim(kind, block))) {
              throw new TdhUploadMarkerHeld();
            }
          }
        }
      );
    } catch (error) {
      if (error instanceof TdhUploadMarkerHeld) {
        await this.reportUnrecordedUpload(prefix, kind, block);
        return;
      }
      throw error;
    }
    this.logger.info(`${prefix} [UPLOADED]`);
    try {
      await this.markers.complete(kind, block, url);
    } catch (error) {
      // The row is the record; the marker's URL is for audits only.
      this.logger.warn(`${prefix} [MARKER URL NOT WRITTEN]`, error);
    }
  }

  /**
   * A marker without its row: an earlier run started this paid upload and
   * never recorded it. Not uploaded again; an operator checks.
   */
  private async reportUnrecordedUpload(
    prefix: string,
    kind: TdhUploadKind,
    block: number
  ): Promise<void> {
    const marker = this.markers.describe(kind, block);
    this.logger.error(
      `${prefix} [UPLOAD MARKER WITHOUT UPLOAD ROW] [NOT UPLOADING AGAIN] [MANUAL CHECK] [MARKER ${marker}]`
    );
    await this.alert(
      new Error(
        `TDH ${kind} export of block ${block} was started but has no upload row, and is not uploaded again. ` +
          `Find the run's [ARWEAVE UPLOAD COMPLETE] [TX ...] log line: if the transaction exists, write its upload row. ` +
          `If no transaction was posted and block ${block} is still the newest TDH block, delete the marker ${marker}: the next run uploads it once. ` +
          `For an older block no run uploads it again: keep the marker and see docs/deployment.md (TDH export uploads).`
      )
    );
  }
}

export const tdhUploadGuard = new TdhUploadGuard(
  new TdhUploadGuardDb(dbSupplier),
  new S3TdhUploadMarkers(),
  uploadTDH,
  (error) => sendPriorityAlert('TDH Loop', error)
);
