import {
  IDENTITY_CONTENT_BLOCKS_TABLE,
  IDENTITY_CONTENT_PINS_TABLE,
  IDENTITY_CONTENT_UPLOADS_TABLE,
  IDENTITY_CONTENT_WATCH_STATE_TABLE
} from '@/constants';
import {
  IdentityContentBlockEntity,
  IdentityContentKind,
  IdentityContentPinEntity,
  IdentityContentPinStatus,
  IdentityContentUploadEntity
} from '@/entities/IIdentityContent';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '@/sql-executor';

/** One chain record naming a principal's content, or naming none. */
export interface NamedContent {
  readonly principal: string;
  readonly kind: IdentityContentKind;
  /** Base32 raw CID; null when the record names nothing (erased). */
  readonly cid: string | null;
  readonly height: number;
  /** The block time. */
  readonly timeMs: number;
}

export type PinProblemStatus = Extract<
  IdentityContentPinStatus,
  'failed' | 'refused' | 'blocked'
>;

/** Reads and writes of the identity content tables. */
export class IdentityContentDb extends LazyDbAccessCompatibleService {
  async getWatchHeight(name: string): Promise<number | null> {
    const row = await this.db.oneOrNull<{ next_height: string | number }>(
      `select next_height from ${IDENTITY_CONTENT_WATCH_STATE_TABLE} where name = :name`,
      { name }
    );
    return row ? Number(row.next_height) : null;
  }

  async setWatchHeight(
    name: string,
    nextHeight: number,
    nowMs: number,
    lastError: string | null,
    connection?: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `insert into ${IDENTITY_CONTENT_WATCH_STATE_TABLE} (name, next_height, updated_at, last_error)
       values (:name, :nextHeight, :nowMs, :lastError)
       on duplicate key update next_height = values(next_height),
         updated_at = values(updated_at), last_error = values(last_error)`,
      { name, nextHeight, nowMs, lastError: lastError?.slice(0, 500) ?? null },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  /**
   * Records what each change names, in order: the principal's earlier
   * content of that kind is marked replaced at the change's block time,
   * and the named CID becomes (again) current and waits to be pinned if
   * it isn't. A CID on the block list is recorded as blocked.
   */
  async applyNamed(
    changes: readonly NamedContent[],
    nowMs: number,
    connection: ConnectionWrapper<any>
  ): Promise<void> {
    const options = { wrappedConnection: connection };
    for (const change of changes) {
      await this.db.execute(
        `update ${IDENTITY_CONTENT_PINS_TABLE}
         set replaced_at = :timeMs, updated_at = :nowMs
         where principal = :principal and kind = :kind
           and replaced_at is null and (:cid is null or cid <> :cid)`,
        { ...change, nowMs },
        options
      );
      if (change.cid === null) continue;
      await this.db.execute(
        `insert into ${IDENTITY_CONTENT_PINS_TABLE}
           (cid, kind, principal, named_height, replaced_at, status, attempts, updated_at)
         values (:cid, :kind, :principal, :height, null,
           if(exists(select 1 from ${IDENTITY_CONTENT_BLOCKS_TABLE} b
                     where b.cid = :cid and b.removed_at is null), 'blocked', 'pending'),
           0, :nowMs)
         on duplicate key update
           principal = values(principal),
           named_height = greatest(named_height, values(named_height)),
           replaced_at = null,
           attempts = if(status in ('released', 'failed'), 0, attempts),
           status = if(status in ('released', 'failed'), values(status), status),
           updated_at = values(updated_at)`,
        { ...change, nowMs },
        options
      );
    }
  }

  /** Content waiting to be pinned: current, or replaced within `keepMs`. */
  async pendingPins(
    limit: number,
    nowMs: number,
    keepMs: number
  ): Promise<IdentityContentPinEntity[]> {
    return this.db.execute<IdentityContentPinEntity>(
      `select * from ${IDENTITY_CONTENT_PINS_TABLE}
       where status = 'pending'
         and (replaced_at is null or replaced_at >= :since)
       order by named_height asc
       limit :limit`,
      { limit, since: nowMs - keepMs }
    );
  }

  async markPinned(cids: readonly string[], nowMs: number): Promise<void> {
    if (!cids.length) return;
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set status = 'pinned', pinned_at = :nowMs, last_error = null,
         updated_at = :nowMs
       where cid in (:cids) and status = 'pending'`,
      { cids, nowMs }
    );
  }

  /**
   * A try that didn't pin. `failed` is tried again until `maxAttempts`;
   * `refused` and `blocked` are final until the chain names it again or
   * the block is lifted.
   */
  async markProblem(
    cid: string,
    status: PinProblemStatus,
    error: string,
    maxAttempts: number,
    nowMs: number
  ): Promise<void> {
    // status before attempts: MySQL assigns left to right, so status reads
    // the count before this try.
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set status = case
           when :status <> 'failed' then :status
           when attempts + 1 >= :maxAttempts then 'failed'
           else 'pending' end,
         attempts = attempts + 1,
         last_error = :error, updated_at = :nowMs
       where cid = :cid and status = 'pending'`,
      { cid, status, error: error.slice(0, 200), maxAttempts, nowMs }
    );
  }

