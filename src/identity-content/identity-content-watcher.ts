import { ChainGatewayClient } from '@/chain-gateway/chain-gateway.client';
import {
  readWholeBlocks,
  Sleep
} from '@/identity-chain-mirror/chain-feed-pages';
import {
  PROFILE_FAMILY,
  toChange
} from '@/identity-chain-mirror/profile-site-port';
import { RELAUNCH_ALLOWED_ENV } from '@/identity-chain-mirror/identity-chain-mirror.service';
import {
  IdentityContentDb,
  NamedContent,
  PinProblemStatus,
  WatchPosition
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
/** Pinning starts only with this much of the budget left. */
export const PIN_MIN_MS = 40_000;
/** Fetches stop this long before the deadline, leaving it to the add. */
export const ADD_RESERVE_MS = 20_000;
/** Tries before a document that can't be fetched or added is given up. */
export const MAX_PIN_ATTEMPTS = 5;
/** The wait after a document's first failed try; it doubles each try. */
export const RETRY_AFTER_MS = 5 * 60 * 1000;
/** The wait after an add that failed as a whole: no try is counted. */
export const OUTAGE_WAIT_MS = 5 * 60 * 1000;
/** Documents given up are tried again this long after. */
export const REARM_FAILED_MS = 24 * 60 * 60 * 1000;

export type WatcherDb = Pick<
  IdentityContentDb,
  | 'getWatchPosition'
  | 'setWatchPosition'
  | 'setWatchError'
  | 'applyNamed'
  | 'pendingPins'
  | 'markPinned'
  | 'markProblem'
  | 'deferPins'
  | 'rearmFailed'
  | 'release'
  | 'blockedOf'
  | 'executeNativeQueriesInTransaction'
>;

export type WatcherGateway = Pick<
  ChainGatewayClient,
  'getChanges' | 'getDocument' | 'getMembership' | 'getHead'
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
  /** Not tried for lack of time, or after the add failed as a whole. */
  readonly deferred: number;
}

/**
 * How a document that didn't pin is recorded: `deferred` not at all,
 * `unavailable` as a wait with no try counted.
 */
export function problemStatus(
  kind: PinProblemKind
): PinProblemStatus | 'deferred' | 'unavailable' {
  switch (kind) {
    case 'missing':
    case 'failed':
      return 'failed';
    case 'deferred':
    case 'unavailable':
      return kind;
    default:
      return 'refused';
  }
}

const NO_PINS = {
  asked: 0,
  pinned: 0,
  blocked: 0,
  failed: 0,
  refused: 0,
  deferred: 0
};

