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
import {
  uploadDateString,
  uploadTDH,
  UploadTdhOptions
} from '@/tdhLoop/tdh_upload';
import {
  S3TdhUploadMarkers,
  TdhUploadClaim,
  TdhUploadKind,
  TdhUploadMarkers,
  TdhUploadRef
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
  /** The blocks whose export of this kind is filed under the date. */
  uploadedBlocksOnDate(kind: TdhUploadKind, date: string): Promise<number[]>;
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

  async uploadedBlocksOnDate(
    kind: TdhUploadKind,
    date: string
  ): Promise<number[]> {
    const table =
      kind === 'wallets' ? UPLOADS_TABLE : CONSOLIDATED_UPLOADS_TABLE;
    const rows = await this.db.execute<{ block: number | string }>(
      `select block from ${table} where date = :date`,
      { date }
    );
    return rows.map((row) => Number(row.block));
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
 * Now an export is uploaded only when:
 * - its `uploads` / `uploads_consolidation` row for the block is missing;
 * - no row of that kind is filed under the export's date for another block;
 * - and this run creates its upload marker (tdh-upload-markers.ts) with a
 *   conditional write right before the Arweave call. The signed transaction
 *   id goes onto the marker before the transaction is posted.
 * A marker without a row means an earlier run started a paid upload and did
 * not record it: it may have been paid. No run uploads it again; the guard
 * alerts for an operator to check the id instead. A failure before the paid
 * call (balances, CSV, key) leaves no marker, so the next run retries it. So
 * does a failure after the claim and before the signed id is on the marker
 * (a gateway error before signing, a failed id write): nothing was posted,
 * and the run releases its own claim with a conditional delete.
 */
export class TdhUploadGuard {
  private readonly logger = Logger.get('TDH_UPLOAD_GUARD');
  /** Held exports this run already alerted: its two passes alert once. */
  private readonly alertedThisRun = new Set<string>();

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
    // The first pass of a run: a held export alerts again each run.
    this.alertedThisRun.clear();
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

  /**
   * populateHistoricConsolidatedTdh's consolidated export of a past block,
   * under the same gate: never a block or date that already has its upload,
   * never without its marker.
   */
  async uploadHistoricConsolidated(
    block: number,
    blockTimestamp: Date,
    consolidated: ConsolidatedTDH[]
  ): Promise<void> {
    await this.uploadOnce(
      'HISTORIC',
      'consolidated',
      block,
      blockTimestamp,
      consolidated,
      false
    );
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
    stage: 'LOOP START' | 'AFTER COMPUTE' | 'HISTORIC',
    kind: TdhUploadKind,
    block: number,
    blockTimestamp: Date,
    rows: TDH[] | ConsolidatedTDH[],
    useOwnerBalances = true
  ): Promise<void> {
    const prefix = `[TDH UPLOAD GUARD] [${stage}] [BLOCK ${block}] [${kind.toUpperCase()}]`;
    if ((await this.store.uploadedKinds(block)).has(kind)) {
      this.logger.warn(`${prefix} [ALREADY UPLOADED] [SKIPPING PAID UPLOAD]`);
      return;
    }
    // The upload row's key is its date: an export of another block filed
    // under the same date (a different midnight block on a retry) would be
    // a second paid upload of that day.
    const date = uploadDateString(blockTimestamp);
    const ref: TdhUploadRef = { kind, block, date };
    const sameDate = await this.store.uploadedBlocksOnDate(kind, date);
    if (sameDate.length) {
      await this.reportSameDateUpload(prefix, kind, block, date, sameDate);
      return;
    }
    const message = `${prefix} [NO UPLOAD ROW] [UPLOADING ${rows.length} ROWS]`;
    if (stage === 'LOOP START') {
      this.logger.warn(message);
    } else {
      this.logger.info(message);
    }
    let url: string;
    let transactionId = '';
    // This run's claim, and whether the signed id is on it. Until it is,
    // nothing has been posted: the session posts only after onSigned.
    const attempt: { claim?: TdhUploadClaim; idRecorded: boolean } = {
      idRecorded: false
    };
    try {
      url = await this.upload(
        block,
        blockTimestamp,
        rows,
        kind === 'consolidated',
        useOwnerBalances,
        {
          // The claim is the gate: a conditional write, so an existing
          // marker (412) or a concurrent claim (409) holds the export.
          beforePaidUpload: async () => {
            const claim = await this.markers.claim(ref);
            if (!claim) {
              throw new TdhUploadMarkerHeld();
            }
            attempt.claim = claim;
          },
          // On the marker before the header is posted, so a run killed
          // later leaves the id to check on a gateway.
          onSigned: async (id) => {
            transactionId = id;
            await this.markers.record(ref, id);
            attempt.idRecorded = true;
          }
        }
      );
    } catch (error) {
      if (error instanceof TdhUploadMarkerHeld) {
        await this.reportUnrecordedUpload(prefix, ref);
        return;
      }
      if (attempt.claim && !attempt.idRecorded) {
        await this.releaseUnsignedClaim(prefix, ref, attempt.claim);
      }
      throw error;
    }
    this.logger.info(`${prefix} [UPLOADED]`);
    try {
      await this.markers.complete(ref, transactionId, url);
    } catch (error) {
      // The row is the record; the marker's URL is for audits only.
      this.logger.warn(`${prefix} [MARKER URL NOT WRITTEN]`, error);
    }
  }

  /**
   * The upload failed before its signed id was on the marker, so before
   * anything was posted: nothing was paid. The claim is released, so the
   * next run uploads the export. If the marker changed since the claim, or
   * the release fails, it stays, and the export is held for an operator.
   */
  private async releaseUnsignedClaim(
    prefix: string,
    ref: TdhUploadRef,
    claim: TdhUploadClaim
  ): Promise<void> {
    const marker = this.markers.describe(ref);
    try {
      if (await this.markers.release(ref, claim)) {
        this.logger.warn(
          `${prefix} [FAILED BEFORE THE SIGNED ID: NOTHING POSTED] [MARKER RELEASED] [THE NEXT RUN UPLOADS IT]`
        );
        return;
      }
      this.logger.error(
        `${prefix} [FAILED BEFORE THE SIGNED ID] [MARKER CHANGED SINCE THE CLAIM: KEPT] [MARKER ${marker}]`
      );
    } catch (error) {
      this.logger.error(
        `${prefix} [FAILED BEFORE THE SIGNED ID] [MARKER NOT RELEASED: KEPT] [MARKER ${marker}]`,
        error
      );
    }
  }

  /**
   * A marker without its row: an earlier run started this paid upload and
   * never recorded it. Not uploaded again; an operator checks.
   */
  private async reportUnrecordedUpload(
    prefix: string,
    ref: TdhUploadRef
  ): Promise<void> {
    const { kind, block } = ref;
    const marker = this.markers.describe(ref);
    this.logger.error(
      `${prefix} [UPLOAD MARKER WITHOUT UPLOAD ROW] [NOT UPLOADING AGAIN] [MANUAL CHECK] [MARKER ${marker}]`
    );
    if (!this.firstAlertThisRun(`held:${kind}:${ref.date}`)) return;
    await this.alert(
      new Error(
        `TDH ${kind} export of block ${block} was started but has no upload row, and is not uploaded again. ` +
          `Read the transaction id in the marker ${marker} (also logged as [ARWEAVE TX SIGNED] [TX ...]) and check GET /tx/<id>/status on an Arweave gateway. ` +
          `202: pending; check again once mined. ` +
          `200: the header is paid, but its data may be incomplete. Write its upload row (https://ardrive.net/<id>) only once at least two gateways return exactly data_size bytes (from GET /tx/<id>) for GET /<id>, checked again after a wait: one gateway can serve an empty response. A row count that differs from the stored rows never decides it. ` +
          `If, after waiting, fewer than two do, it was paid but failed: nothing re-seeds its chunks, so, if block ${block} is still the newest TDH block, delete the marker and the next run uploads it again (a second payment). ` +
          `404 at least two hours after the run, or no id in the marker: nothing was paid; if block ${block} is still the newest TDH block, delete the marker and the next run uploads it once. ` +
          `For an older block no run uploads it again: see docs/deployment.md (TDH export uploads).`
      )
    );
  }

  /** An export of another block already holds this date: not paid again. */
  private firstAlertThisRun(key: string): boolean {
    if (this.alertedThisRun.has(key)) return false;
    this.alertedThisRun.add(key);
    return true;
  }

  private async reportSameDateUpload(
    prefix: string,
    kind: TdhUploadKind,
    block: number,
    date: string,
    blocks: number[]
  ): Promise<void> {
    this.logger.error(
      `${prefix} [DATE ${date} ALREADY UPLOADED AT BLOCK ${blocks.join(', ')}] [NOT UPLOADING] [MANUAL CHECK]`
    );
    if (!this.firstAlertThisRun(`date:${kind}:${date}:${block}`)) return;
    await this.alert(
      new Error(
        `TDH ${kind} export of block ${block} is not uploaded: its date ${date} already has an upload of block ${blocks.join(', ')}. ` +
          `Check which block is that day's midnight block before replacing anything.`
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
