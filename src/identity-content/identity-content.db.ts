import {
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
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
import { rawCidText } from '@/identity-content/raw-cid';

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

/** Where a watcher is in the change feed, and of which chain. */
export interface WatchPosition {
  readonly nextHeight: number;
  readonly chainId: string | null;
}

/** Reads and writes of the identity content tables. */
export class IdentityContentDb extends LazyDbAccessCompatibleService {
  async getWatchPosition(name: string): Promise<WatchPosition | null> {
    const row = await this.db.oneOrNull<{
      next_height: string | number;
      chain_id: string | null;
    }>(
      `select next_height, chain_id from ${IDENTITY_CONTENT_WATCH_STATE_TABLE} where name = :name`,
      { name }
    );
    return row
      ? { nextHeight: Number(row.next_height), chainId: row.chain_id ?? null }
      : null;
  }

  async setWatchPosition(
    name: string,
    position: WatchPosition,
    nowMs: number,
    connection?: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `insert into ${IDENTITY_CONTENT_WATCH_STATE_TABLE}
         (name, next_height, chain_id, updated_at, last_error)
       values (:name, :nextHeight, :chainId, :nowMs, null)
       on duplicate key update next_height = values(next_height),
         chain_id = values(chain_id), updated_at = values(updated_at),
         last_error = null`,
      { name, ...position, nowMs },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  /** Records why a watcher stopped, where it stopped; the height stays. */
  async setWatchError(name: string, error: string, nowMs: number) {
    await this.db.execute(
      `update ${IDENTITY_CONTENT_WATCH_STATE_TABLE}
       set last_error = :error, updated_at = :nowMs where name = :name`,
      { name, error: error.slice(0, 500), nowMs }
    );
  }

  /**
   * Records what each change names, in order: the principal's earlier
   * content of that kind is marked replaced at the change's block time,
   * and the named CID becomes (again) current for that principal and waits
   * to be pinned if it isn't. A CID on the block list is recorded as
   * blocked; a name that isn't a raw CID as refused.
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
      const raw = rawCidText(change.cid);
      if (raw === null && change.cid.length > 100) continue;
      const cid = raw ?? change.cid;
      // Pin state is the CID's: a new name of a CID already pinned starts
      // pinned. Read here, not in the insert: MySQL can't read the table
      // an INSERT ... VALUES writes.
      const blocked = await this.db.oneOrNull<{ cid: string }>(
        `select cid from ${IDENTITY_CONTENT_BLOCKS_TABLE}
         where cid = :cid and removed_at is null`,
        { cid },
        options
      );
      const pinned = await this.db.oneOrNull<{
        pinned_at: number | null;
        linked_at: number | null;
      }>(
        `select max(pinned_at) as pinned_at, max(linked_at) as linked_at
         from ${IDENTITY_CONTENT_PINS_TABLE}
         where cid = :cid and status = 'pinned'
         having count(*) > 0`,
        { cid },
        options
      );
      let status: IdentityContentPinStatus = 'pending';
      if (raw === null) status = 'refused';
      else if (blocked) status = 'blocked';
      else if (pinned) status = 'pinned';
      // attempts and next_try_at come before status, so they read the old
      // status.
      await this.db.execute(
        `insert into ${IDENTITY_CONTENT_PINS_TABLE}
           (cid, principal, kind, named_height, replaced_at, status, attempts,
            next_try_at, last_error, pinned_at, linked_at, updated_at)
         values (:cid, :principal, :kind, :height, null, :status, 0, null,
           :lastError, :pinnedAt, :linkedAt, :nowMs)
         on duplicate key update
           named_height = greatest(named_height, values(named_height)),
           replaced_at = null,
           attempts = if(status in ('released', 'failed'), 0, attempts),
           next_try_at = if(status in ('released', 'failed'), null, next_try_at),
           status = if(status in ('released', 'failed'), values(status), status),
           updated_at = values(updated_at)`,
        {
          ...change,
          cid,
          status,
          lastError: raw === null ? 'not a raw sha2-256 CID' : null,
          pinnedAt: status === 'pinned' ? (pinned?.pinned_at ?? null) : null,
          linkedAt: status === 'pinned' ? (pinned?.linked_at ?? null) : null,
          nowMs
        },
        options
      );
    }
  }

  /**
   * CIDs waiting to be pinned, oldest named first: named now, or replaced
   * within `keepMs`, and not waiting out a failed try.
   */
  async pendingPins(
    limit: number,
    nowMs: number,
    keepMs: number
  ): Promise<string[]> {
    const rows = await this.db.execute<{ cid: string }>(
      `select cid, min(named_height) as height
       from ${IDENTITY_CONTENT_PINS_TABLE}
       where status = 'pending'
         and (next_try_at is null or next_try_at <= :nowMs)
         and (replaced_at is null or replaced_at >= :since)
       group by cid
       order by height asc, cid asc
       limit :limit`,
      { limit, nowMs, since: nowMs - keepMs }
    );
    return rows.map((row) => row.cid);
  }

  /** The CIDs are on the node: every name of them that waited is pinned. */
  async markPinned(cids: readonly string[], nowMs: number): Promise<void> {
    if (!cids.length) return;
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set status = 'pinned', pinned_at = :nowMs, last_error = null,
         next_try_at = null, updated_at = :nowMs
       where cid in (:cids) and status in ('pending', 'failed')`,
      { cids, nowMs }
    );
  }

  /**
   * A try at one CID that didn't pin. `failed` is tried again after
   * `retryAfterMs` times 2 to the tries so far, until `maxAttempts`, then
   * given up (rearmFailed tries it again later). `refused` and `blocked`
   * stay: the same CID always names the same bytes, and a block is lifted
   * by removeBlock.
   */
  async markProblem(
    cid: string,
    status: PinProblemStatus,
    error: string,
    retry: { maxAttempts: number; retryAfterMs: number },
    nowMs: number
  ): Promise<void> {
    // status and next_try_at before attempts: MySQL assigns left to right,
    // so they read the count before this try.
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set status = case
           when :status <> 'failed' then :status
           when attempts + 1 >= :maxAttempts then 'failed'
           else 'pending' end,
         next_try_at = if(:status = 'failed',
           :nowMs + :retryAfterMs * pow(2, least(attempts, 10)), null),
         attempts = attempts + 1,
         last_error = :error, updated_at = :nowMs
       where cid = :cid and status = 'pending'`,
      { cid, status, error: error.slice(0, 200), ...retry, nowMs }
    );
  }

  /**
   * No try counted: the node or the store was out of reach for the whole
   * batch. The CIDs wait until `untilMs`.
   */
  async deferPins(
    cids: readonly string[],
    untilMs: number,
    error: string,
    nowMs: number
  ): Promise<void> {
    if (!cids.length) return;
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set next_try_at = :untilMs, last_error = :error, updated_at = :nowMs
       where cid in (:cids) and status = 'pending'`,
      { cids, untilMs, error: error.slice(0, 200), nowMs }
    );
  }

  /** Gives CIDs given up over `afterMs` ago their tries again. */
  async rearmFailed(nowMs: number, afterMs: number): Promise<void> {
    await this.db.execute(
      `update ${IDENTITY_CONTENT_PINS_TABLE}
       set status = 'pending', attempts = 0, next_try_at = null,
         updated_at = :nowMs
       where status = 'failed' and updated_at < :before`,
      { nowMs, before: nowMs - afterMs }
    );
  }

  /**
   * Marks names replaced before `nowMs - keepMs` as released. A CID is
   * free to unpin only when every name of it is released.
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

  /**
   * Pinned CIDs of a kind not yet linked into the node's announced folder,
   * none on the block list. Only content that passed the watcher's checks
   * is ever pinned (for documents: bytes that decode as one).
   */
  async unlinked(kind: IdentityContentKind, limit: number): Promise<string[]> {
    const rows = await this.db.execute<{ cid: string }>(
      `select p.cid, min(p.pinned_at) as pinned_at
       from ${IDENTITY_CONTENT_PINS_TABLE} p
       where p.kind = :kind and p.status = 'pinned' and p.linked_at is null
         and not exists (select 1 from ${IDENTITY_CONTENT_BLOCKS_TABLE} b
                         where b.cid = p.cid and b.removed_at is null)
       group by p.cid
       order by pinned_at asc, p.cid asc
       limit :limit`,
      { kind, limit }
    );
    return rows.map((row) => row.cid);
  }

  /**
   * Linked CIDs to take out of the announced folder: on the block list, or
   * with every name of them released.
   */
  async toUnlink(kind: IdentityContentKind, limit: number): Promise<string[]> {
    const rows = await this.db.execute<{ cid: string }>(
      `select distinct p.cid
       from ${IDENTITY_CONTENT_PINS_TABLE} p
       where p.kind = :kind and p.linked_at is not null
         and (exists (select 1 from ${IDENTITY_CONTENT_BLOCKS_TABLE} b
                      where b.cid = p.cid and b.removed_at is null)
              or not exists (select 1 from ${IDENTITY_CONTENT_PINS_TABLE} o
                             where o.cid = p.cid
                               and o.status in ('pending', 'pinned', 'failed')))
       order by p.cid asc
       limit :limit`,
      { kind, limit }
    );
    return rows.map((row) => row.cid);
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

  /** Every name of a CID. */
  async findPins(cid: string): Promise<IdentityContentPinEntity[]> {
    return this.db.execute<IdentityContentPinEntity>(
      `select * from ${IDENTITY_CONTENT_PINS_TABLE} where cid = :cid
       order by principal asc`,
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

  /** Include removals so an empty list after unblocking cannot look like the initial list. */
  async blockSequence(): Promise<number> {
    const result = await this.db.oneOrNull<{ latest: number | null }>(
      `select max(coalesce(removed_at, added_at)) as latest from ${IDENTITY_CONTENT_BLOCKS_TABLE}`
    );
    return Number(result?.latest ?? 1);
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

  /** The block list with what moderators see, newest first. */
  async listBlocks(): Promise<IdentityContentBlockEntity[]> {
    return this.db.execute<IdentityContentBlockEntity>(
      `select * from ${IDENTITY_CONTENT_BLOCKS_TABLE}
       where removed_at is null order by added_at desc, cid asc`
    );
  }

  /** A CID's block row, on the list or taken off it. */
  async findBlock(cid: string): Promise<IdentityContentBlockEntity | null> {
    return this.db.oneOrNull<IdentityContentBlockEntity>(
      `select * from ${IDENTITY_CONTENT_BLOCKS_TABLE} where cid = :cid`,
      { cid }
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
         set status = 'pending', attempts = 0, next_try_at = null,
           updated_at = :nowMs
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

  /** The upload that passed is now pinned. */
  async markUploadPinned(id: string, nowMs: number): Promise<void> {
    await this.db.execute(
      `update ${IDENTITY_CONTENT_UPLOADS_TABLE} set pinned_at = :nowMs
       where id = :id`,
      { id, nowMs }
    );
  }

  /**
   * Whether `cid` was uploaded, passed screening and is stored, and isn't
   * on the block list since.
   */
  async passedUpload(cid: string): Promise<boolean> {
    const row = await this.db.oneOrNull<{ id: string }>(
      `select u.id from ${IDENTITY_CONTENT_UPLOADS_TABLE} u
       where u.cid = :cid and u.kind = 'image' and u.verdict = 'pass' and u.pinned_at is not null
         and not exists (select 1 from ${IDENTITY_CONTENT_BLOCKS_TABLE} b
                         where b.cid = u.cid and b.removed_at is null)
       limit 1`,
      { cid }
    );
    return row !== null;
  }

  /** The chain principal (0x and 64 hex) a 6529.io profile maps to. */
  async principalOfProfile(profileId: string): Promise<string | null> {
    const row = await this.db.oneOrNull<{ principal_id: string }>(
      `select principal_id from ${IDENTITY_CHAIN_PRINCIPALS_TABLE}
       where profile_id = :profileId`,
      { profileId }
    );
    return row?.principal_id ?? null;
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