/**
 * Keeps the profile documents the chain names pinned on 6529's IPFS node:
 * reads the Profile writes (family 0x0104) on from where it stopped,
 * records which document each identity names now and which it replaced,
 * then pins what waits, through the same checks as the first run plus one:
 * only bytes that decode as a CE ProfileDoc.v1 are pinned, since anyone
 * can name any bytes. Nothing it starts outlasts its budget. A replaced
 * document stays pinned 30 days; after that it is marked released, and
 * only unpinned once the node has a route for it.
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

  /**
   * One pass within `budgetMs`. A failure is recorded in the watch state
   * (the cursor stays where the failing step starts) and thrown.
   */
  async run({ budgetMs }: { budgetMs: number }): Promise<WatchReport> {
    try {
      return await this.pass(budgetMs);
    } catch (error) {
      await this.deps.db
        .setWatchError(
          PROFILE_DOCS_WATCH,
          error instanceof Error ? error.message : String(error),
          this.now()
        )
        .catch(() => undefined);
      throw error;
    }
  }

  private async pass(budgetMs: number): Promise<WatchReport> {
    const deadline = this.now() + budgetMs;
    const start = await this.startPosition();
    const read = await this.readPages(start, deadline - budgetMs / 2);
    const nowMs = this.now();
    await this.deps.db.release(nowMs, KEEP_REPLACED_MS);
    await this.deps.db.rearmFailed(nowMs, REARM_FAILED_MS);
    const pins =
      this.deps.pinner && deadline - this.now() >= PIN_MIN_MS
        ? await this.pinPending(this.deps.pinner, deadline)
        : NO_PINS;
    return { fromHeight: start.nextHeight, ...read, ...pins };
  }

  /**
   * Where to read from: the saved height on the same chain, else the
   * identity import's start. Another chain than the saved one stops the
   * watcher, unless a relaunch is allowed; then it starts again. A new or
   * changed position is saved before reading.
   */
  private async startPosition(): Promise<WatchPosition> {
    const saved = await this.deps.db.getWatchPosition(PROFILE_DOCS_WATCH);
    const position = await this.positionFrom(saved);
    if (
      saved === null ||
      saved.nextHeight !== position.nextHeight ||
      saved.chainId !== position.chainId
    ) {
      await this.deps.db.setWatchPosition(
        PROFILE_DOCS_WATCH,
        position,
        this.now()
      );
    }
    return position;
  }

  private async positionFrom(
    saved: WatchPosition | null
  ): Promise<WatchPosition> {
    const head = await this.deps.gateway.getHead(true);
    const chainId = head.network?.toLowerCase() ?? null;
    if (saved !== null) {
      if (saved.chainId === null || chainId === null) {
        return {
          nextHeight: saved.nextHeight,
          chainId: saved.chainId ?? chainId
        };
      }
      if (saved.chainId === chainId) return saved;
      if (process.env[RELAUNCH_ALLOWED_ENV] !== 'true') {
        throw new Error(
          `The gateway serves another chain (${chainId}) than the watcher's (${saved.chainId})`
        );
      }
    }
    const membership = await this.deps.gateway.getMembership();
    const start = (membership as { import?: { startHeight?: unknown } } | null)
      ?.import?.startHeight;
    if (
      typeof start !== 'number' ||
      !Number.isSafeInteger(start) ||
      start < 0
    ) {
      throw new Error('The gateway gives no identity import start height');
    }
    return { nextHeight: start, chainId };
  }

  /**
   * Reads and records Profile writes until the head or `readUntil`; each
   * page with its cursor in one transaction.
   */
  private async readPages(
    from: WatchPosition,
    readUntil: number
  ): Promise<{ nextHeight: number; atHead: boolean; changes: number }> {
    let height = from.nextHeight;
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
            await this.deps.db.setWatchPosition(
              PROFILE_DOCS_WATCH,
              { nextHeight: Math.max(next, height), chainId: from.chainId },
              nowMs,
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

  /**
   * Pins what waits, by `deadline`: fetches start only until the add's
   * reserve, and the add is neither sent nor waited for past the deadline.
   */
  private async pinPending(
    pinner: Pick<IpfsAddPinner, 'pin'>,
    deadline: number
  ) {
    const nowMs = this.now();
    const cids = await this.deps.db.pendingPins(
      PIN_BATCH,
      nowMs,
      KEEP_REPLACED_MS
    );
    const retry = {
      maxAttempts: MAX_PIN_ATTEMPTS,
      retryAfterMs: RETRY_AFTER_MS
    };
    const blocked = await this.deps.db.blockedOf(cids);
    for (const cid of Array.from(blocked)) {
      await this.deps.db.markProblem(
        cid,
        'blocked',
        'on the block list',
        retry,
        nowMs
      );
    }
    const wanted = cids.filter((cid) => !blocked.has(cid));
    const report = await pinProfileDocs(wanted, {
      source: { get: (cid) => this.deps.gateway.getDocument(cid) },
      pinner,
      strictDocs: true,
      fetchUntilMs: deadline - ADD_RESERVE_MS,
      addUntilMs: deadline,
      now: this.now
    });
    let failed = 0;
    let refused = 0;
    let deferred = 0;
    const notPinned = new Set<string>();
    const unavailable: string[] = [];
    for (const problem of report.problems) {
      notPinned.add(problem.cid);
      const status = problemStatus(problem.kind);
      if (status === 'deferred') {
        deferred++;
        continue;
      }
      if (status === 'unavailable') {
        deferred++;
        unavailable.push(problem.cid);
        continue;
      }
      if (status === 'failed') failed++;
      else refused++;
      await this.deps.db.markProblem(
        problem.cid,
        status,
        problem.reason,
        retry,
        this.now()
      );
    }
    if (unavailable.length) {
      const reason =
        report.problems.find((it) => it.kind === 'unavailable')?.reason ?? '';
      const at = this.now();
      await this.deps.db.deferPins(
        unavailable,
        at + OUTAGE_WAIT_MS,
        `the add failed as a whole: ${reason}`,
        at
      );
    }
    const pinned = wanted.filter((cid) => !notPinned.has(cid));
    await this.deps.db.markPinned(pinned, this.now());
    return {
      asked: cids.length,
      pinned: pinned.length,
      blocked: blocked.size,
      failed,
      refused,
      deferred
    };
  }
}
