import { ChainGatewayClient } from '@/chain-gateway/chain-gateway.client';
import {
  readWholeBlocks,
  Sleep
} from '@/identity-chain-mirror/chain-feed-pages';
import {
  PROFILE_FAMILY,
  ProfileSiteChange,
  toChange
} from '@/identity-chain-mirror/profile-site-port';

/** A replaced profile document is kept pinned this long. */
export const KEEP_REPLACED_MS = 30 * 24 * 60 * 60 * 1000;

/** Blocks asked for in one read of the feed (halved when too large). */
const FEED_READ_BLOCKS = 20;

interface Current {
  readonly cid: string | null;
  readonly height: number;
}

/**
 * The profile documents the chain has named, from its Profile writes
 * (family 0x0104) in height order: each identity's current one, and each
 * one replaced or erased with the time it stopped being current.
 */
export class ProfileDocHistory {
  private readonly current = new Map<string, Current>();
  private readonly replacedAt = new Map<string, number>();
  private lastHeight = -1;

  /** A Profile write; writes come in height order. */
  apply(change: ProfileSiteChange): void {
    const before = this.current.get(change.principal);
    if (before && before.height > change.height) return;
    if (before?.cid && before.cid !== change.doc_cid) {
      this.replacedAt.set(before.cid, change.time_ms);
    }
    this.current.set(change.principal, {
      cid: change.doc_cid,
      height: change.height
    });
    this.lastHeight = Math.max(this.lastHeight, change.height);
  }

  /** The highest height a write came from; -1 before any. */
  get throughHeight(): number {
    return this.lastHeight;
  }

  /** Identities whose Profile record names a document now. */
  get identities(): number {
    let count = 0;
    this.current.forEach(({ cid }) => {
      if (cid) count++;
    });
    return count;
  }

  /** The documents the chain names now. */
  liveCids(): Set<string> {
    const live = new Set<string>();
    this.current.forEach(({ cid }) => {
      if (cid) live.add(cid);
    });
    return live;
  }

  /**
   * What to keep pinned at `nowMs`: every live document, and each replaced
   * one for `keepMs` after it was replaced. `expired` counts the replaced
   * documents past that.
   */
  toKeep(
    nowMs: number,
    keepMs = KEEP_REPLACED_MS
  ): { live: string[]; replaced: string[]; expired: number } {
    const live = this.liveCids();
    const replaced: string[] = [];
    let expired = 0;
    this.replacedAt.forEach((at, cid) => {
      if (live.has(cid)) return;
      if (nowMs - at <= keepMs) replaced.push(cid);
      else expired++;
    });
    return { live: Array.from(live), replaced, expired };
  }
}

export type FeedGateway = Pick<ChainGatewayClient, 'getChanges'>;

/**
 * Reads the Profile writes from `fromHeight` to the finalized head into
 * `history`. Answers the next height to read, so a later pass goes on from
 * there. A height the feed no longer holds throws the client's `gone`.
 */
export async function readProfileDocHistory(
  gateway: FeedGateway,
  fromHeight: number,
  history: ProfileDocHistory,
  opts: {
    readonly deadline?: number;
    readonly now?: () => number;
    readonly sleep?: Sleep;
  } = {}
): Promise<{ nextHeight: number; atHead: boolean }> {
  const now = opts.now ?? Date.now;
  let height = fromHeight;
  for (;;) {
    if (opts.deadline !== undefined && now() > opts.deadline) {
      return { nextHeight: height, atHead: false };
    }
    const read = await readWholeBlocks(gateway, height, {
      limit: FEED_READ_BLOCKS,
      families: [PROFILE_FAMILY],
      sleep: opts.sleep
    });
    if (!read) {
      throw new Error(`/v1/feed: the gateway no longer holds height ${height}`);
    }
    for (const block of read.blocks) {
      for (const record of block.records) {
        if (record.family.toLowerCase() !== PROFILE_FAMILY) continue;
        const change = toChange(block, record);
        if (change) history.apply(change);
      }
    }
    if (read.atHead || read.nextHeight <= height) {
      return {
        nextHeight: read.atHead ? read.nextHeight : height,
        atHead: read.atHead
      };
    }
    height = read.nextHeight;
  }
}
