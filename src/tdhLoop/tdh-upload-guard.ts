import {
  CONSOLIDATED_UPLOADS_TABLE,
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
import { uploadTDH } from '@/tdhLoop/tdh_upload';

/** The two daily TDH exports: `uploads` and `uploads_consolidation`. */
export type TdhUploadKind = 'wallets' | 'consolidated';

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

  async walletRows(block: number): Promise<TDH[]> {
    return (await fetchAllTDH(block)) as TDH[];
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
  useOwnerBalances: boolean
) => Promise<string>;

/**
 * Runs each paid Arweave export of a TDH block at most once.
 *
 * The TDH rows and their tdh_blocks row commit before the two uploads. An
 * upload that then fails used to be lost: a retry either saw the day as done
 * and skipped it, or computed the day again and paid for both uploads again.
 * The `uploads` and `uploads_consolidation` rows, written right after each
 * upload succeeds, are the marker. Each upload runs only when its row for
 * the block is missing, checked right before the paid call. tdhLoop runs
 * with reserved concurrency 1, so two runs never check at once.
 *
 * What it cannot see: an upload Arweave accepted whose row was never written
 * (the run died between the two). Closing that needs a durable record of the
 * attempt written before the upload, a schema change not made here.
 */
export class TdhUploadGuard {
  private readonly logger = Logger.get('TDH_UPLOAD_GUARD');

  constructor(
    private readonly store: TdhUploadGuardStore,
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
      await this.uploadOnce('LOOP START', kind, block, timestamp, rows);
    }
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
    const message = `${prefix} [NO UPLOAD ROW] [UPLOADING ${rows.length} ROWS]`;
    if (stage === 'LOOP START') {
      this.logger.warn(message);
    } else {
      this.logger.info(message);
    }
    await this.upload(
      block,
      blockTimestamp,
      rows,
      kind === 'consolidated',
      true
    );
    this.logger.info(`${prefix} [UPLOADED]`);
  }
}

export const tdhUploadGuard = new TdhUploadGuard(
  new TdhUploadGuardDb(dbSupplier),
  uploadTDH,
  (error) => sendPriorityAlert('TDH Loop', error)
);
