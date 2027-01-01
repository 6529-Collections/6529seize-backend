import {
  ChainGatewayClient,
  ChainGatewayError
} from '@/chain-gateway/chain-gateway.client';
import {
  ChainFeedBlock,
  ChainRating,
  ChainRatingTotal,
  ChainWalletHistory
} from '@/chain-gateway/chain-gateway.types';
import { isHelpBotCreditCategory } from './help-bot-credit-category';
import { Logger } from '@/logging';
import {
  isOtherChain,
  readWholeBlocks,
  realSleep,
  Sleep
} from './chain-feed-pages';
import {
  IdentityChainMirrorDb,
  MirrorState,
  RatingEventRow,
  RatingEventsCursor,
  RatingLedgerKey,
  RatingLedgerRow
} from './identity-chain-mirror.db';
import { ChainReadRetryLater, messageOf, orRetryLater } from './mirror-errors';
import { isInactive, ProfileIds } from './profile-ids';
import {
  NotifiableRatingEvent,
  notifiableRatingEvents,
  notifyOfRatingEvents,
  RatingEventNotifier
} from './rating-event-notifications';
import { userNotifier } from '@/notifications/user.notifier';
import { ConnectionWrapper } from '@/sql-executor';
import {
  categoryKey,
  ChainRatingChange,
  ledgerKeyOf,
  ledgerRowOfRating,
  proxyGrantOf,
  RATING_EVENT_FAMILIES,
  ratingChangesOf,
  ratingEventOrigin,
  totalIn,
  totalKeyOf,
  writerText
} from './rating-events';

const logger = Logger.get('IDENTITY_CHAIN_RATING_EVENTS');

const PAGE_BLOCKS = 200;
/** Identities a step of a ledger rebuild's walk (the most a page gives). */
const REBUILD_PAGE = 500;
/** Targets whose ratings a rebuild reads at once. */
const REBUILD_READS_AT_ONCE = 8;
/** Runs in a row without moving, behind the identities, before the alarm. */
export const RATING_EVENTS_STUCK_RUNS = 5;
/** Problems listed in a run's report; past these they are only counted. */
const PROBLEMS_LISTED = 50;
/** The longest category name the event log holds. */
const CATEGORY_NAME_MAX = 100;
/**
 * Raters and targets of a page's OPERATION rows the follower maps itself in
 * one try of the page at most; when more are left after some were mapped,
 * the page is read again while time is left, going on from there.
 */
export const RATING_EVENTS_MAPPED_A_PAGE = 200;
/**
 * Gateway reads the proxy step makes in one try of a page at most: a
 * grant, and for a wallet grantee its binding history and its identity.
 * Rows past them are written and notified naming the rater only, and
 * counted in the report, so a page of many proxied ratings still ends.
 */
export const RATING_EVENTS_PROXY_READS_A_PAGE = 100;
/**
 * The proxy step reads nothing once less than this is left of the run. A
 * page that isn't the run's first then waits for the next run (OutOfTime),
 * so a run's end loses no proxy name. The run's first page is written with
 * the rows still unread naming the rater only, counted in the report, so
 * slow proxy reads never hold the follower back. The first page waits too
 * when the run ended before its first proxy read. A first page that
 * reaches the reserve before its first proxy read, but before the
 * deadline, is still written with its rows naming the rater only, so a
 * page whose earlier steps take nearly the whole run still moves on. The
 * reserve is one gateway read's timeout (CHAIN_GATEWAY_TIMEOUT_MS's
 * default), so a read started before it ends by the deadline unless it is
 * retried.
 */
export const RATING_EVENTS_PROXY_WRITE_RESERVE_MS = 10_000;

/**
 * A proxy read past the page's RATING_EVENTS_PROXY_READS_A_PAGE, or on the
 * run's first page once the run is inside
 * RATING_EVENTS_PROXY_WRITE_RESERVE_MS of its deadline.
 */
const PAST_THE_LIMIT = Symbol('past the page limit');
/** A proxy read that failed, already reported. */
const NOT_READ = Symbol('not read');

/**
 * One try's proxy reads: each answer once, the reads left, and whether the
 * run's time stopped them (timeShort).
 */
interface ProxyReads {
  left: number;
  timeShort: boolean;
  readonly answers: Map<string, unknown>;
}

/** The run, as the proxy step's reads see it. */
interface ProxyRun {
  readonly importStart: number | null;
  readonly deadline: number;
  readonly report: RatingEventsReport;
  /** No page written yet this run: this one is written in the reserve. */
  readonly firstPage: boolean;
}

type Gateway = Pick<
  ChainGatewayClient,
  | 'getChanges'
  | 'getState'
  | 'getStatus'
  | 'getRatingTotals'
  | 'getHead'
  | 'listIdentities'
  | 'getRatings'
  | 'getIdentityByPrincipal'
  | 'getIdentityByWallet'
  | 'getMembershipWalletHistory'
  | 'getPtdhGrant'
>;

/** A page's row, with the proxy TDH grant a PTDH_RATE set it through. */
type PageRow = RatingEventRow & { readonly proxy_grant: string | null };

/** The identity sync's profile ids (one ProfileIds for the whole mirror). */
type Ids = Pick<ProfileIds, 'profileIdOf' | 'profileIdForSites'>;

type Db = Pick<
  IdentityChainMirrorDb,
  | 'executeNativeQueriesInTransaction'
  | 'getState'
  | 'saveRatingEventsCursor'
  | 'clearRatingEvents'
  | 'clearRatingLedger'
  | 'profileIdsOfPrincipals'
  | 'profileIdOfPrincipal'
  | 'ratingLedgerOf'
  | 'ratingLedgerTotalsOf'
  | 'writeRatingLedger'
  | 'insertRatingEvents'
  | 'ratingEventsAlreadyWritten'
  | 'undoneOnFailure'
  | 'ratingCategoryNamesOf'
  | 'writeRatingCategories'
>;

export interface RatingEventsReport {
  /** Rating event rows written (a page read again may count again). */
  ratingEvents: number;
  /**
   * The first problems of the run: rating records that couldn't be read
   * (`height:key`), rows written with a value before or a total that may be
   * off, and what stopped the follower for the run.
   */
  ratingEventProblems: string[];
  /** Problems past the listed ones, only counted. */
  ratingEventProblemsLeftOut: number;
  /** Rating records after the import that carry no writer (an old gateway). */
  ratingRecordsWithoutWriter: number;
  /** Where the follower stopped: the next feed height it reads. */
  eventsNextHeight: number | null;
  /**
   * Set when the follower is stuck behind the identities: the run fails
   * once the profile site followers have run.
   */
  ratingEventsStuck?: string;
}