  /**
   * Marks content replaced before `nowMs - keepMs` as released: free to
   * unpin.
   */
  async release(nowMs: number, keepMs: number): Promise<void> {
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set status = 'released', updated_at = :nowMs
       where replaced_at is not null and replaced_at < :before
         and status in ('pending', 'pinned', 'failed')`,
      { nowMs, before: nowMs - keepMs }
    );
  }

  /** Pinned content not yet linked into the node's announced folder. */
  async unlinked(
    kind: IdentityContentKind,
    limit: number
  ): Promise<IdentityContentPinEntity[]> {
    return this.db.execute<IdentityContentPinEntity>(
      `select * from ${IDENTITY_CONTENT_PINS_TABLE}
       where kind = :kind and status = 'pinned' and linked_at is null
       order by pinned_at asc
       limit :limit`,
      { kind, limit }
    );
  }

  async markLinked(cids: readonly string[], nowMs: number): Promise<void> {
    if (!cids.length) return;
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set linked_at = :nowMs, updated_at = :nowMs
       where cid in (:cids)`,
      { cids, nowMs }
    );
  }

  async findPin(cid: string): Promise<IdentityContentPinEntity | null> {
    return this.db.oneOrNull<IdentityContentPinEntity>(
      `select * from ${IDENTITY_CONTENT_PINS_TABLE} where cid = :cid`,
      { cid }
    );
  }

  /** The CIDs of `cids` that are on the block list. */
  async blockedOf(cids: readonly string[]): Promise<Set<string>> {
    if (!cids.length) return new Set();
    const rows = await this.db.execute<{ cid: string }>(
      `select cid from ${IDENTITY_CONTENT_BLOCKS_TABLE}
       where cid in (:cids) and removed_at is null`,
      { cids }
    );
    return new Set(rows.map((row) => row.cid));
  }

  /** The block list, oldest first. */
  async activeBlocks(): Promise<
    Pick<IdentityContentBlockEntity, 'cid' | 'added_at'>[]
  > {
    return this.db.execute(
      `select cid, added_at from ${IDENTITY_CONTENT_BLOCKS_TABLE}
       where removed_at is null order by added_at asc, cid asc`
    );
  }

  /**
   * Puts a CID on the block list (again), and marks it blocked where it is
   * recorded as content. Returns false if it was on the list already.
   */
  async addBlock(
    block: Pick<
      IdentityContentBlockEntity,
      'cid' | 'reason' | 'note' | 'added_by' | 'added_at'
    >
  ): Promise<boolean> {
    return this.executeNativeQueriesInTransaction(async (connection) => {
      const options = { wrappedConnection: connection };
      const existing = await this.db.oneOrNull<{ removed_at: unknown }>(
        `select removed_at from ${IDENTITY_CONTENT_BLOCKS_TABLE} where cid = :cid for update`,
        { cid: block.cid },
        options
      );
      if (existing && existing.removed_at === null) return false;
      await this.db.execute(
        `insert into ${IDENTITY_CONTENT_BLOCKS_TABLE}
           (cid, reason, note, added_by, added_at, removed_by, removed_at)
         values (:cid, :reason, :note, :added_by, :added_at, null, null)
         on duplicate key update reason = values(reason), note = values(note),
           added_by = values(added_by), added_at = values(added_at),
           removed_by = null, removed_at = null`,
        { ...block },
        options
      );
      await this.db.execute(
        `update ${IDENTITY_CONTENT_PINS_TABLE}
         set status = 'blocked', updated_at = :added_at
         where cid = :cid`,
        { cid: block.cid, added_at: block.added_at },
        options
      );
      return true;
    });
  }

  /**
   * Takes a CID off the block list. Content the chain still names waits to
   * be pinned again. Returns false if it wasn't on the list.
   */
  async removeBlock(
    cid: string,
    removedBy: string,
    nowMs: number
  ): Promise<boolean> {
    return this.executeNativeQueriesInTransaction(async (connection) => {
      const options = { wrappedConnection: connection };
      const rows = await this.db.execute<{ cid: string }>(
        `select cid from ${IDENTITY_CONTENT_BLOCKS_TABLE}
         where cid = :cid and removed_at is null for update`,
        { cid },
        options
      );
      if (!rows.length) return false;
      await this.db.execute(
        `update ${IDENTITY_CONTENT_BLOCKS_TABLE}
         set removed_by = :removedBy, removed_at = :nowMs
         where cid = :cid`,
        { cid, removedBy, nowMs },
        options
      );
      await this.db.execute(
        `update ${IDENTITY_CONTENT_PINS_TABLE}
         set status = 'pending', attempts = 0, updated_at = :nowMs
         where cid = :cid and status = 'blocked'`,
        { cid, nowMs },
        options
      );
      return true;
    });
  }

  async recordUpload(upload: IdentityContentUploadEntity): Promise<void> {
    await this.db.execute(
      `insert into ${IDENTITY_CONTENT_UPLOADS_TABLE}
         (id, cid, kind, content_type, size, profile_id, verdict, provider,
          provider_ref, reason, created_at, pinned_at)
       values (:id, :cid, :kind, :content_type, :size, :profile_id, :verdict,
          :provider, :provider_ref, :reason, :created_at, :pinned_at)`,
      { ...upload }
    );
  }

  /** Whether `cid` was uploaded and passed screening. */
  async passedUpload(cid: string): Promise<boolean> {
    const row = await this.db.oneOrNull<{ id: string }>(
      `select id from ${IDENTITY_CONTENT_UPLOADS_TABLE}
       where cid = :cid and verdict = 'pass' and pinned_at is not null
       limit 1`,
      { cid }
    );
    return row !== null;
  }

  /** Uploads by a profile since `sinceMs`, for the per-profile limit. */
  async countUploadsSince(profileId: string, sinceMs: number): Promise<number> {
    const row = await this.db.oneOrNull<{ n: string | number }>(
      `select count(*) as n from ${IDENTITY_CONTENT_UPLOADS_TABLE}
       where profile_id = :profileId and created_at >= :sinceMs`,
      { profileId, sinceMs }
    );
    return Number(row?.n ?? 0);
  }
}

export const identityContentDb = new IdentityContentDb(dbSupplier);
