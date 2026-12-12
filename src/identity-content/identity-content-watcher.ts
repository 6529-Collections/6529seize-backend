import { ChainGatewayClient } from '@/chain-gateway/chain-gateway.client';
import {
  readWholeBlocks,
  Sleep
} from '@/identity-chain-mirror/chain-feed-pages';
import {
  PROFILE_FAMILY,
  toChange
} from '@/identity-chain-mirror/profile-site-port';
import {
  IdentityContentDb,
  NamedContent,
  PinProblemStatus
} from '@/identity-content/identity-content.db';
import { IpfsAddPinner } from '@/identity-content/ipfs-add-pinner';
import {
  PinProblemKind,
  pinProfileDocs
} from '@/identity-content/pin-profile-docs';
import { KEEP_REPLACED_MS } from '@/identity-content/profile-doc-cids';

/** The watch state row of the profile document watcher. */
export const PROFILE_DOCS_WATCH = 'profile_docs';

/** Blocks asked for in one read of the feed. */
const FEED_READ_BLOCKS = 20;
/** Documents taken up for pinning in one pass: one add request. */
const PIN_BATCH = 200;
/**
 * Pinning starts only with this much of the budget left: one add of a
 * batch, with the add API's waits for its rate limit.
 */
export const PIN_MIN_MS = 90_000;
/** Tries before a document that can't be fetched or added is given up. */
export const MAX_PIN_ATTEMPTS = 5;

export type WatcherDb = Pick<
  IdentityContentDb,
  | 'getWatchHeight'
  | 'setWatchHeight'
  | 'applyNamed'
  | 'pendingPins'
  | 'markPinned'
  | 'markProblem'
  | 'release'
  | 'blockedOf'
  | 'executeNativeQueriesInTransaction'
>;

export type WatcherGateway = Pick<
  ChainGatewayClient,
  'getChanges' | 'getDocument' | 'getMembership'
>;

export interface WatchReport {
  readonly fromHeight: number;
  readonly nextHeight: number;
  readonly atHead: boolean;
  /** Profile writes read. */
  readonly changes: number;
  /** Documents taken up for pinning. */
  readonly asked: number;
  readonly pinned: number;
  readonly blocked: number;
  readonly failed: number;
  readonly refused: number;
}

/** How a document that didn't pin is recorded. */
export function problemStatus(kind: PinProblemKind): PinProblemStatus {
  switch (kind) {
    case 'missing':
    case 'failed':
      return 'failed';
    default:
      return 'refused';
  }
}

/**
 * Keeps the profile documents the chain names pinned on 6529's IPFS node:
 * reads the Profile writes (family 0x0104) on from where it stopped,
 * records which document each identity names now and which it replaced,
 * then pins what waits, through the same checks as the first run. A
 * replaced document stays pinned 30 days; after that it is marked
 * released, and only unpinned once the node has a route for it.
 */
export class IdentityContentWatcher {
  private readonly now: () => number;

  constructor(
    private readonly deps: {
      readonly db: WatcherDb;
      readonly gateway: WatcherGateway;
      /** Null when no IPFS API is set: it records, and pins nothing. */
      readonly pinner: Pick<IpfsAddPinner, 'pin'> | null;
      readonly now?: () => number;
      readonly sleep?: Sleep;
    }
  ) {
    this.now = deps.now ?? Date.now;
  }

  async run({ budgetMs }: { budgetMs: number }): Promise<WatchReport> {
    const deadline = this.now() + budgetMs;
    const fromHeight = await this.startHeight();
    const read = await this.readFeed(fromHeight, deadline - budgetMs / 2);
    await this.deps.db.release(this.now(), KEEP_REPLACED_MS);
    const pins =
      this.deps.pinner && deadline - this.now() >= PIN_MIN_MS
        ? await this.pinPending(this.deps.pinner)
        : { asked: 0, pinned: 0, blocked: 0, failed: 0, refused: 0 };
    return { fromHeight, ...read, ...pins };
  }

  private async startHeight(): Promise<number> {
    const saved = await this.deps.db.getWatchHeight(PROFILE_DOCS_WATCH);
    if (saved !== null) return saved;
    const membership = await this.deps.gateway.getMembership();
    const start = Number(
      (membership as { import?: { startHeight?: unknown } } | null)?.import
        ?.startHeight
    );
    if (!Number.isSafeInteger(start) || start < 0) {
      throw new Error('The gateway gives no identity import start height');
    }
    return start;
  }

  /** Reads and records Profile writes until the head or `readUntil`. */
  private async readFeed(
    fromHeight: number,
    readUntil: number
  ): Promise<{ nextHeight: number; atHead: boolean; changes: number }> {
    let height = fromHeight;
    let changes = 0;
    for (;;) {
      if (this.now() > readUntil) {
        return { nextHeight: height, atHead: false, changes };
      }
      const read = await readWholeBlocks(this.deps.gateway, height, {
        limit: FEED_READ_BLOCKS,
        families: [PROFILE_FAMILY],
        sleep: this.deps.sleep
      });
      if (!read) {
        throw new Error(
          `/v1/feed: the gateway no longer holds height ${height}`
        );
      }
      const named: NamedContent[] = [];
      for (const block of read.blocks) {
        for (const record of block.records) {
          if (record.family.toLowerCase() !== PROFILE_FAMILY) continue;
          const change = toChange(block, record);
          if (!change) continue;
          named.push({
            principal: change.principal,
            kind: 'profile_doc',
            cid: change.doc_cid,
            height: change.height,
            timeMs: change.time_ms
          });
        }
      }
      const next = read.nextHeight;
      if (named.length || next !== height) {
        const nowMs = this.now();
        await this.deps.db.executeNativeQueriesInTransaction(
          async (connection) => {
            await this.deps.db.applyNamed(named, nowMs, connection);
            await this.deps.db.setWatchHeight(
              PROFILE_DOCS_WATCH,
              next,
              nowMs,
              null,
              connection
            );
          }
        );
      }
      changes += named.length;
      if (read.atHead || next <= height) {
        return {
          nextHeight: Math.max(next, height),
          atHead: read.atHead,
          changes
        };
      }
      height = next;
    }
  }

  private async pinPending(pinner: Pick<IpfsAddPinner, 'pin'>) {
    const nowMs = this.now();
    const pending = await this.deps.db.pendingPins(
      PIN_BATCH,
      nowMs,
      KEEP_REPLACED_MS
    );
    const cids = pending.map((pin) => pin.cid);
    const blocked = await this.deps.db.blockedOf(cids);
    for (const cid of Array.from(blocked)) {
      await this.deps.db.markProblem(
        cid,
        'blocked',
        'on the block list',
        MAX_PIN_ATTEMPTS,
        nowMs
      );
    }
    const wanted = cids.filter((cid) => !blocked.has(cid));
    const report = await pinProfileDocs(wanted, {
      source: { get: (cid) => this.deps.gateway.getDocument(cid) },
      pinner
    });
    let failed = 0;
    let refused = 0;
    const notPinned = new Set<string>();
    for (const problem of report.problems) {
      notPinned.add(problem.cid);
      const status = problemStatus(problem.kind);
      if (status === 'failed') failed++;
      else refused++;
      await this.deps.db.markProblem(
        problem.cid,
        status,
        problem.reason,
        MAX_PIN_ATTEMPTS,
        this.now()
      );
    }
    const pinned = wanted.filter((cid) => !notPinned.has(cid));
    await this.deps.db.markPinned(pinned, this.now());
    return {
      asked: cids.length,
      pinned: pinned.length,
      blocked: blocked.size,
      failed,
      refused
    };
  }
}