/** A problem for the run's report: the first ones listed, the rest counted. */
export function noteRatingEventProblem(
  report: Pick<
    RatingEventsReport,
    'ratingEventProblems' | 'ratingEventProblemsLeftOut'
  >,
  problem: string
) {
  if (report.ratingEventProblems.length < PROBLEMS_LISTED) {
    report.ratingEventProblems.push(problem);
  } else {
    report.ratingEventProblemsLeftOut++;
  }
}

/** The run's time ran out inside a page: it is dropped, nothing written. */
class OutOfTime extends Error {
  constructor() {
    super('out of time');
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * A page's raters and targets to map went past RATING_EVENTS_MAPPED_A_PAGE
 * after some were mapped: it isn't written, and is read again while the
 * run has time (the next run goes on otherwise).
 */
class MoreToMap extends Error {
  constructor() {
    super('more to map');
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Gateway codes of failures that pass on their own. */
const PASSING_CODES: ReadonlySet<string> = new Set([
  'height_gone',
  'timeout',
  'network',
  'starting',
  'wrong_network'
]);

/**
 * MySQL (and its driver's) codes of failures that pass on their own. With
 * this driver, PROTOCOL_SEQUENCE_TIMEOUT is a new connection's handshake
 * running past the pool's acquireTimeout, and ETIMEDOUT is the TCP connect
 * running past connectTimeout. Queries run without a timeout of their own.
 */
const PASSING_DB_CODES: ReadonlySet<string> = new Set([
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_CON_COUNT_ERROR',
  'ER_OPTION_PREVENTS_STATEMENT',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN'
]);

/**
 * A failure that passes on its own, so the page waits for the next run.
 * Of the gateway: height_gone, timeout, network, starting, wrong_network,
 * 429 or 5xx. Of the database: ER_LOCK_DEADLOCK and ER_LOCK_WAIT_TIMEOUT,
 * ER_CON_COUNT_ERROR (too many connections), ER_OPTION_PREVENTS_STATEMENT
 * (read-only during a failover), PROTOCOL_SEQUENCE_TIMEOUT (a new
 * connection's handshake past the acquire timeout), PROTOCOL_CONNECTION_LOST
 * and PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR, ETIMEDOUT (a connect past its
 * timeout), ECONNREFUSED, ECONNRESET, EPIPE, ENOTFOUND and EAI_AGAIN, and
 * any error the driver marks fatal (its connection is gone). Anything else
 * may fail the same way every run.
 */
function passesOnItsOwn(error: unknown): boolean {
  if (error instanceof ChainGatewayError) {
    return (
      PASSING_CODES.has(error.code) ||
      error.status === 429 ||
      (error.status !== null && error.status >= 500)
    );
  }
  const it = error as { code?: unknown; fatal?: unknown } | null;
  if (it?.fatal === true) return true;
  return typeof it?.code === 'string' && PASSING_DB_CODES.has(it.code);
}

/**
 * A height the gateway no longer holds. The node serves pinned reads of its
 * last views only; a refusal stamped below the height asked is a node that
 * hasn't finalized it yet, not one that dropped it.
 */
function isGoneForGood(error: unknown, height: number): boolean {
  return (
    error instanceof ChainGatewayError &&
    error.code === 'height_gone' &&
    !(error.read !== undefined && error.read.finalizedHeight < height)
  );
}

/**
 * Whether a wallet's binding history shows it bound the same from `height`
 * to the history's read height: 'changed' with a change in that block or
 * after it, 'unknown' when the history isn't exact over that span.
 */
function bindingSince(
  history: ChainWalletHistory,
  height: number
): 'same' | 'changed' | 'unknown' {
  if (history.changes.some((it) => it.height >= height)) return 'changed';
  const exact = history.ranges.some(
    ([from, to]) => from <= height && to >= history.readHeight
  );
  return exact && height <= history.readHeight ? 'same' : 'unknown';
}

/** A proxy not named, logged and reported: the rater alone is named. */
function noteNoProxy(
  report: RatingEventsReport,
  message: string,
  failed = false
) {
  const line = `[RATING EVENTS: ${message}] [NO PROXY NAMED]`;
  if (failed) logger.error(line);
  else logger.warn(line);
  noteRatingEventProblem(report, message);
}

function cursorOf(state: MirrorState): RatingEventsCursor {
  return {
    next: Number(state.events_next_height),
    rebuildHeight:
      state.events_rebuild_height === null
        ? null
        : Number(state.events_rebuild_height),
    rebuildAfter: state.events_rebuild_after,
    goneAt: state.events_gone_at === null ? null : Number(state.events_gone_at),
    stuckRuns: Number(state.events_stuck_runs ?? 0)
  };
}

/**
 * The rating events (identity_chain_rating_events) and their ledger
 * (identity_chain_rating_ledger), from the feed's rating families with
 * their own place in the state (the events_ columns), from the import's
 * start once the import has completed: whole blocks of the mirror's chain,
 * never past the identity sync's place, each page's rows, ledger, category
 * names and place in one transaction. It doesn't wait for the first full
 * sync: the feed goes first in every run of one and moves that place on.
 * So REP and NIC rating rows start once the import completes and the
 * follower reaches its end, normally within a run or two; the rows of
 * ratings made during the import come then.
 *
 * A row gets the profile ids its rater and target are mapped to. For the
 * rows that notify (origin OPERATION), the follower maps a rater or target
 * the identity sync hasn't reached yet itself, with the identity sync's
 * own ProfileIds (so the sync later finds the same id), up to
 * RATING_EVENTS_MAPPED_A_PAGE a try of the page. Other rows, an id that can't be
 * settled yet and one whose mapping fails other than in passing are
 * written without it: the fill (fillRatingEventProfiles) sets it once the
 * identity sync maps it. A notifying row set as the rater's proxy (a
 * PTDH_RATE) also names the identity that set it in its notification,
 * when its profile id is already stored, with at most
 * RATING_EVENTS_PROXY_READS_A_PAGE reads a try of the page (withProxies).
 *
 * Each Rating record of an identity gives a row: the value before, the new
 * one, the total after, the origin from its writer. The value before is
 * the ledger's; a key the follower couldn't read is marked stale, and its
 * next change reads the value from the chain at the height before (origin
 * UNKNOWN when the gateway no longer holds it). The total is the block's
 * RatingTotal record, else the ledger's when none of its rows is stale,
 * else the chain's totals at the height. Nothing comes from 6529.io's
 * ratings, which the identity sync writes at newer heights.
 *
 * A gap in the feed (seen gone on two runs) rebuilds the ledger from the
 * chain's ratings at one pinned height, and the follower goes on from the
 * next one. A read that fails otherwise, or a run's time running out, ends
 * the follower's run before the page is written (reported, not thrown):
 * the page waits. A follower that doesn't move behind the identities for
 * RATING_EVENTS_STUCK_RUNS runs fails the run.
 */
export class RatingEventsFollower {
  /** REP category names by id (a category's name never changes). */
  private readonly categoryNames = new Map<string, string>();
  /** The ids whose names are in identity_chain_rating_categories. */
  private readonly storedCategories = new Set<string>();
  /** The chain the names above are of. */
  private namesChain: string | null = null;
  /**
   * What mapping learned for the page the follower is on (by its first
   * height), until the page is written or the follower moves: the ids
   * named without storing (merged, closing or walletless identities, which
   * aren't read or counted again) and the raters and targets that came back
   * without an id (tried again last, after the ones not tried yet).
   */
  private page: {
    from: number;
    named: Map<string, string>;
    leftUnmapped: Set<string>;
  } | null = null;
  /** Ids were stored for a page in this run (a step on, written or not). */
  private storedForPage = false;

  constructor(
    private readonly gateway: Gateway,
    private readonly db: Db,
    private readonly ids: Ids,
    private readonly now: () => number,
    private readonly sleep: Sleep = realSleep,
    private readonly notifier: RatingEventNotifier = userNotifier
  ) {}

  /** One run of the follower, to the deadline; failures are reported. */
  async follow(
    importStart: number | null,
    importDone: number | null,
    deadline: number,
    report: RatingEventsReport
  ): Promise<void> {
    let withoutWriter = 0;
    let state: MirrorState | null = null;
    this.storedForPage = false;
    try {
      // The state as stored: an identity step that threw leaves the run's
      // copy behind it.
      state = await this.db.getState();
      if (!state) {
        logger.warn('[NO MIRROR STATE YET] [RATING EVENTS WAIT]');
        return;
      }
      await this.read(state, importStart, importDone, deadline, report, (n) => {
        withoutWriter += n;
      });
    } catch (error) {
      const message = messageOf(error);
      logger.error(`[RATING EVENTS WAIT FOR THE NEXT RUN] ${message}`);
      noteRatingEventProblem(report, message);
    } finally {
      report.ratingRecordsWithoutWriter += withoutWriter;
      if (withoutWriter) {
        logger.error(
          `[RATING RECORDS WITHOUT A WRITER AFTER THE IMPORT] [${withoutWriter}] [THEIR ORIGIN IS UNKNOWN: NO NOTIFICATION]`
        );
      }
    }
    if (state) await this.checkProgress(state, report);
  }

  /**
   * Counts the runs the follower didn't move while behind the identities
   * (or in a gap); at RATING_EVENTS_STUCK_RUNS the run fails, so it alarms.
   */
  private async checkProgress(before: MirrorState, report: RatingEventsReport) {
    try {
      const after = await this.db.getState();
      if (!after || after.events_next_height === null) return;
      const was = before.events_next_height === null ? null : cursorOf(before);
      const now = cursorOf(after);
      // Ids stored for a page that waits are a step on: the next run goes
      // on from them. Ids named without storing are kept in memory only.
      const moved =
        this.storedForPage ||
        was === null ||
        now.next > was.next ||
        (now.rebuildHeight !== null &&
          now.rebuildHeight === was.rebuildHeight &&
          now.rebuildAfter !== was.rebuildAfter);
      const behind =
        now.rebuildHeight !== null ||
        now.goneAt !== null ||
        (after.next_height !== null && now.next < Number(after.next_height));
      const stuckRuns = moved || !behind ? 0 : now.stuckRuns + 1;
      if (stuckRuns !== now.stuckRuns) {
        await this.db.saveRatingEventsCursor({ ...now, stuckRuns }, this.now());
      }
      if (stuckRuns >= RATING_EVENTS_STUCK_RUNS) {
        const message = `Rating events stuck at ${now.next} for ${stuckRuns} runs: ${report.ratingEventProblems[0] ?? 'no page written'}`;
        logger.error(`[RATING EVENTS STUCK] ${message}`);
        report.ratingEventsStuck = message;
      }
    } catch (error) {
      const message = messageOf(error);
      logger.error(`[RATING EVENTS PROGRESS NOT SAVED] ${message}`);
      noteRatingEventProblem(report, message);
    }
  }

  private async read(
    state: MirrorState,
    importStart: number | null,
    importDone: number | null,
    deadline: number,
    report: RatingEventsReport,
    countWithoutWriter: (count: number) => void
  ) {
    if (this.namesChain !== state.chain_id) {
      this.forgetNames(state.chain_id);
    }
    report.eventsNextHeight = state.events_next_height;
    // Rows wait for the identity sync's place (set when its first full sync
    // starts), never for that sync to end: the rows that notify map their
    // raters and targets themselves (mapForNotifications).
    if (state.next_height === null) {
      logger.info("[RATING EVENTS WAIT FOR THE IDENTITY SYNC'S PLACE]");
      return;
    }
    const until = Number(state.next_height);
    let cursor: RatingEventsCursor;
    if (state.events_next_height === null) {
      // From the import's start, with nothing left of an earlier start;
      // without one, from a ledger built at the latest finalized height.
      let first: RatingEventsCursor = {
        next: Number(importStart),
        rebuildHeight: null,
        rebuildAfter: null,
        goneAt: null,
        stuckRuns: 0
      };
      if (importStart === null) {
        const head = await this.gateway.getHead(true);
        const pin = Number(head.finalizedHeight);
        logger.error(
          `[NO IMPORT START] [NO RATING EVENTS UP TO ${pin}] [THE LEDGER IS BUILT AT ${pin}]`
        );
        first = { ...first, next: pin + 1, rebuildHeight: pin };
      }
      await this.db.executeNativeQueriesInTransaction(async (conn) => {
        await this.db.clearRatingEvents(conn);
        await this.db.saveRatingEventsCursor(first, this.now(), conn);
      });
      this.forgetNames(state.chain_id);
      cursor = first;
      report.eventsNextHeight = cursor.next;
    } else {
      cursor = cursorOf(state);
    }
    let pagesWritten = 0;
    while (this.now() < deadline) {
      if (cursor.rebuildHeight !== null) {
        cursor = await this.rebuild(cursor, deadline, report);
        report.eventsNextHeight = cursor.next;
        continue;
      }
      const from = cursor.next;
      if (from >= until) break;
      const page = await readWholeBlocks(this.gateway, from, {
        limit: PAGE_BLOCKS,
        families: RATING_EVENT_FAMILIES,
        sleep: this.sleep
      });
      if (!page) {
        cursor = await this.afterGone(cursor);
        if (cursor.rebuildHeight === null) break;
        continue;
      }
      if (page.atHead || page.nextHeight <= from) break;
      if (isOtherChain(state.chain_id, page.network)) {
        logger.warn(
          `[FEED PAGE OF ANOTHER CHAIN] [${page.network}] [NEXT RUN]`
        );
        break;
      }
      const next = Math.min(page.nextHeight, until);
      const blocks = page.blocks.filter((it) => Number(it.height) < next);
      let written: { cursor: RatingEventsCursor; withoutWriter: number };
      try {
        written = await this.writePage(
          blocks,
          from,
          // A page read: a gone seen earlier was a node's.
          { ...cursor, next, goneAt: null },
          importStart,
          importDone,
          deadline,
          report,
          pagesWritten === 0
        );
      } catch (error) {
        if (error instanceof MoreToMap) {
          // Read again while time is left: the ids mapped stay.
          logger.info(`[MORE TO MAP IN THE PAGE AT ${from}] [READ AGAIN]`);
          continue;
        }
        if (!(error instanceof OutOfTime)) throw error;
        logger.warn(`[OUT OF TIME IN THE PAGE AT ${from}] [NEXT RUN]`);
        break;
      }
      pagesWritten++;
      cursor = written.cursor;
      countWithoutWriter(written.withoutWriter);
      report.eventsNextHeight = cursor.next;
    }
  }

  /** Another chain: the names and the page's memory are of the old one. */
  private forgetNames(chainId: string | null) {
    this.categoryNames.clear();
    this.storedCategories.clear();
    this.page = null;
    this.namesChain = chainId;
  }

  /** Throws OutOfTime when the run has no time left for another read. */
  private ensureTime(deadline: number) {
    if (this.now() >= deadline) throw new OutOfTime();
  }

  /**
   * The feed no longer holds the cursor's height. One answer may be a
   * node's: the first time it is noted, and only when the next run finds it
   * gone too is the ledger rebuilt (the rows of the gap are lost).
   */
  private async afterGone(
    cursor: RatingEventsCursor
  ): Promise<RatingEventsCursor> {
    const from = cursor.next;
    const next = await this.nextHeld(from);
    if (next !== null && next <= from) {
      logger.error(
        `[RATING EVENTS: FEED GONE AT ${from}] [STILL HELD] [NEXT RUN]`
      );
      return cursor;
    }
    if (cursor.goneAt !== from) {
      logger.error(
        `[RATING EVENTS: FEED GONE AT ${from}] [TAKEN AS A GAP IF THE NEXT RUN FINDS IT GONE TOO]`
      );
      const seen = { ...cursor, goneAt: from };
      await this.db.saveRatingEventsCursor(seen, this.now());
      return seen;
    }
    return await this.startRebuild(cursor, `FEED GONE AT ${from}`);
  }

  /** The first height at or after `from` the gateway's feed holds. */
  private async nextHeld(from: number): Promise<number | null> {
    const status = await this.gateway.getStatus();
    const ranges = Array.isArray(status?.feed) ? status.feed : [];
    const starts = ranges
      .map((it) => (Array.isArray(it) ? [Number(it[0]), Number(it[1])] : []))
      .filter(
        (it) =>
          it.length === 2 &&
          Number.isSafeInteger(it[0]) &&
          Number.isSafeInteger(it[1]) &&
          it[1] >= from
      )
      .map(([start]) => Math.max(start, from))
      .sort((a, b) => a - b);
    return starts.length ? starts[0] : null;
  }

  /**
   * A ledger rebuild at the latest finalized height, from an empty ledger:
   * the heights from the cursor's to it give no rows.
   */
  private async startRebuild(
    cursor: RatingEventsCursor,
    why: string
  ): Promise<RatingEventsCursor> {
    const head = await this.gateway.getHead(true);
    const pin = Number(head.finalizedHeight);
    logger.error(
      `[RATING EVENTS: ${why}] [NO ROWS FOR HEIGHTS ${cursor.next} TO ${pin}] [THE LEDGER IS REBUILT AT ${pin}]`
    );
    const rebuilding = {
      ...cursor,
      rebuildHeight: pin,
      rebuildAfter: null,
      goneAt: null
    };
    await this.db.executeNativeQueriesInTransaction(async (conn) => {
      await this.db.clearRatingLedger(conn);
      await this.db.saveRatingEventsCursor(rebuilding, this.now(), conn);
    });
    return rebuilding;
  }

  /**
   * Steps of the ledger rebuild: the identities at the pinned height, a
   * page at a time, each with raters giving its ratings there; each step's
   * rows and place in one transaction. Done, the follower goes on from the
   * next height. When the gateway no longer holds the pin, the rebuild
   * starts again at a newer one.
   */
  private async rebuild(
    initial: RatingEventsCursor,
    deadline: number,
    report: RatingEventsReport
  ): Promise<RatingEventsCursor> {
    let cursor = initial;
    const pin = Number(cursor.rebuildHeight);
    const started = this.now();
    let identities = 0;
    const took = () =>
      `[${identities} IDENTITIES IN ${this.now() - started} MS THIS RUN]`;
    while (this.now() < deadline) {
      const rows: (RatingLedgerKey & RatingLedgerRow)[] = [];
      const names = new Map<string, string>();
      let next: string | null;
      try {
        this.ensureTime(deadline);
        const page = await this.gateway.listIdentities({
          height: pin,
          after: cursor.rebuildAfter,
          limit: REBUILD_PAGE
        });
        if (!page) throw new Error(`No identity list at ${pin}`);
        const targets = page.items
          .filter((it) => (it.rep?.raters ?? 0) + (it.nic?.raters ?? 0) > 0)
          .map((it) => it.principalId);
        const lists: ChainRating[][] = [];
        for (let i = 0; i < targets.length; i += REBUILD_READS_AT_ONCE) {
          lists.push(
            ...(await Promise.all(
              targets
                .slice(i, i + REBUILD_READS_AT_ONCE)
                .map((target) => this.ratingsAt(target, pin, deadline))
            ))
          );
        }
        for (const rating of lists.flat()) {
          const row = ledgerRowOfRating(rating, pin);
          if (!row) {
            noteRatingEventProblem(
              report,
              `${pin}: a rating of ${rating.target} not read`
            );
            continue;
          }
          rows.push(row);
          const name = rating.category?.name;
          if (row.matterCode === 1 && typeof name === 'string') {
            names.set(row.category, name);
          }
        }
        next = page.next;
        identities += page.items.length;
      } catch (error) {
        if (error instanceof OutOfTime) {
          logger.info(
            `[RATING LEDGER REBUILD AT ${pin} GOES ON NEXT RUN] ${took()}`
          );
          return cursor;
        }
        if (isGoneForGood(error, pin)) {
          return await this.startRebuild(
            cursor,
            `LEDGER REBUILD AT ${pin} GONE`
          );
        }
        throw error;
      }
      const done = next === null;
      const after: RatingEventsCursor = done
        ? {
            next: pin + 1,
            rebuildHeight: null,
            rebuildAfter: null,
            goneAt: null,
            stuckRuns: cursor.stuckRuns
          }
        : { ...cursor, rebuildAfter: next };
      const stored = Array.from(names.entries())
        .filter(([id]) => !this.storedCategories.has(id))
        .map(([id, name]) => ({ id, name }));
      await this.db.executeNativeQueriesInTransaction(async (conn) => {
        await this.db.writeRatingLedger(rows, [], conn);
        await this.db.writeRatingCategories(stored, conn);
        await this.db.saveRatingEventsCursor(after, this.now(), conn);
      });
      names.forEach((name, id) => {
        this.categoryNames.set(id, name);
        this.storedCategories.add(id);
      });
      cursor = after;
      if (done) {
        logger.info(
          `[RATING LEDGER REBUILT AT ${pin}] [GOING ON FROM ${pin + 1}] ${took()}`
        );
        return cursor;
      }
    }
    logger.info(`[RATING LEDGER REBUILD AT ${pin} GOES ON NEXT RUN] ${took()}`);
    return cursor;
  }

  /** A target's ratings at the pinned height, every page. */
  private async ratingsAt(
    target: string,
    pin: number,
    deadline: number
  ): Promise<ChainRating[]> {
    const all: ChainRating[] = [];
    let after: string | null = null;
    for (;;) {
      this.ensureTime(deadline);
      const page = await this.gateway.getRatings(
        { target },
        { height: pin, after, limit: 500 }
      );
      all.push(...(page?.items ?? []));
      after = page?.next ?? null;
      if (!after) return all;
    }
  }

  /** One page's rows, ledger, names and place, in one transaction. */
  private async writePage(
    blocks: readonly ChainFeedBlock[],
    from: number,
    after: RatingEventsCursor,
    importStart: number | null,
    importDone: number | null,
    deadline: number,
    report: RatingEventsReport,
    firstPage: boolean
  ): Promise<{ cursor: RatingEventsCursor; withoutWriter: number }> {
    const { changes, categoryNames, totals, unreadable } =
      ratingChangesOf(blocks);
    categoryNames.forEach((name, id) => this.categoryNames.set(id, name));
    if (unreadable.length) {
      logger.error(`[RATING RECORDS NOT READ] ${unreadable.join(', ')}`);
      unreadable.forEach((it) => noteRatingEventProblem(report, it));
    }
    await this.loadCategoryNames(changes, deadline);
    const ledger = await this.db.ratingLedgerOf(changes);
    const totalsBefore = await this.db.ratingLedgerTotalsOf(changes);
    const mapped = await this.db.profileIdsOfPrincipals(
      changes.flatMap((it) => [it.rater, it.target])
    );
    // The page's own values and totals as it goes: exact (null when not)
    // and the best guess.
    const values = new Map<string, number>();
    const running = new Map<string, number | null>();
    const rough = new Map<string, number>();
    const set = new Map<string, RatingLedgerKey & RatingLedgerRow>();
    const removed = new Map<string, RatingLedgerKey>();
    const totalsAt = new Map<string, readonly ChainRatingTotal[] | null>();
    const rows: PageRow[] = [];
    let withoutWriter = 0;
    for (const change of changes) {
      const key = ledgerKeyOf(change);
      const totalKey = totalKeyOf(change);
      const row = ledger.get(key);
      if (change.value === null) {
        // A value it can't read: the key's next change reads the value
        // before from the chain, and the target's total isn't exact.
        const prior = values.get(key) ?? row?.value ?? 0;
        values.delete(key);
        removed.delete(key);
        set.set(key, {
          ...change,
          value: prior,
          height: change.height,
          stale: true
        });
        running.set(totalKey, null);
        continue;
      }
      const ledgerOld = set.get(key)?.value ?? row?.value ?? 0;
      let old: number | null;
      if (values.has(key)) {
        old = values.get(key)!;
      } else if (set.get(key)?.stale || row?.stale) {
        this.ensureTime(deadline);
        old = await this.valueBefore(change);
      } else {
        old = row?.value ?? 0;
      }
      const known = old !== null;
      const before = old ?? ledgerOld;
      values.set(key, change.value);
      if (change.value === 0) {
        set.delete(key);
        removed.set(key, change);
      } else {
        removed.delete(key);
        set.set(key, {
          ...change,
          value: change.value,
          height: change.height,
          stale: false
        });
      }
      const changed = !known || before !== change.value;
      // The block's own total, else the ledger's when none of its rows is
      // stale, else the chain's at the height.
      const base = running.has(totalKey)
        ? (running.get(totalKey) ?? null)
        : this.ledgerTotal(totalsBefore.get(totalKey));
      const roughBase =
        rough.get(totalKey) ?? totalsBefore.get(totalKey)?.total ?? 0;
      let total: number | null =
        totals.get(change.height)?.get(totalKey) ??
        (base !== null && known ? base + change.value - before : null);
      if (total === null && changed) {
        this.ensureTime(deadline);
        total = await this.totalAt(change, totalsAt);
        if (total === null) {
          noteRatingEventProblem(
            report,
            `${change.height}: a total that may be off`
          );
        }
      }
      const guess = total ?? roughBase + change.value - before;
      running.set(totalKey, total);
      rough.set(totalKey, guess);
      const importOnly = importDone !== null && change.height < importDone;
      if (!importOnly && !change.writer && change.byImport !== true) {
        withoutWriter++;
      }
      if (!changed) continue;
      const name = this.nameOf(change);
      if (name === null) {
        noteRatingEventProblem(
          report,
          `${change.height}: no name for the category ${change.categoryId}`
        );
        continue;
      }
      if (change.matter === 'REP' && isHelpBotCreditCategory(name)) continue;
      if (!known) {
        noteRatingEventProblem(
          report,
          `${change.height}: the value before is not known (origin UNKNOWN)`
        );
      }
      if (name.length > CATEGORY_NAME_MAX) {
        noteRatingEventProblem(
          report,
          `${change.height}: the category name of ${change.categoryId} cut to ${CATEGORY_NAME_MAX} characters`
        );
      }
      rows.push({
        height: change.height,
        block_time_ms: change.blockTimeMs,
        rater_principal: change.rater,
        rater_profile_id: mapped.get(change.rater) ?? null,
        target_principal: change.target,
        target_profile_id: mapped.get(change.target) ?? null,
        matter: change.matter,
        matter_category: name.slice(0, CATEGORY_NAME_MAX),
        old_rating: before,
        new_rating: change.value,
        total_after: guess,
        // The import's own heights are the import's; a value before that
        // can't be known notifies no one.
        origin: !known
          ? 'UNKNOWN'
          : importOnly
            ? 'IMPORT'
            : ratingEventOrigin(change.writer, change.byImport),
        by_import: change.byImport === true,
        writer: writerText(change.writer),
        proxy_grant: proxyGrantOf(change)
      });
    }
    await this.mapForNotifications(
      rows,
      mapped,
      from,
      after.next - 1,
      deadline,
      report
    );
    const named = rows.map((it) => ({
      ...it,
      rater_profile_id: mapped.get(it.rater_principal) ?? null,
      target_profile_id: mapped.get(it.target_principal) ?? null
    }));
    const names = this.unstoredNames(changes, categoryNames);
    // A proxy is named by its stored profile id only: one named for the
    // page without storing it (page.named) is read again.
    const stored = new Map(
      Array.from(mapped).filter(([it]) => !this.page?.named.has(it))
    );
    const notifiable = await this.withProxies(
      notifiableRatingEvents(named, this.now()),
      stored,
      { importStart, deadline, report, firstPage }
    );
    const written = await this.db.executeNativeQueriesInTransaction(
      async (conn) => {
        await this.db.writeRatingLedger(
          Array.from(set.values()),
          Array.from(removed.values()),
          conn
        );
        await this.db.writeRatingCategories(names, conn);
        // Only the rows written now notify: a row already there has.
        const already = notifiable.length
          ? await this.db.ratingEventsAlreadyWritten(notifiable, conn)
          : new Set<number>();
        const count = await this.db.insertRatingEvents(named, this.now(), conn);
        await this.notify(
          notifiable.filter((_, i) => !already.has(i)),
          conn,
          report
        );
        await this.db.saveRatingEventsCursor(after, this.now(), conn);
        return count;
      }
    );
    names.forEach((it) => this.storedCategories.add(it.id));
    this.page = null;
    report.ratingEvents += written;
    return { cursor: after, withoutWriter };
  }

  /**
   * The page's notifications, in its transaction, each in a savepoint: one
   * that fails is undone, reported and skipped, so it never holds the
   * ratings back. A failure that passes on its own (a lock wait, a lost
   * connection) and a deadlock, which ends the transaction, fail the page:
   * it is written, and notifies, on the next run.
   */
  private async notify(
    rows: readonly NotifiableRatingEvent[],
    conn: ConnectionWrapper<any>,
    report: RatingEventsReport
  ) {
    const failed = await notifyOfRatingEvents(
      rows,
      this.notifier,
      conn,
      async (step) => {
        const undone = await this.db.undoneOnFailure(
          'rating_event_notification',
          conn,
          step
        );
        if (undone && passesOnItsOwn(undone.error)) throw undone.error;
        return undone;
      }
    );
    for (const { row, error } of failed) {
      const message = `${row.height}: the notification of ${row.target_profile_id} not sent: ${messageOf(error)}`;
      logger.error(`[RATING EVENTS: ${message}]`);
      noteRatingEventProblem(report, message);
    }
  }

  /**
   * The raters and targets of the page's OPERATION rows that aren't mapped
   * yet, named into `mapped` as the identity sync names them, at most
   * RATING_EVENTS_MAPPED_A_PAGE: those not tried yet first (in the rows'
   * order), then those that came back without an id on an earlier try of
   * the page. Ids named without storing on an earlier try of the page are
   * taken from memory, not read or counted again. Each identity is read at
   * one finalized height at or past the page's last block. The page isn't
   * written when the deadline comes before one (OutOfTime: the next run goes
   * on), or when some are left untried after at least one was newly named
   * (MoreToMap: it is read again while time is left; each try names more,
   * so it ends). The ids stored so far stay stored, a step on for the stuck
   * count. Those that can't be mapped now are left to the fill.
   *
   * The identity sync maps with the same ProfileIds, never at the same
   * time: within a run the follower runs after the identity steps, and the
   * delegations loop runs one Lambda at a time (reserved concurrency 1). A
   * principal both map gets one id all the same: profileIdOf reads the
   * mapping first, and reads it again after a duplicate insert.
   */
  private async mapForNotifications(
    rows: readonly RatingEventRow[],
    mapped: Map<string, string>,
    from: number,
    lastHeight: number,
    deadline: number,
    report: RatingEventsReport
  ) {
    if (this.page?.from !== from) {
      this.page = { from, named: new Map(), leftUnmapped: new Set() };
    }
    const page = this.page;
    page.named.forEach((profileId, principal) => {
      if (!mapped.has(principal)) mapped.set(principal, profileId);
    });
    const unmapped = Array.from(
      new Set(
        rows
          .filter((it) => it.origin === 'OPERATION')
          .flatMap((it) => [it.rater_principal, it.target_principal])
      )
    ).filter((it) => !mapped.has(it));
    if (!unmapped.length) return;
    const tried = [
      ...unmapped.filter((it) => !page.leftUnmapped.has(it)),
      ...unmapped.filter((it) => page.leftUnmapped.has(it))
    ].slice(0, RATING_EVENTS_MAPPED_A_PAGE);
    this.ensureTime(deadline);
    const head = await this.gateway.getHead();
    const height = Math.max(Number(head.finalizedHeight), lastHeight);
    let named = 0;
    for (const principal of tried) {
      this.ensureTime(deadline);
      const id = await this.profileIdAt(principal, height, report);
      if (id === null) {
        page.leftUnmapped.add(principal);
        continue;
      }
      mapped.set(principal, id.profileId);
      named++;
      if (id.stored) this.storedForPage = true;
      else page.named.set(principal, id.profileId);
    }
    const untried = unmapped.length - tried.length;
    if (untried && named) {
      logger.info(
        `[RATING EVENTS: ${named} RATERS AND TARGETS MAPPED FOR NOTIFICATIONS] [${untried} NOT TRIED YET: THE PAGE IS READ AGAIN]`
      );
      throw new MoreToMap();
    }
    logger.info(
      `[RATING EVENTS: ${named} RATERS AND TARGETS MAPPED FOR NOTIFICATIONS] [${unmapped.length - named} LEFT FOR THE FILL]`
    );
  }

  /**
   * The notifying rows, each a PTDH_RATE's with the profile id of the
   * identity that set it as the rater's proxy (proxy_profile_id), so the
   * notification names the proxy as well as the rater. A row keeps no
   * proxy when the grant's grantor isn't the row's rater, when the grant
   * or the wallet grantee can't say who set it (proxyPrincipalOf), when
   * that identity has no profile id stored yet (nothing is stored here),
   * when it is the rater's own profile, past the page's
   * RATING_EVENTS_PROXY_READS_A_PAGE reads or, on the run's first page,
   * once less than RATING_EVENTS_PROXY_WRITE_RESERVE_MS of the run is left
   * (counted), and on a failed read, of the chain or of the stored profile
   * id. All are reported but three, which name no one quietly: an identity
   * with no profile id stored yet, the rater's own profile, and a wallet
   * grantee bound to no identity. The notification goes out all the same,
   * naming the rater only. A later page that reaches the reserve isn't
   * written (OutOfTime: the next run names its proxies), nor is the first
   * page when the run ended before its first proxy read. `stored` holds
   * profile ids already read as stored.
   */
  private async withProxies(
    rows: readonly (PageRow & NotifiableRatingEvent)[],
    stored: ReadonlyMap<string, string>,
    run: ProxyRun
  ): Promise<NotifiableRatingEvent[]> {
    const reads: ProxyReads = {
      left: RATING_EVENTS_PROXY_READS_A_PAGE,
      timeShort: false,
      answers: new Map()
    };
    const profiles = new Map<string, string | null>(stored);
    let pastTheLimit = 0;
    const result: NotifiableRatingEvent[] = [];
    for (const row of rows) {
      const { proxy_grant: grantId, ...event } = row;
      const principal =
        grantId === null
          ? null
          : await this.proxyPrincipalOf(grantId, row, reads, run);
      if (principal === PAST_THE_LIMIT) pastTheLimit++;
      if (principal === null || principal === PAST_THE_LIMIT) {
        result.push(event);
        continue;
      }
      if (!profiles.has(principal)) {
        profiles.set(
          principal,
          await this.storedProfileIdOf(principal, run.report)
        );
      }
      const proxyProfileId = profiles.get(principal) ?? null;
      result.push(
        proxyProfileId === null || proxyProfileId === row.rater_profile_id
          ? event
          : { ...event, proxy_profile_id: proxyProfileId }
      );
    }
    if (pastTheLimit) {
      const message = reads.timeShort
        ? `rows naming the rater only, with less than ${RATING_EVENTS_PROXY_WRITE_RESERVE_MS / 1000} s of the run left for proxy reads: ${pastTheLimit}`
        : `rows naming the rater only past the page's limit of ${RATING_EVENTS_PROXY_READS_A_PAGE} proxy reads: ${pastTheLimit}`;
      logger.warn(`[RATING EVENTS: ${message}]`);
      noteRatingEventProblem(run.report, message);
    }
    return result;
  }

  /**
   * A proxy's stored profile id, or null when none is stored. A failed
   * read is reported and names no proxy: the rating is written all the
   * same.
   */
  private async storedProfileIdOf(
    principal: string,
    report: RatingEventsReport
  ): Promise<string | null> {
    try {
      return await this.db.profileIdOfPrincipal(principal);
    } catch (error) {
      noteNoProxy(
        report,
        `the profile id of proxy ${principal} not read: ${messageOf(error)}`,
        true
      );
      return null;
    }
  }

  /**
   * The principal of the identity that set a PTDH_RATE row as the rater's
   * proxy: the grant's grantee identity, or for a wallet grantee the
   * identity holding the wallet (walletProxyOf). The grant is read at the
   * latest finalized height: its grantor and grantee never change, but one
   * revoked, lapsed or ended and settled before the read is gone (reported).
   * Null with no proxy to name; PAST_THE_LIMIT once the page's reads are
   * used.
   */
  private async proxyPrincipalOf(
    grantId: string,
    row: PageRow,
    reads: ProxyReads,
    run: ProxyRun
  ): Promise<string | null | typeof PAST_THE_LIMIT> {
    const grant = await this.proxyRead(
      reads,
      `grant ${grantId}`,
      `proxy TDH grant ${grantId}`,
      run,
      async () => {
        const it = await this.gateway.getPtdhGrant(grantId);
        if (!it) {
          noteNoProxy(
            run.report,
            `proxy TDH grant ${grantId} gone before it was read: no proxy named`
          );
        }
        return it;
      }
    );
    if (grant === PAST_THE_LIMIT) return grant;
    if (grant === NOT_READ || grant === null) return null;
    const rater = row.rater_principal;
    if (grant.grantor.toLowerCase() !== rater.toLowerCase()) {
      noteNoProxy(
        run.report,
        `proxy TDH grant ${grantId} has grantor ${grant.grantor}, not the rater ${rater}`,
        true
      );
      return null;
    }
    const { grantee } = grant;
    if (grantee.kind === 'identity') {
      return grantee.principalId?.toLowerCase() ?? null;
    }
    if (!grantee.wallet) return null;
    return await this.walletProxyOf(
      grantee.wallet.toLowerCase(),
      row.height,
      reads,
      run
    );
  }

  /**
   * The principal of the identity holding a wallet grantee, read at the
   * height its binding history was read at, when that history shows the
   * wallet bound the same from the rating's block on. A wallet bound again
   * since, or a history that can't tell, names no one (reported): a
   * rebound wallet never names an identity that didn't set the rating.
   */
  private async walletProxyOf(
    wallet: string,
    height: number,
    reads: ProxyReads,
    run: ProxyRun
  ): Promise<string | null | typeof PAST_THE_LIMIT> {
    const history = await this.proxyRead(
      reads,
      `history ${wallet}`,
      `the binding history of proxy TDH wallet ${wallet}`,
      run,
      () =>
        this.gateway.getMembershipWalletHistory(wallet, {
          noBindingsBefore: run.importStart
        })
    );
    if (history === PAST_THE_LIMIT) return history;
    if (history === NOT_READ) return null;
    const since = history ? bindingSince(history, height) : 'unknown';
    if (!history || since !== 'same') {
      noteNoProxy(
        run.report,
        since === 'changed'
          ? `proxy TDH wallet ${wallet} bound again at or after ${height}: no proxy named`
          : `proxy TDH wallet ${wallet}: its binding history can't tell from ${height}: no proxy named`
      );
      return null;
    }
    const holder = await this.proxyRead(
      reads,
      `holder ${wallet} ${history.readHeight}`,
      `the identity of proxy TDH wallet ${wallet}`,
      run,
      async () => {
        const it = await this.gateway.getIdentityByWallet(wallet, {
          height: history.readHeight
        });
        // Checked inside the read: an identity without a principal id is
        // a failed read (reported), never a throw that holds the page back.
        if (it && typeof it.principalId !== 'string') {
          throw new Error('an identity without a principal id');
        }
        return it;
      }
    );
    if (holder === PAST_THE_LIMIT) return holder;
    if (holder === NOT_READ || holder === null) return null;
    return holder.principalId.toLowerCase();
  }

  /**
   * One read of the proxy step, once a try of the page for its key: the
   * answer is kept, and a failure is logged and reported once (NOT_READ).
   * PAST_THE_LIMIT once the try's reads are used. From the first read
   * asked for with less than RATING_EVENTS_PROXY_WRITE_RESERVE_MS of the
   * run left, a page that isn't the run's first waits for the next run
   * (OutOfTime). So does the run's first page when the run ended before the
   * try's first proxy read, as it does past the deadline at any other step.
   * Otherwise the first page gets PAST_THE_LIMIT and no read after it
   * (timeShort), so it is written.
   */
  private async proxyRead<T>(
    reads: ProxyReads,
    key: string,
    what: string,
    run: ProxyRun,
    read: () => Promise<T>
  ): Promise<T | typeof NOT_READ | typeof PAST_THE_LIMIT> {
    if (reads.answers.has(key)) {
      return reads.answers.get(key) as T | typeof NOT_READ;
    }
    if (reads.left <= 0) return PAST_THE_LIMIT;
    const now = this.now();
    if (now >= run.deadline - RATING_EVENTS_PROXY_WRITE_RESERVE_MS) {
      const noReadYet = reads.left === RATING_EVENTS_PROXY_READS_A_PAGE;
      if (!run.firstPage || (noReadYet && now >= run.deadline)) {
        throw new OutOfTime();
      }
      reads.left = 0;
      reads.timeShort = true;
      return PAST_THE_LIMIT;
    }
    reads.left--;
    let answer: T | typeof NOT_READ;
    try {
      answer = await read();
    } catch (error) {
      noteNoProxy(run.report, `${what} not read: ${messageOf(error)}`, true);
      answer = NOT_READ;
    }
    reads.answers.set(key, answer);
    return answer;
  }

  /**
   * A principal's profile id as the identity sync gives it: an active
   * identity's mapping (stored now if needed, as applyIdentity does); a
   * merged, closing or walletless one's id named without storing it, as
   * syncTargetRatings names such a rater. A failure that passes on its own
   * throws: the page waits for the next run (one that keeps coming back
   * holds it, and the stuck alarm calls a person). Otherwise null, and
   * the row is written without the id, for the fill: when the chain has no
   * such identity, when its id can't be settled yet (ChainReadRetryLater, as
   * a founder wait, or an answer another node may give), and on any other
   * failure, which may come back every run (reported with the principal:
   * the identity sync isolates such an identity the same way).
   */
  private async profileIdAt(
    principal: string,
    height: number,
    report: RatingEventsReport
  ): Promise<{ profileId: string; stored: boolean } | null> {
    try {
      const identity = await orRetryLater(() =>
        this.gateway.getIdentityByPrincipal(principal, { height })
      );
      if (!identity) {
        logger.warn(
          `[RATING EVENTS: NO IDENTITY ${principal} AT ${height}] [LEFT FOR THE FILL]`
        );
        return null;
      }
      if (isInactive(identity)) {
        return {
          profileId: (await this.ids.profileIdForSites(identity)).profileId,
          stored: false
        };
      }
      // Stored only when it had no mapping before: one already there is no
      // step on for the stuck alarm.
      const had = await this.db.profileIdOfPrincipal(
        identity.principalId.toLowerCase()
      );
      return {
        profileId: had ?? (await this.ids.profileIdOf(identity)),
        stored: had === null
      };
    } catch (error) {
      if (error instanceof ChainReadRetryLater) {
        logger.warn(
          `[RATING EVENTS: ${principal} NOT SETTLED YET] [${error.reason}] [LEFT FOR THE FILL]`
        );
        return null;
      }
      if (passesOnItsOwn(error)) throw error;
      const message = `${principal} not mapped: ${messageOf(error)}`;
      logger.error(`[RATING EVENTS: ${message}] [LEFT FOR THE FILL]`);
      noteRatingEventProblem(report, message);
      return null;
    }
  }

  /** The ledger's total when none of its rows is stale; else null. */
  private ledgerTotal(
    entry: { total: number; stale: number } | undefined
  ): number | null {
    if ((entry?.stale ?? 0) > 0) return null;
    return entry?.total ?? 0;
  }

  /**
   * The rating's value at the height before the change, from the chain (0
   * when it had none); null when the gateway no longer holds that height or
   * the value can't be read. Any other error (a node that hasn't finalized
   * the height yet among them) ends the run: the page waits.
   */
  private async valueBefore(change: ChainRatingChange): Promise<number | null> {
    const height = change.height - 1;
    try {
      const record = await this.gateway.getState<{
        value?: unknown;
        valueFields?: { value?: unknown } | null;
      }>(change.stateKey, { height });
      if (!record || record.value === null) return 0;
      const value = Number(record.valueFields?.value);
      return Number.isSafeInteger(value) ? value : null;
    } catch (error) {
      if (!isGoneForGood(error, height)) throw error;
      logger.warn(
        `[RATING ${change.stateKey} AT ${height} GONE] [ORIGIN UNKNOWN]`
      );
      return null;
    }
  }

  /**
   * The change's total from the chain's totals of its target read at the
   * block's height (one read a target and height a page); null when the
   * gateway no longer holds that height or the total can't be read. Any
   * other error ends the run before the page is written: the block waits.
   */
  private async totalAt(
    change: ChainRatingChange,
    read: Map<string, readonly ChainRatingTotal[] | null>
  ): Promise<number | null> {
    const key = `${change.height}:${change.target}`;
    if (!read.has(key)) {
      try {
        const answer = await this.gateway.getRatingTotals(change.target, {
          height: change.height
        });
        read.set(key, Array.isArray(answer) ? answer : null);
      } catch (error) {
        if (!isGoneForGood(error, change.height)) throw error;
        logger.warn(
          `[RATING TOTALS AT ${change.height} GONE] [A TOTAL FROM THE LEDGER]`
        );
        read.set(key, null);
      }
    }
    const totals = read.get(key);
    return totals ? totalIn(totals, change) : null;
  }

  /** The REP category's name ('' for NIC); null when the chain has none. */
  private nameOf(change: ChainRatingChange): string | null {
    if (change.categoryId === null) return '';
    return this.categoryNames.get(change.categoryId) ?? null;
  }

  /**
   * Names of the page's categories not known yet: the stored ones, else the
   * chain's. A category the chain has no name for leaves its rows out; a
   * read that fails ends the run before the page is written.
   */
  private async loadCategoryNames(
    changes: readonly ChainRatingChange[],
    deadline: number
  ) {
    const missing = Array.from(
      new Set(
        changes
          .map((it) => it.categoryId)
          .filter((it): it is string => !!it && !this.categoryNames.has(it))
      )
    );
    if (!missing.length) return;
    const stored = await this.db.ratingCategoryNamesOf(missing);
    stored.forEach((name, id) => {
      this.categoryNames.set(id, name);
      this.storedCategories.add(id);
    });
    for (const id of missing) {
      if (this.categoryNames.has(id)) continue;
      this.ensureTime(deadline);
      const record = await this.gateway.getState<{
        valueFields?: { name?: unknown } | null;
      }>(categoryKey(id));
      const name = record?.valueFields?.name;
      if (typeof name === 'string') this.categoryNames.set(id, name);
      else logger.warn(`[CATEGORY ${id} HAS NO NAME ON THE CHAIN]`);
    }
  }

  /** The page's category names not stored yet. */
  private unstoredNames(
    changes: readonly ChainRatingChange[],
    fromBlocks: Map<string, string>
  ): { id: string; name: string }[] {
    const ids = new Set<string>(fromBlocks.keys());
    changes.forEach((it) => {
      if (it.categoryId) ids.add(it.categoryId);
    });
    return Array.from(ids).flatMap((id) => {
      const name = this.categoryNames.get(id);
      return name !== undefined && !this.storedCategories.has(id)
        ? [{ id, name }]
        : [];
    });
  }
}
