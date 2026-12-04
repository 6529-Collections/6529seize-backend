import { createHash } from 'node:crypto';
import {
  ChainGatewayClient,
  chainGatewayClient,
  ChainGatewayError
} from '@/chain-gateway/chain-gateway.client';
import {
  ChainDelegation,
  ChainFeedBlock,
  ChainFeedRecord,
  ChainIdentity,
  ChainRating
} from '@/chain-gateway/chain-gateway.types';
import { USE_CASE_PRIMARY_ADDRESS } from '@/constants';
import { isHelpBotCreditCategory } from './help-bot-credit-category';
import { Logger } from '@/logging';
import { ConnectionWrapper } from '@/sql-executor';
import {
  DelegationRowWrite,
  identityChainMirrorDb,
  IdentityChainMirrorDb,
  MirrorRetry,
  KeyColumns,
  MirrorState,
  NO_RETRY,
  numberOrNull,
  ParkedIdentity,
  RatingRowWrite
} from './identity-chain-mirror.db';
import {
  noteRatingEventProblem,
  RatingEventsFollower
} from './rating-events-follower';
import {
  CHAIN_BLOCK_BASE,
  ChainIdentityView,
  consolidationKeyOf,
  membershipChangeOf,
  NEVER_EXPIRES,
  planIdentity
} from './identity-plan';
import {
  MEMBERSHIP_CHANGE_HANDLERS,
  MembershipChange,
  MembershipChangeHandler
} from './membership-change';
import {
  GatewayProfileSitePort,
  ProfileSiteFollower
} from './profile-site-port';
import { IdentityChainLookups } from './identity-chain-lookups';
import { HEX20, HEX32 } from './wallet-bindings';
import { WalletBindingsFollower } from './wallet-bindings-follower';
import {
  allPages,
  isOtherChain,
  readWholeBlocks,
  realSleep,
  Sleep
} from './chain-feed-pages';
import {
  ChainReadRetryLater,
  DuplicateKey,
  duplicateEntryOf,
  duplicateKeyOf,
  isMissingTable,
  messageOf
} from './mirror-errors';
import { covers, isInactive, ProfileIds } from './profile-ids';

export { covers, isInactive };
import { toDelegationRow } from './delegation-rows';
import {
  decodeProfileDoc,
  isImportedProfileDoc,
  strictInteger,
  ProfileDocFields,
  ProfileDocTally,
  toProfileDocFields
} from './profile-doc';

const logger = Logger.get('IDENTITY_CHAIN_MIRROR');

/**
 * Orders strings by UTF-16 code units, as the default sort and the `>` the
 * walk resumes with both do: the resume point and the order must agree.
 */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * 6529.io's consolidation keys held four wallets (varchar 200) before the
 * widening migration; the mirror reads the live width at each run and falls
 * back to this.
 */
export const MAX_CONSOLIDATION_KEY_LENGTH = 200;
const FEED_PAGE_BLOCKS = 200;
/** Past this many keys to try again, a full sync is quicker. */
const RETRY_LIMIT = 10_000;
/** A parked identity's error message is kept to this many characters. */
const PARKED_MESSAGE_LENGTH = 2_000;
/**
 * A parked identity is tried again this long after it last failed, also
 * with no change seen (its digests can't see every cause: a key of more
 * than one column, a table outside the ones counted, a value the message
 * cut, a race).
 */
const PARKED_RETRY_MS = 24 * 60 * 60 * 1000;
/** While any identity is parked, one error line names them this often. */
const PARKED_ALERT_MS = 24 * 60 * 60 * 1000;
/** The daily line names this many parked identities at most. */
const PARKED_NAMED = 50;
/** At most this many keys are tried again in one run. */
const RETRY_BATCH = 500;
/** During a full sync, the feed's share of each run (it goes first). */
const FEED_SHARE_IN_FULL_SYNC = 0.4;
/** A level sweep's share of a run (it goes before the identities). */
const LEVEL_SWEEP_SHARE = 0.25;
/** Identities per page of the chain's level ranking. */
const LEVEL_PAGE = 500;
/**
 * A feed page's keys (identities, rating targets, wallets) written in one
 * go at most; the rest go to the retry list.
 */
const PAGE_KEYS = 2_000;
/**
 * A pinned height is served about 13 minutes: a page's writes stop well
 * before (the rest are tried again).
 */
const PIN_WINDOW_MS = 8 * 60 * 1000;
/**
 * Rating event rows written in the last day get profile ids once mapped;
 * every row, whenever written, until a first full sync has ended and one
 * whole pass has run after it (the import's rows wait on that sync, which
 * can take longer than a day).
 */
const RATING_EVENT_FILL_MS = 24 * 60 * 60 * 1000;
/**
 * Rating event ids the fill looks at in one run at most: a whole pass over
 * the first day's rows (the import's few hundred thousand) in one run or
 * two; a pass cut short goes on from there next run.
 */
const RATING_EVENT_FILL_IDS = 500_000;
/** The fill's share of the time left for the rating events. */
const RATING_EVENT_FILL_SHARE = 0.25;
/** The rating events' share of a run (they go last). */
const RATING_EVENTS_SHARE = 0.25;
/**
 * The rating events' time when the identity steps ran into their share (a
 * target with many raters to map has no deadline check): up to this long,
 * never past the run's deadline by more. The delegations loop keeps four
 * minutes after the mirror's budget (re-keying, then the end); this takes
 * at most one of them, and the re-keying sizes its batch to the time left.
 */
const RATING_EVENTS_FLOOR_MS = 60 * 1000;
/** Identities waiting to be retried whose ids a fix of rows can leave out. */
const MAX_WAITING_LEFT_OUT = 500;
/** As many for the levels off the chain each run (it reads each one). */
const MAX_WAITING_EACH_RUN = 50;
/** Chunks of 1,000 rows the levels off the chain take each run. */
const OFF_CHAIN_CHUNKS_A_RUN = 20;
/** Environment flag: a new network id starts the mirror again (test stages). */
export const RELAUNCH_ALLOWED_ENV = 'IDENTITY_CHAIN_MIRROR_RELAUNCH_ALLOWED';
/** A new network id is read this many more times before anything is wiped. */
const NETWORK_CONFIRMATIONS = 2;
const NETWORK_CONFIRM_WAIT_MS = 1_000;
const IDENTITY_PAGE = 200;
/**
 * The delegation use cases the 6529 chain's Delegation records take: 1 to
 * 17, 997 (primary address) and 998 (sub-delegation); a consolidation (999)
 * is an identity there. The gateway lists no use cases, so the full sync
 * walks these.
 */
export const CHAIN_DELEGATION_USE_CASES: readonly number[] = [
  ...Array.from({ length: 17 }, (_, i) => i + 1),
  997,
  998
];
/** ratings.rating is a signed 32-bit int. */
const MAX_RATING = 2_147_483_647;

/**
 * Called by `followProfileSites()`, which the delegations loop runs as its
 * last step, with the profile site index's chain reads; each follows the
 * chain from its own cursor. The profile site index adds its
 * `followProfileCmsChanges` here.
 */
export const PROFILE_SITE_FOLLOWERS: readonly ProfileSiteFollower[] = [];

/** Profiles listed per transaction when the placeholders are listed. */
const PLACEHOLDER_CHUNK = 10_000;
/** The wallet bindings take at most this share of a run's budget. */
const BINDINGS_SHARE = 0.5;
/** The profile site followers' pass ends after this long. */
const FOLLOWERS_BUDGET_MS = 4 * 60 * 1000;

type Gateway = Pick<
  ChainGatewayClient,
  | 'getHead'
  | 'getMembership'
  | 'listMembershipWallets'
  | 'getMembershipWalletHistory'
  | 'getImportedIdentity'
  | 'getMembershipWallet'
  | 'getDocument'
  | 'putDocument'
  | 'listIdentities'
  | 'getIdentityByPrincipal'
  | 'getIdentitiesByWallets'
  | 'getIdentityByLegacyProfileId'
  | 'getProfileDoc'
  | 'getRatings'
  | 'getDelegations'
  | 'getDelegationsOfWallet'
  | 'getChanges'
  | 'getLevelRanking'
  | 'getTdh'
  | 'getState'
  | 'getStatus'
  | 'getRatingTotals'
>;

export interface MirrorRunReport {
  skipped?: 'import_not_complete' | 'network_unsettled';
  /** Why the run stopped early; what it did before is in the report. */
  error?: string;
  mode: 'full_sync' | 'feed' | 'idle';
  identities: number;
  ratingTargets: number;
  delegationWallets: number;
  feedBlocks: number;
  skippedTooManyWallets: string[];
  /** Merged, closing or walletless identities, not written. */
  skippedInactive: string[];
  /** Identities that failed, with why; the rest went on. */
  failed: string[];
  /**
   * Identities whose write hit a duplicate key this run, with why: parked
   * (identity_chain_parked), not in `failed` nor on the retry list.
   */
  parked: string[];
  /** Identities parked at the run's end, skipped until they change. */
  parkedLeft: number;
  /** Keys left to try again next run (principals, targets, wallets). */
  retryLeft: number;
  /** Wallets whose consolidation key changed: re-keyed by the caller. */
  regroupedWallets: string[];
  /** Other profiles whose wallets all joined an identity: left without a row. */
  orphanedProfiles: string[];
  /**
   * Keys of handle-less rows that held some of an identity's wallets
   * without its key, so the identity didn't take their ids.
   */
  handlelessNotAdopted: string[];
  /** AddressBinding changes applied to the wallet bindings. */
  walletBindings: number;
  /** AddressBinding records that could not be read (height:key). */
  bindingProblems: string[];
  /** Where the wallet bindings stopped: the next feed height they read. */
  bindingsNextHeight: number | null;
  docProblems: string[];
  /**
   * Bios left out for being longer than their column (16,000 characters),
   * each also named in `docProblems` and logged.
   */
  biosTooLong: number;
  nextHeight: number | null;
  /** Levels of mapped identities a level sweep gave to write. */
  levelsSwept: number;
  /** The TDH day a level sweep under way is for, when one is. */
  levelSweepDay: number | null;
  /** Why a level sweep stopped early (it goes on next run). */
  levelSweepProblem?: string;
  /** Why the gateway's node says it isn't ready (its state is still read). */
  gatewayNotReady?: string;
  /** Keys a feed page left for later runs (the page's place moved on). */
  deferred: number;
  /** Rating event rows written (a page read again may count again). */
  ratingEvents: number;
  /** The rating events follower's first 50 problems of the run. */
  ratingEventProblems: string[];
  /**
   * The rating events follower hasn't moved for runs while behind: the
   * caller fails the run once the profile site followers have run.
   */
  ratingEventsStuck?: string;
  /** Rating event problems past the listed ones, only counted. */
  ratingEventProblemsLeftOut: number;
  /** Rating records after the import without a writer (an old gateway). */
  ratingRecordsWithoutWriter: number;
  /** The next feed height the rating events follower reads. */
  eventsNextHeight: number | null;
  /** Rating event rows written in the last day given a profile id now mapped. */
  ratingEventsFilled: number;
}

/** A 32-byte word holding an address: 12 zero bytes, then the address. */
const ADDRESS_WORD = /^0x0{24}([0-9a-f]{40})$/;
const PRINCIPAL_FIELD = /principal|rater|target|holder|identity|merged|^p$/i;

function collectHex(
  fields: Record<string, unknown> | null | undefined,
  principals: Set<string>,
  wallets: Set<string>,
  anyHex32: Set<string>
) {
  if (!fields) return;
  for (const [name, raw] of Object.entries(fields)) {
    if (typeof raw !== 'string') continue;
    const value = raw.toLowerCase();
    const word = ADDRESS_WORD.exec(value);
    if (word) {
      wallets.add(`0x${word[1]}`);
    } else if (HEX32.test(value)) {
      anyHex32.add(value);
      if (PRINCIPAL_FIELD.test(name)) principals.add(value);
    } else if (HEX20.test(value)) {
      wallets.add(value);
    }
  }
}

/** A request the gateway refuses as malformed (trying again won't help). */
function isBadRequest(error: unknown): boolean {
  return error instanceof ChainGatewayError && error.code === 'bad_request';
}

/** An answer from another chain's node than the head names. */
function isWrongNetwork(error: unknown): boolean {
  return error instanceof ChainGatewayError && error.code === 'wrong_network';
}

/**
 * A read the page can't use: the gateway no longer (or not yet) holds the
 * pinned height, or answered from another chain's node.
 */
function isHeightGone(error: unknown): boolean {
  return (
    error instanceof ChainGatewayError &&
    (error.code === 'height_gone' || error.code === 'wrong_network')
  );
}

export type RetryKind = keyof MirrorRetry;
type RetrySets = { [kind in RetryKind]: Set<string> };

function emptyRetrySets(): RetrySets {
  return { principals: new Set(), targets: new Set(), wallets: new Set() };
}

function retrySize(retry: MirrorRetry): number {
  return retry.principals.length + retry.targets.length + retry.wallets.length;
}

/**
 * A digest of what a parked identity's write depends on, on the chain: its
 * handle, status, merge, wallets and primary. A new handle, a merge or a
 * change of wallets changes it.
 */
export function chainStateOf(identity: ChainIdentity): string {
  const lower = (it: string | null | undefined) => it?.toLowerCase() ?? null;
  const wallets = identity.wallets
    .map((it) => it.toLowerCase())
    .sort((a, b) => (a < b ? -1 : Number(a > b)));
  return createHash('sha256')
    .update(
      JSON.stringify([
        identity.handle ?? null,
        identity.status ?? null,
        lower(identity.mergedInto),
        wallets,
        lower(identity.primary ?? identity.anchor)
      ])
    )
    .digest('hex');
}

/** The `table.index` a duplicate key message names; null when none. */
function duplicateKeyName(message: string): string | null {
  const entry = duplicateEntryOf(message);
  return entry ? `${entry.table}.${entry.index}` : null;
}

/** Where the mirror is reading: the height and how it got there. */
export interface MirrorAt {
  readonly height: number;
  readonly source: 'FEED' | 'FULL_SYNC';
  /**
   * Each wallet's and principal's own event time in the feed page the write
   * is for (feedEventTimes), when the read is a page; else none.
   */
  readonly times?: FeedEventTimes | null;
}

/**
 * The block time (ms, the feed block's `time`) of the last record in a
 * page that names each wallet and each principal: the event a write for
 * them follows. Per event, not per page, so where a page splits doesn't
 * move a row to the other side of switch-on (address-identity-id.ts).
 */
export interface FeedEventTimes {
  readonly wallets: ReadonlyMap<string, number>;
  readonly principals: ReadonlyMap<string, number>;
}

export function feedEventTimes(
  blocks: readonly ChainFeedBlock[]
): FeedEventTimes {
  const wallets = new Map<string, number>();
  const principals = new Map<string, number>();
  for (const block of blocks) {
    for (const record of block.records) {
      const named = new Set<string>();
      const walletsNamed = new Set<string>();
      collectHex(record.keyFields, named, walletsNamed, new Set());
      collectHex(
        record.valueFields ?? undefined,
        named,
        walletsNamed,
        new Set()
      );
      walletsNamed.forEach((it) => wallets.set(it.toLowerCase(), block.time));
      named.forEach((it) => principals.set(it.toLowerCase(), block.time));
    }
  }
  return { wallets, principals };
}

export interface FeedEffects {
  readonly principals: Set<string>;
  readonly wallets: Set<string>;
  readonly ratingTargets: Set<string>;
  readonly delegationHolders: Set<string>;
}

/**
 * What a page of the change feed touches. Records are read generically:
 * 32-byte ids in principal-like fields are identities, 20-byte values are
 * wallets; rating families mark their principals for a ratings refresh,
 * delegation families their holders for a delegations refresh.
 */
/** The principals a record's fields name as its target. */
function targetsOf(record: ChainFeedRecord): Set<string> {
  const targets = new Set<string>();
  for (const fields of [record.keyFields, record.valueFields]) {
    for (const [name, raw] of Object.entries(fields ?? {})) {
      const value = typeof raw === 'string' ? raw.toLowerCase() : '';
      if (/target/i.test(name) && HEX32.test(value)) targets.add(value);
    }
  }
  return targets;
}

export function feedEffects(records: readonly ChainFeedRecord[]): FeedEffects {
  const effects: FeedEffects = {
    principals: new Set(),
    wallets: new Set(),
    ratingTargets: new Set(),
    delegationHolders: new Set()
  };
  for (const record of records) {
    const principals = new Set<string>();
    const wallets = new Set<string>();
    const anyHex32 = new Set<string>();
    collectHex(record.keyFields, principals, wallets, anyHex32);
    collectHex(record.valueFields ?? undefined, principals, wallets, anyHex32);
    const ids = principals.size ? principals : anyHex32;
    const name = `${record.name ?? ''}`;
    if (/rating/i.test(name)) {
      // A rating moves its target's ratings, totals and level; the rater's
      // rows don't change. Without a field naming the target, every id.
      const targets = targetsOf(record);
      (targets.size ? targets : ids).forEach((it) => {
        effects.ratingTargets.add(it);
        effects.principals.add(it);
      });
    } else if (/delegation/i.test(name)) {
      ids.forEach((it) => effects.delegationHolders.add(it));
      wallets.forEach((it) => effects.delegationHolders.add(it));
      // An identity's `primary` comes from its use case 997 records at the
      // read: the identity is read again (a record that only expires, with
      // no new record, shows at the identity's next change or the next full
      // sync).
      const useCase = Number(
        record.keyFields?.useCase ?? record.valueFields?.useCase
      );
      if (!Number.isFinite(useCase) || useCase === USE_CASE_PRIMARY_ADDRESS) {
        ids.forEach((it) => effects.principals.add(it));
      }
    } else if (/^rater/i.test(name)) {
      // A rater's own records (its budget, when it last rated) change no row
      // of 6529.io's: its ratings come with the Rating records.
    } else {
      ids.forEach((it) => effects.principals.add(it));
      wallets.forEach((it) => effects.wallets.add(it));
    }
  }
  return effects;
}

function toNumber(value: string | number | null | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * The identity mirror: keeps 6529.io's identity tables (profiles,
 * identities, address_consolidation_keys, consolidations as confirmed pairs,
 * delegations, REP and CIC ratings, statements, and the rep/cic/level_raw
 * aggregates) equal to the 6529 chain, read through the gateway at finalized
 * heights. A full sync walks every identity, delegation and pair; between
 * full syncs it follows the gateway's change feed. It writes what the chain
 * says, so a run may repeat another's work safely. Runs must not overlap
 * (the delegations loop runs one at a time): the wallet bindings follow the
 * feed in order.
 */
export class IdentityChainMirror {
  private readonly identities = new Map<string, ChainIdentity | null>();
  private keyWidth = MAX_CONSOLIDATION_KEY_LENGTH;
  /** Keys a run failed to write, saved with the state. */
  private retry: RetrySets = emptyRetrySets();
  /** The keys earlier runs left, tried again once by this run. */
  private leftByEarlierRuns: MirrorRetry = NO_RETRY;
  /**
   * The parked identities (identity_chain_parked), read once a run (null:
   * not yet) and changed with the table.
   */
  private parked: Map<string, ParkedIdentity> | null = null;
  /** The unique keys' columns this run looked up (rowsStateOf). */
  private keyColumns: KeyColumns = new Map();
  /**
   * The finalized height the current page's reads are pinned to, at or past
   * what the page needs (undefined between pages: the client's own).
   */
  private readAt: number | undefined = undefined;
  /** The highest height pinned in this run: no later pin goes below it. */
  private highestPin = 0;
  /** The latest TDH day on the levels of the identities read this run. */
  private seenTdhDay: number | null = null;
  /** The lowest chain height that day was seen at in this run. */
  private seenTdhDayHeight: number | null = null;
  /**
   * The identity import's done height, read at the start of each run: which
   * profile documents are the import's (`isImportedProfileDoc`). Null when
   * the gateway leaves it out: documents are then not applied that run.
   */
  private importDone: number | null = null;
  /** Whether this run has already reported documents held back. */
  private docsHeldBack = false;
  /**
   * Identities whose profile document read failed this run: they stay on
   * the retry list, so a later run applies the document without waiting for
   * their next change. A document not in the store, or held back for an
   * unknown done height, isn't tried again until the identity's next change
   * or a full sync (each is reported in docProblems).
   */
  private readonly docsNotApplied = new Set<string>();
  /** When the current pin was taken. */
  private pinnedAt = 0;
  /**
   * Where the fill of the rating events goes on from, kept in memory only
   * (between warm runs): a cold start begins again from the window's first
   * row.
   */
  private fillAfter: number | null = null;
  /**
   * The fill's pass under way: over every row ('whole', while no full sync
   * has ended; 'whole after a sync', the one pass after one has), or over
   * the last day's.
   */
  private fillPass: 'whole' | 'whole after a sync' | 'day' = 'whole';
  /**
   * A whole pass has run since a full sync ended (in memory: a cold start
   * runs one again, cheap by primary key).
   */
  private filledWholeLog = false;
  /**
   * This run's identity sync read the feed to its head, and no page of a
   * full sync was refused after that.
   */
  private caughtUp = false;
  private readonly ids: ProfileIds;
  private readonly bindings: WalletBindingsFollower;
  private readonly events: RatingEventsFollower;

  constructor(
    private readonly gateway: Gateway = chainGatewayClient,
    private readonly db: IdentityChainMirrorDb = identityChainMirrorDb,
    private readonly now: () => number = () => Date.now(),
    private readonly membershipHandlers: readonly MembershipChangeHandler[] = MEMBERSHIP_CHANGE_HANDLERS,
    private readonly profileSiteFollowers: readonly ProfileSiteFollower[] = PROFILE_SITE_FOLLOWERS,
    private readonly sleep: Sleep = realSleep
  ) {
    this.bindings = new WalletBindingsFollower(gateway, db, now, sleep);
    this.ids = new ProfileIds(gateway, db, now);
    // The rating events map the raters and targets of the rows that notify
    // with the identity sync's own ids (after its steps in each run).
    this.events = new RatingEventsFollower(gateway, db, this.ids, now, sleep);
  }

  /** The 6529.io profile id of a chain identity (mapped now if needed). */
  profileIdOf(identity: ChainIdentity): Promise<string> {
    return this.ids.profileIdOf(identity);
  }

  /** The profile id the profile site index files an identity under. */
  profileIdForSites(
    identity: ChainIdentity
  ): Promise<{ profileId: string; imported: boolean }> {
    return this.ids.profileIdForSites(identity);
  }

  /**
   * The profile site index's chain reads, with this mirror's profile ids;
   * past `deadline` a read of changes ends the follower's pass.
   */
  profileSitePort(deadline?: number): GatewayProfileSitePort {
    const lookups = new IdentityChainLookups(this.db, this.gateway);
    return new GatewayProfileSitePort(
      this.gateway,
      (identity) => this.profileIdForSites(identity),
      (wallet, height) => lookups.walletPrincipalAt(wallet, height),
      { deadline, now: this.now }
    );
  }

  private report(): MirrorRunReport {
    return {
      mode: 'idle',
      identities: 0,
      ratingTargets: 0,
      delegationWallets: 0,
      feedBlocks: 0,
      skippedTooManyWallets: [],
      docProblems: [],
      biosTooLong: 0,
      levelsSwept: 0,
      levelSweepDay: null,
      deferred: 0,
      ratingEvents: 0,
      ratingEventProblems: [],
      ratingEventProblemsLeftOut: 0,
      ratingRecordsWithoutWriter: 0,
      eventsNextHeight: null,
      ratingEventsFilled: 0,
      skippedInactive: [],
      failed: [],
      parked: [],
      parkedLeft: 0,
      retryLeft: 0,
      regroupedWallets: [],
      orphanedProfiles: [],
      handlelessNotAdopted: [],
      walletBindings: 0,
      bindingProblems: [],
      bindingsNextHeight: null,
      nextHeight: null
    };
  }

  /**
   * One run. A failure part way is returned in `error` with what the run
   * did before it (wallets it regrouped are re-keyed by the caller either
   * way), not thrown.
   */
  async run({ budgetMs }: { budgetMs: number }): Promise<MirrorRunReport> {
    const report = this.report();
    try {
      await this.runInto(report, budgetMs);
    } catch (error) {
      report.error = messageOf(error);
      logger.error(`[RUN STOPPED] ${report.error}`);
    } finally {
      this.readAt = undefined;
      report.orphanedProfiles.push(...this.ids.takeLeftPlaceholders());
      report.handlelessNotAdopted.push(...this.ids.takeNotAdopted());
    }
    return report;
  }

  /**
   * Wallets the mirror regrouped and whose tables wait to be re-keyed
   * (kept across runs: a run cut short loses none), oldest first.
   */
  async pendingRegroups(limit: number): Promise<string[]> {
    return await this.db.pendingRegroups(limit);
  }

  /** Re-keyed: off the queue, unless queued again since `before`. */
  async regroupsDone(wallets: string[], before: number) {
    await this.db.regroupsDone(wallets, before);
  }

  /** Wallets a re-keying batch took up and didn't finish. */
  async unfinishedRegroups(): Promise<number> {
    return await this.db.unfinishedRegroups();
  }

  /** A re-keying batch takes these wallets up. */
  async regroupsStarted(wallets: string[]) {
    await this.db.regroupsStarted(wallets, this.now());
  }

  private async runInto(report: MirrorRunReport, budgetMs: number) {
    const deadline = this.now() + budgetMs;
    this.identities.clear();
    this.readAt = undefined;
    this.highestPin = 0;
    this.seenTdhDay = null;
    this.seenTdhDayHeight = null;
    this.caughtUp = false;
    // Read again from the table each run: a person may have taken one off.
    this.parked = null;
    this.keyColumns = new Map();
    const loaded = (await this.db.getState()) ?? this.emptyState();
    this.leftByEarlierRuns = loaded.retry;
    this.retry = {
      principals: new Set(loaded.retry.principals),
      targets: new Set(loaded.retry.targets),
      wallets: new Set(loaded.retry.wallets)
    };
    // Before the import gate: a relaunched chain is seen while its import runs.
    const onChain = await this.onThisChain(loaded, report);
    if (!onChain) {
      report.skipped = 'network_unsettled';
      return;
    }
    const state = onChain;
    // No run pins below what an earlier one read (on this chain).
    this.highestPin = state.pin_floor ?? 0;
    const membership = await this.gateway.getMembership();
    const importState = membership?.import as
      | {
          completed?: boolean;
          startHeight?: number | null;
          doneHeight?: number | null;
        }
      | undefined;
    if (!importState?.completed) {
      report.skipped = 'import_not_complete';
      return;
    }
    // Only a whole height counts: anything else (text, "", a negative
    // number or a float) is unknown, and documents are held back.
    this.importDone = strictInteger(importState.doneHeight);
    this.docsHeldBack = false;
    this.docsNotApplied.clear();
    this.ids.setImportHeights(
      numberOrNull(importState.startHeight),
      numberOrNull(importState.doneHeight)
    );
    try {
      await this.syncInto(state, importState, report, budgetMs, deadline);
      // The identity reads' freshness for a run whose identity steps all
      // ended without error and that caught up with the feed's head, also
      // with no page to save; each page saved marked it already.
      if (this.caughtUp) await this.db.markIdentitiesSynced(this.now());
    } finally {
      // The rating events after the identity steps, also when one of them
      // threw; their own failures are reported, never thrown. They get
      // RATING_EVENTS_FLOOR_MS at least, never past the deadline by more.
      const eventsDeadline = Math.max(
        deadline,
        Math.min(
          this.now() + RATING_EVENTS_FLOOR_MS,
          deadline + RATING_EVENTS_FLOOR_MS
        )
      );
      await this.followRatingEvents(importState, eventsDeadline, report);
    }
  }

  /** The run's identity steps, once the import is complete. */
  private async syncInto(
    initial: MirrorState,
    importState: { startHeight?: number | null },
    report: MirrorRunReport,
    budgetMs: number,
    deadline: number
  ) {
    this.keyWidth =
      (await this.db.consolidationKeyWidth()) ?? MAX_CONSOLIDATION_KEY_LENGTH;
    let state = await this.listPlaceholders(initial);
    state = await this.bindings.follow(
      state,
      numberOrNull(importState.startHeight),
      Math.min(deadline, this.now() + budgetMs * BINDINGS_SHARE),
      report
    );
    report.bindingsNextHeight = state.bindings_next_height;
    // The chain's TDH day, so a quiet feed still starts a level sweep; a
    // sweep after a TDH day goes first with its share, so the feed's newer
    // reads come after it.
    await this.readTdhDay();
    state = await this.noteTdhDay(state);
    state = await this.sweepLevels(
      state,
      this.now() + (deadline - this.now()) * LEVEL_SWEEP_SHARE,
      report
    );
    // The identities first (most raters and targets are mapped then), with
    // a share kept for the rating events.
    state = await this.syncIdentities(
      state,
      deadline - budgetMs * RATING_EVENTS_SHARE,
      report
    );
    // Once a full sync has ended, and while none runs: before, every row
    // waits for it.
    if (state.last_full_sync_at !== null) {
      state = await this.stepLevelsOffTheChain(state);
    }
    state = await this.noteTdhDay(state);
    report.levelSweepDay = state.level_sweep_day;
    report.nextHeight = state.next_height;
    report.retryLeft = retrySize(state.retry);
    report.parkedLeft = (await this.parkedList()).size;
    await this.alertParkedDaily();
  }

  /**
   * The profile ids of rating events whose rater or target is mapped since
   * they were written (the import's rows during a first full sync, and rows
   * past the follower's own mapping): every row until a pass has run after
   * a full sync ended, then the last day's; with a share of the time left
   * and a bound of ids a run, a pass going on next run from where it got
   * to. Then the rating events follower (from the stored state, up to the
   * identity sync's place). Failures are reported.
   */
  private async followRatingEvents(
    importState: { startHeight?: number | null; doneHeight?: number | null },
    deadline: number,
    report: MirrorRunReport
  ) {
    try {
      const until =
        this.now() + (deadline - this.now()) * RATING_EVENT_FILL_SHARE;
      const synced = (await this.db.getState())?.last_full_sync_at != null;
      if (!synced) this.filledWholeLog = false;
      if (this.fillAfter === null) {
        // A new pass: over every row until one has run after a full sync
        // ended (rows written before it may have waited more than a day).
        this.fillPass = this.filledWholeLog
          ? 'day'
          : synced
            ? 'whole after a sync'
            : 'whole';
      }
      const fill = await this.db.fillRatingEventProfiles(
        this.fillPass === 'day' ? this.now() - RATING_EVENT_FILL_MS : 0,
        {
          after: this.fillAfter,
          maxIds: RATING_EVENT_FILL_IDS,
          inTime: () => this.now() < until
        }
      );
      this.fillAfter = fill.after;
      if (fill.after === null && this.fillPass === 'whole after a sync') {
        this.filledWholeLog = true;
      }
      report.ratingEventsFilled = fill.filled;
    } catch (error) {
      const message = messageOf(error);
      logger.error(`[RATING EVENT PROFILE IDS NOT FILLED] ${message}`);
      noteRatingEventProblem(report, message);
    }
    await this.events.follow(
      numberOrNull(importState.startHeight),
      numberOrNull(importState.doneHeight),
      deadline,
      report
    );
  }

  /**
   * The identity tables: the change feed, and a full sync while none has
   * ended. A full sync runs the first time and after a relaunch, when the
   * retry list overflows or the feed no longer holds its height (each start
   * clears `last_full_sync_at`), and when a person clears
   * `last_full_sync_at`. Nothing starts one on a timer, so a restart or a
   * deploy doesn't: the feed applies every change, and a full sync takes
   * hours. While one runs, the feed goes first in every run with its share
   * of the time, so the site's changes never wait for it.
   */
  private async syncIdentities(
    initial: MirrorState,
    deadline: number,
    report: MirrorRunReport
  ): Promise<MirrorState> {
    let state = initial;
    if (
      state.sync_phase &&
      state.last_full_sync_at !== null &&
      state.next_height !== null
    ) {
      state = await this.stopTimedFullSync(state);
    }
    if (
      !state.sync_phase &&
      (state.next_height === null || state.last_full_sync_at === null)
    ) {
      state = await this.startFullSync(state);
    }
    if (!state.sync_phase) {
      report.mode = 'feed';
      return await this.followFeed(state, deadline, report);
    }
    report.mode = 'full_sync';
    const feedUntil =
      this.now() + (deadline - this.now()) * FEED_SHARE_IN_FULL_SYNC;
    state = await this.followFeed(state, feedUntil, report);
    return state.sync_phase
      ? await this.continueFullSync(state, deadline, report)
      : state;
  }

  private emptyState(): MirrorState {
    return {
      next_height: null,
      sync_from_height: null,
      sync_phase: null,
      sync_after: null,
      last_full_sync_at: null,
      bindings_next_height: null,
      chain_id: null,
      placeholders_at: null,
      bindings_exact: false,
      levels_tdh_day: null,
      level_sweep_day: null,
      level_sweep_after: null,
      levels_day_height: null,
      sync_use_case: null,
      sync_wallet_after: null,
      pin_floor: null,
      off_chain_after: null,
      events_next_height: null,
      events_rebuild_height: null,
      events_rebuild_after: null,
      events_gone_at: null,
      events_stuck_runs: 0,
      retry: NO_RETRY
    };
  }

  /**
   * Saves the state with the keys left to try again. The save of a page the
   * identity sync wrote (a feed page, a page of a full sync) also marks the
   * identity reads' freshness, in the same statement; its other saves (the
   * chain's first note, the placeholder listing, a full sync's start, level
   * steps, a retry batch) don't, so a run that stops before the feed's head
   * reads fresh only by the pages it wrote.
   */
  private async save(
    state: MirrorState,
    {
      page = false,
      fullSyncTime = false
    }: { page?: boolean; fullSyncTime?: boolean } = {}
  ): Promise<MirrorState> {
    const floor = Math.max(state.pin_floor ?? 0, this.highestPin);
    const saved: MirrorState = {
      ...state,
      pin_floor: floor > 0 ? floor : null,
      retry: {
        principals: Array.from(this.retry.principals),
        targets: Array.from(this.retry.targets),
        wallets: Array.from(this.retry.wallets)
      }
    };
    const now = this.now();
    await this.db.saveState(saved, now, undefined, {
      ...(page ? { identitiesSyncedAt: now } : {}),
      ...(fullSyncTime ? { fullSyncTime } : {})
    });
    return saved;
  }

  // ---------------------------------------------------------------- full sync

  /**
   * Starts a full sync at the gateway's finalized height. The feed goes on
   * from where it is, or, the first time or when the feed no longer holds
   * its place (`feedGone`), from the height after the sync's. It clears
   * `last_full_sync_at` until it ends, which tells it from a full sync an
   * earlier version started (`stopTimedFullSync`).
   */
  private async startFullSync(
    state: MirrorState,
    feedGone = false
  ): Promise<MirrorState> {
    const head = await this.gateway.getHead(true);
    logger.info(`[FULL SYNC FROM HEIGHT ${head.finalizedHeight}]`);
    // The full sync writes everything again: nothing is left to retry.
    this.retry = emptyRetrySets();
    this.leftByEarlierRuns = NO_RETRY;
    return await this.save({
      ...state,
      next_height:
        state.next_height === null || feedGone
          ? head.finalizedHeight + 1
          : state.next_height,
      sync_from_height: head.finalizedHeight,
      sync_phase: 'IDENTITIES',
      sync_after: null,
      sync_use_case: null,
      sync_wallet_after: null,
      last_full_sync_at: null
    });
  }

  /**
   * A full sync under way while `last_full_sync_at` is set was started by
   * an earlier version (mostly its six-hourly timer; also its retry
   * overflow and lost-feed starts, which kept the time): it stops, and the
   * feed goes on from its place. Each identity, wallet and pair the sync
   * wrote was written whole in its own transaction, so nothing is left
   * half-written; the rows it didn't reach stay as the feed keeps them.
   * Keys left to retry before it started (it cleared them) and not reached
   * aren't tried again until they change, and for a lost-feed start the
   * changes in the skipped heights stay unapplied for the rows it didn't
   * reach: a person starts a full sync for those (last_full_sync_at NULL).
   */
  private async stopTimedFullSync(state: MirrorState): Promise<MirrorState> {
    logger.warn(
      `[TIMED FULL SYNC STOPPED] [PHASE ${state.sync_phase}] [AFTER ${state.sync_after ?? '-'}] [FEED FROM HEIGHT ${state.next_height}]`
    );
    return await this.save({
      ...state,
      sync_from_height: null,
      sync_phase: null,
      sync_after: null,
      sync_use_case: null,
      sync_wallet_after: null
    });
  }

  // ---------------------------------------------------------------- chain and placeholders

  /**
   * The chain the mirror reads is named by its network id. On another one
   * (a relaunch, which only test chains have): an empty bindings table, the
   * mappings of identities made on the old chain removed, and a full sync
   * once the new chain's import completes; rows of identities only the old
   * chain had are not deleted. A gateway that gives no network id changes
   * nothing. A new id is read again before anything is wiped, so one answer
   * from a node of another chain doesn't wipe: null (no run) while the
   * answers differ.
   */
  private async onThisChain(
    state: MirrorState,
    report: MirrorRunReport
  ): Promise<MirrorState | null> {
    const head = await this.gateway.getHead(true);
    if (head.ready === false) {
      // Its finalized state is still read: the feed and reads wait for it
      // by height where they need to.
      report.gatewayNotReady = head.notReady ?? 'not ready';
      logger.warn(
        `[GATEWAY NODE NOT READY] [${report.gatewayNotReady}] [READING ITS FINALIZED STATE]`
      );
    }
    const network = head.network?.toLowerCase() ?? null;
    if (network === null || state.chain_id === network) return state;
    if (state.chain_id === null) {
      return await this.save({ ...state, chain_id: network });
    }
    for (let i = 0; i < NETWORK_CONFIRMATIONS; i++) {
      await this.sleep(NETWORK_CONFIRM_WAIT_MS);
      const again = await this.networkNow();
      if (again !== network) {
        logger.warn(
          `[NETWORK UNSETTLED] [${state.chain_id}] [${network}] [${again}] [NEXT RUN]`
        );
        return null;
      }
    }
    if (process.env[RELAUNCH_ALLOWED_ENV] !== 'true') {
      // In production another chain is a misconfiguration: nothing wiped.
      throw new Error(
        `The gateway serves another chain (${network}) than the mirror's (${state.chain_id}); only a stage with ${RELAUNCH_ALLOWED_ENV}=true starts again`
      );
    }
    logger.warn(
      `[ANOTHER CHAIN] [${state.chain_id}] [NOW ${network}] [STARTING AGAIN]`
    );
    // The placeholder list is of 6529.io's profiles: it stays.
    const fresh: MirrorState = {
      ...this.emptyState(),
      chain_id: network,
      placeholders_at: state.placeholders_at
    };
    await this.db.executeNativeQueriesInTransaction(async (conn) => {
      await this.db.clearWalletBindings(conn);
      await this.db.clearChainMadeMappings(conn);
      await this.db.clearLevelHeights(conn);
      await this.db.clearRatingEvents(conn);
      // The old chain's identities: none is parked on the new one.
      await this.db.clearParked(conn);
      // Not fresh: the identity tables are the old chain's until the
      // identity sync runs on the new one.
      await this.db.saveState(fresh, this.now(), conn, {
        identitiesSyncedAt: null
      });
    });
    this.retry = emptyRetrySets();
    this.leftByEarlierRuns = NO_RETRY;
    this.parked = new Map();
    return fresh;
  }

  private async networkNow(): Promise<string | null> {
    return (await this.gateway.getHead(true)).network?.toLowerCase() ?? null;
  }

  /**
   * The placeholder profiles, listed once before the mirror's first write,
   * in chunks. A run cut short lists again from the start (listing is
   * idempotent); the time is saved after the last chunk.
   */
  private async listPlaceholders(state: MirrorState): Promise<MirrorState> {
    if (state.placeholders_at !== null) return state;
    let after: string | null = '';
    while (after !== null) {
      after = await this.db.listPlaceholderProfiles(after, PLACEHOLDER_CHUNK);
    }
    return await this.save({ ...state, placeholders_at: this.now() });
  }

  /**
   * A full sync page the node refused (a pinned height it no longer holds,
   * or reads behind): the run goes on from it next time, and reads fresh by
   * the pages it saved, not as caught up.
   */
  private notCaughtUp(state: MirrorState): MirrorState {
    this.caughtUp = false;
    return state;
  }

  private async continueFullSync(
    initial: MirrorState,
    deadline: number,
    report: MirrorRunReport
  ): Promise<MirrorState> {
    let state = initial;
    const from = Number(state.sync_from_height);
    // Each page reads at one height at or past the sync's own; a height the
    // node no longer holds ends the run, to go on from the page next time.
    const pinned = async (work: () => Promise<void>): Promise<boolean> =>
      (await this.pinReads(from)) && (await this.unlessHeightGone(work));
    while (state.sync_phase === 'IDENTITIES' && this.now() < deadline) {
      const at: MirrorAt = { height: from, source: 'FULL_SYNC' };
      const read: {
        next: string | null;
        last: string | null;
        stopped: boolean;
      } = { next: null, last: null, stopped: false };
      const done = await pinned(async () => {
        const page = await this.gateway.listIdentities({
          after: state.sync_after,
          limit: IDENTITY_PAGE,
          ...this.pin()
        });
        read.next = page?.next ?? null;
        for (const identity of page?.items ?? []) {
          // Out of time, or the pin is getting old: on from this identity
          // next run (the list goes by principal id).
          if (
            this.now() >= deadline ||
            this.now() - this.pinnedAt >= PIN_WINDOW_MS
          ) {
            read.stopped = true;
            return;
          }
          await this.isolated(
            ['principals', 'targets'],
            identity.principalId,
            report,
            async () => {
              await this.applyIdentity(identity, report, at);
              const left = await this.syncTargetRatings(identity, report, at);
              return this.docLeft(identity.principalId) ||
                (identity.mergedInto && this.docLeft(identity.mergedInto))
                ? [...left, 'principals' as const]
                : left;
            }
          );
          read.last = identity.principalId;
        }
      });
      if (!done) return this.notCaughtUp(state);
      if (read.stopped) {
        return read.last === null
          ? state
          : await this.save(
              { ...state, sync_after: read.last },
              { page: true }
            );
      }
      if (!read.next) await this.fixRowsOffTheChain(true);
      state = await this.save(
        read.next
          ? { ...state, sync_after: read.next }
          : { ...state, sync_phase: 'DELEGATIONS', sync_after: null },
        { page: true }
      );
    }
    if (state.sync_phase === 'DELEGATIONS' && this.now() < deadline) {
      state = await this.fullSyncDelegations(state, report, from, deadline);
      if (state.sync_phase === 'DELEGATIONS') return state;
    }
    if (state.sync_phase === 'CONSOLIDATIONS' && this.now() < deadline) {
      if (!(await pinned(() => this.fullSyncPairs(state)))) {
        return this.notCaughtUp(state);
      }
      state = await this.save(
        {
          ...state,
          // The feed went on meanwhile: it is never sent back.
          next_height: Math.max(
            Number(state.next_height ?? 0),
            Number(state.sync_from_height) + 1
          ),
          sync_from_height: null,
          sync_phase: null,
          sync_after: null,
          last_full_sync_at: this.now()
        },
        { page: true, fullSyncTime: true }
      );
      logger.info(`[FULL SYNC DONE] [NEXT HEIGHT ${state.next_height}]`);
    }
    return state;
  }

  /**
   * Each profile site follower, once the identity tables are past a full
   * sync; the delegations loop runs this last. A failure is logged and
   * returned; the others go on.
   */
  async followProfileSites(
    notAfter?: number,
    budgetMs = FOLLOWERS_BUDGET_MS
  ): Promise<string[]> {
    const problems: string[] = [];
    if (!this.profileSiteFollowers.length) return problems;
    if (notAfter !== undefined && this.now() > notAfter) {
      logger.info(
        '[PROFILE SITE FOLLOWERS WAIT FOR THE NEXT RUN] [NO TIME LEFT]'
      );
      return problems;
    }
    // Once a full sync has written the identities, and while none runs
    // (each one clears last_full_sync_at until it ends).
    const state = await this.db.getState();
    if (
      !state ||
      state.last_full_sync_at === null ||
      state.next_height === null
    ) {
      return problems;
    }
    const port = this.profileSitePort(this.now() + budgetMs);
    for (const follower of this.profileSiteFollowers) {
      try {
        await follower(port, {});
      } catch (error) {
        const message = messageOf(error);
        logger.error(`[PROFILE SITE FOLLOWER FAILED] ${message}`);
        problems.push(message);
      }
    }
    return problems;
  }

  private async allIdentities(): Promise<ChainIdentity[]> {
    return await allPages((after) =>
      this.gateway.listIdentities({ after, limit: 500, ...this.pin() })
    );
  }

  /**
   * Every identity's wallet pairs. An identity the mirror doesn't write
   * (merged, closing, too many wallets for a key) keeps the pairs it has.
   */
  private async fullSyncPairs(state: MirrorState) {
    const pairs: { wallet1: string; wallet2: string }[] = [];
    const keep: string[] = [];
    for (const identity of await this.allIdentities()) {
      const wallets = identity.wallets
        .map((it) => it.toLowerCase())
        .sort((a, b) => (a < b ? -1 : Number(a > b)));
      if (
        isInactive(identity) ||
        consolidationKeyOf(wallets).length > this.keyWidth
      ) {
        keep.push(...wallets);
        continue;
      }
      for (let i = 0; i < wallets.length; i++) {
        for (let j = i + 1; j < wallets.length; j++) {
          pairs.push({ wallet1: wallets[i], wallet2: wallets[j] });
        }
      }
    }
    await this.db.executeNativeQueriesInTransaction((conn) =>
      this.db.replaceAllPairs(
        pairs,
        CHAIN_BLOCK_BASE + Number(state.sync_from_height),
        this.now(),
        conn,
        keep
      )
    );
  }

  /**
   * Profiles that are not chain identities keep 6529.io's REP and CIC,
   * without the help bot's credits, and a level of REP + TDH: the REP once a
   * full sync has written every chain identity, the level then and after
   * each level sweep. The profile ids an identity waiting to be retried
   * could have (it may not be mapped yet) are left out; with more than
   * MAX_WAITING_LEFT_OUT of them, it waits for a later time.
   */
  private async fixRowsOffTheChain(repToo: boolean) {
    const leaveOut = await this.idsOfIdentitiesWaiting(MAX_WAITING_LEFT_OUT);
    if (!leaveOut) return;
    const fixed = await this.db.fixRowsOffTheChain({ repToo, leaveOut });
    logger.info(
      `[ROWS OFF THE CHAIN FIXED] [${fixed.rep} REP WITHOUT CREDITS] [${fixed.level} LEVELS]`
    );
  }

  /**
   * The profile ids identities waiting to be retried could have (they may
   * not be mapped yet), and those of parked identities whose mapping
   * failed; null with more than `limit` of them (the fix waits). A parked
   * identity with a profile id is mapped, so the fix leaves it out already.
   */
  private async idsOfIdentitiesWaiting(
    limit: number
  ): Promise<string[] | null> {
    const unmapped = Array.from((await this.parkedList()).values())
      .filter((it) => it.profile_id === null)
      .map((it) => it.principal_id);
    const waiting = Array.from(
      new Set([...Array.from(this.retry.principals), ...unmapped])
    );
    if (waiting.length > limit) {
      logger.warn(
        `[ROWS OFF THE CHAIN NOT FIXED] [${waiting.length} IDENTITIES TO RETRY]`
      );
      return null;
    }
    const ids: string[] = [];
    for (const principal of waiting) {
      try {
        const identity = await this.identity(principal);
        if (identity) ids.push(...(await this.ids.candidateIds(identity)));
      } catch (error) {
        logger.warn(`[ROWS OFF THE CHAIN NOT FIXED] ${messageOf(error)}`);
        return null;
      }
    }
    return ids;
  }

  /**
   * Each run, the next few chunks of the rows off the chain get a level of
   * REP + TDH, so their levels follow 6529.io's TDH days; the place is
   * kept, and the walk starts again from the top at the end.
   */
  private async stepLevelsOffTheChain(
    state: MirrorState
  ): Promise<MirrorState> {
    const leaveOut = await this.idsOfIdentitiesWaiting(MAX_WAITING_EACH_RUN);
    if (!leaveOut) return state;
    const step = await this.db.fixLevelsOffTheChain({
      after: state.off_chain_after ?? '',
      chunks: OFF_CHAIN_CHUNKS_A_RUN,
      leaveOut
    });
    if (step.level) {
      logger.info(`[LEVELS OFF THE CHAIN] [${step.level}]`);
    }
    return await this.save({ ...state, off_chain_after: step.after });
  }

  /**
   * Every delegation of the chain's use cases, one use case at a time, each
   * read at one height at or past `from` and written per wallet for that use
   * case, the wallets in order; the use case and the last wallet written are
   * saved, so a run cut short (the deadline, a height the node no longer
   * holds) goes on from there. Rows of other use cases go once all are
   * done; then the phase moves on.
   */
  private async fullSyncDelegations(
    initial: MirrorState,
    report: MirrorRunReport,
    from: number,
    deadline: number
  ): Promise<MirrorState> {
    let state = initial;
    const useCases = CHAIN_DELEGATION_USE_CASES;
    let index = Math.max(
      0,
      useCases.indexOf(state.sync_use_case ?? useCases[0])
    );
    while (index < useCases.length) {
      if (this.now() >= deadline) return state;
      const useCase = useCases[index];
      if (!(await this.pinReads(from))) return this.notCaughtUp(state);
      const wanted = new Map<string, DelegationRowWrite[]>();
      const read = await this.unlessHeightGone(async () => {
        const records = await allPages((after) =>
          this.gateway.getDelegations(
            { byUseCase: useCase },
            { after, limit: 1000, ...this.pin() }
          )
        );
        for (const record of records) {
          for (const wallet of await this.walletsOfHolder(record)) {
            const row = toDelegationRow(wallet, record);
            if (!row) continue;
            const list = wanted.get(row.from_address) ?? [];
            list.push(row);
            wanted.set(row.from_address, list);
          }
        }
      });
      if (!read) return this.notCaughtUp(state);
      const after = state.sync_wallet_after;
      const wallets = Array.from(
        new Set<string>([
          ...Array.from(wanted.keys()),
          ...(await this.db.walletsWithDelegations(undefined, useCase))
        ])
      )
        .filter((it) => after === null || it > after)
        .sort(compareCodeUnits);
      let last: string | null = null;
      for (const wallet of wallets) {
        if (this.now() >= deadline) {
          return last === null
            ? state
            : await this.save(
                {
                  ...state,
                  sync_use_case: useCase,
                  sync_wallet_after: last
                },
                { page: true }
              );
        }
        await this.db.executeNativeQueriesInTransaction((conn) =>
          this.db.replaceWalletDelegations(
            wallet,
            wanted.get(wallet) ?? [],
            conn,
            useCase
          )
        );
        last = wallet;
        report.delegationWallets++;
      }
      index++;
      state = await this.save(
        {
          ...state,
          sync_use_case: useCases[index] ?? null,
          sync_wallet_after: null
        },
        { page: true }
      );
    }
    await this.db.deleteDelegationsOutside(useCases);
    return await this.save(
      {
        ...state,
        sync_phase: 'CONSOLIDATIONS',
        sync_use_case: null,
        sync_wallet_after: null
      },
      { page: true }
    );
  }

  private async walletsOfHolder(record: ChainDelegation): Promise<string[]> {
    if (record.scope === 'wallet') {
      return [record.holder.toLowerCase()];
    }
    const identity = await this.identity(record.holder);
    return identity?.wallets.map((it) => it.toLowerCase()) ?? [];
  }

  // ---------------------------------------------------------------- levels

  /** The TDH day of an identity's level, at the height it was read. */
  private noteLevel(identity: ChainIdentity | null) {
    this.noteDay(Number(identity?.level?.tdhDay), this.readAt ?? null);
  }

  /**
   * A TDH day seen at a height: the latest day, at the lowest height it was
   * seen at (null: not known).
   */
  private noteDay(day: number, height: number | null) {
    if (!Number.isSafeInteger(day)) return;
    if (day > (this.seenTdhDay ?? -1)) {
      this.seenTdhDay = day;
      this.seenTdhDayHeight = height;
    } else if (
      day === this.seenTdhDay &&
      height !== null &&
      (this.seenTdhDayHeight === null || height < this.seenTdhDayHeight)
    ) {
      this.seenTdhDayHeight = height;
    }
  }

  /**
   * The chain's current TDH day (`/v1/tdh`), once a run, so a quiet feed
   * still starts a sweep. A failure is logged: the identities read still
   * show the day.
   */
  private async readTdhDay() {
    try {
      const answer = await this.gateway.getTdh<{ day?: number }>();
      const height = Number(answer?.read?.height);
      this.noteDay(
        Number(answer?.data?.day),
        Number.isSafeInteger(height) ? height : null
      );
    } catch (error) {
      logger.warn(`[TDH DAY NOT READ] ${messageOf(error)}`);
    }
  }

  /**
   * A level changes with REP (on the feed) and with each TDH day, which
   * the feed carries no record of: a TDH day later than the last one seen,
   * on the identities this run read, starts a level sweep (again from the
   * top when one was under way).
   */
  /** An identity's level at a height; null when the node can't say. */
  private async levelAt(principal: string, height: number) {
    try {
      return (
        (await this.gateway.getIdentityByPrincipal(principal, { height }))
          ?.level ?? null
      );
    } catch (error) {
      if (isHeightGone(error)) return null;
      throw error;
    }
  }

  private async noteTdhDay(state: MirrorState): Promise<MirrorState> {
    const seen = this.seenTdhDay;
    if (seen === null || seen <= (state.levels_tdh_day ?? -1)) return state;
    logger.info(`[TDH DAY ${seen}] [SWEEPING LEVELS]`);
    return await this.save({
      ...state,
      levels_tdh_day: seen,
      levels_day_height: this.seenTdhDayHeight,
      level_sweep_day: seen,
      level_sweep_after: null
    });
  }

  /**
   * The level sweep: the chain's level ranking (its latest finalized
   * state), a page at a time to `until`, each page's level_raw written for
   * the mapped identities in one statement, and the place saved, so it goes
   * on next run. A page ranked below the height the day was first seen at,
   * or with a level of an earlier day, is from a node not there yet: the
   * sweep stops for this run without saving. Each level is the identity's
   * own as the ranking gives it (read again when it doesn't), written only
   * where no later level was. A failure stops it for this run.
   */
  private async sweepLevels(
    initial: MirrorState,
    until: number,
    report: MirrorRunReport
  ): Promise<MirrorState> {
    let state = initial;
    try {
      while (state.level_sweep_day !== null && this.now() < until) {
        const page = await this.gateway.getLevelRanking({
          after: state.level_sweep_after,
          limit: LEVEL_PAGE
        });
        if (isOtherChain(state.chain_id, page.read?.network)) {
          logger.warn(
            `[LEVEL RANKING OF ANOTHER CHAIN] [${page.read?.network}] [NEXT RUN]`
          );
          return state;
        }
        const day = Number(state.level_sweep_day);
        const rankedAt = Number(page.data.rankedAt);
        // Each row's identity is read as of the answer, at or past rankedAt.
        const readAt = Math.max(Number(page.read?.height) || 0, rankedAt);
        if (
          !Number.isSafeInteger(rankedAt) ||
          rankedAt < Number(state.levels_day_height ?? 0)
        ) {
          logger.warn(
            `[LEVEL RANKING AT ${page.data.rankedAt} BEFORE DAY ${day}] [NEXT RUN]`
          );
          return state;
        }
        const rows = page.data.rows;
        const mapped = await this.db.profileIdsOfPrincipals(
          rows.map((it) => it.identity.principalId)
        );
        const levels: { profile_id: string; level_raw: number }[] = [];
        for (const row of rows) {
          const principal = row.identity.principalId.toLowerCase();
          const profileId = mapped.get(principal);
          if (!profileId) continue;
          // Read at the answer's height when it leaves the level out, so
          // every level written is as of readAt.
          const level =
            row.identity.level ?? (await this.levelAt(principal, readAt));
          if (!level) continue;
          if (Number(level.tdhDay) < day) {
            logger.warn(
              `[LEVEL OF DAY ${level.tdhDay} IN THE SWEEP OF DAY ${day}] [NEXT RUN]`
            );
            return state;
          }
          const raw = Number(level.raw);
          if (Number.isFinite(raw)) {
            levels.push({ profile_id: profileId, level_raw: raw });
          }
        }
        await this.db.writeLevels(levels, readAt);
        report.levelsSwept += levels.length;
        if (page.next) {
          state = await this.save({ ...state, level_sweep_after: page.next });
        } else {
          logger.info(`[LEVELS SWEPT FOR TDH DAY ${state.level_sweep_day}]`);
          state = await this.save({
            ...state,
            level_sweep_day: null,
            level_sweep_after: null
          });
          await this.fixRowsOffTheChain(false);
        }
      }
    } catch (error) {
      report.levelSweepProblem = messageOf(error);
      logger.error(`[LEVEL SWEEP STOPPED] ${report.levelSweepProblem}`);
    }
    return state;
  }

  // ---------------------------------------------------------------- the feed

  private async followFeed(
    initial: MirrorState,
    deadline: number,
    report: MirrorRunReport
  ): Promise<MirrorState> {
    let state = initial;
    // A full sync under way writes everything again anyway.
    const tooManyToRetry = (it: MirrorState) =>
      !it.sync_phase && retrySize(it.retry) > RETRY_LIMIT;
    if (tooManyToRetry(state)) {
      logger.warn(`[OVER ${RETRY_LIMIT} TO RETRY] [STARTING A FULL SYNC]`);
      return await this.startFullSync(state);
    }
    state = await this.retryFailed(state, report, deadline);
    while (this.now() < deadline) {
      const from = Number(state.next_height);
      const read = await readWholeBlocks(this.gateway, from, {
        limit: FEED_PAGE_BLOCKS,
        sleep: this.sleep
      }).catch((error: unknown) => {
        if (isWrongNetwork(error)) return 'other_chain' as const;
        throw error;
      });
      if (read === 'other_chain') {
        logger.warn(`[FEED PAGE OF ANOTHER CHAIN AT ${from}] [NEXT RUN]`);
        return state;
      }
      if (!read) {
        logger.warn(`[FEED GONE AT ${from}] [STARTING A FULL SYNC]`);
        return await this.startFullSync(state, true);
      }
      if (read.atHead) {
        // Caught up: nothing more to read at the finalized height. The run
        // marks it at its end if no later step throws. A run that stops
        // before this (out of time, reads behind the feed, a pin refused, a
        // page of another chain) marks only the pages it saved; so does one
        // whose head was read from another chain than the mirror's.
        if (isOtherChain(state.chain_id, read.network)) return state;
        this.caughtUp = true;
        return state;
      }
      if (read.nextHeight <= from) {
        // No block read whole: one the gateway can't give the rest of yet,
        // read again from its height next run. Not caught up: no mark.
        return state;
      }
      if (!(await this.readsReach(state, read))) return state;
      // The identities a page touches are read again for each page, all at
      // one height that includes it.
      const records = read.blocks.flatMap((block) => block.records);
      const applied = await this.unlessHeightGone(() =>
        this.applyEffects(
          feedEffects(records),
          report,
          {
            height: read.nextHeight - 1,
            source: 'FEED',
            times: feedEventTimes(read.blocks)
          },
          deadline
        )
      );
      if (!applied) return state;
      report.feedBlocks += read.blocks.length;
      state = await this.save(
        { ...state, next_height: read.nextHeight },
        { page: true }
      );
      if (tooManyToRetry(state)) {
        logger.warn(`[OVER ${RETRY_LIMIT} TO RETRY] [STARTING A FULL SYNC]`);
        return await this.startFullSync(state);
      }
    }
    return state;
  }

  /**
   * Tries again, once a run and at most RETRY_BATCH keys, what earlier runs
   * could not write and is still left, then, in the room left, the parked
   * identities due a try: those whose rows changed, or that last failed a
   * day ago or more (a parked one the feed touches is tried there when its
   * chain state changed); all read at one finalized height past the last
   * page read. What fails again, or isn't reached, stays.
   */
  private async retryFailed(
    state: MirrorState,
    report: MirrorRunReport,
    deadline: number
  ): Promise<MirrorState> {
    let room = RETRY_BATCH;
    const left = (kind: RetryKind) => {
      const keys = this.leftByEarlierRuns[kind]
        .filter((it) => this.retry[kind].has(it))
        .slice(0, room);
      room -= keys.length;
      return new Set(keys);
    };
    const principals = left('principals');
    const targets = left('targets');
    const wallets = left('wallets');
    this.leftByEarlierRuns = NO_RETRY;
    (await this.parkedDue(room)).forEach((it) => principals.add(it));
    if (!principals.size && !targets.size && !wallets.size) return state;
    const last = Number(state.next_height) - 1;
    if (!(await this.pinReads(last))) return state;
    const applied = await this.unlessHeightGone(() =>
      this.applyEffects(
        {
          principals,
          wallets: new Set<string>(),
          ratingTargets: targets,
          delegationHolders: wallets
        },
        report,
        { height: last, source: 'FEED' },
        deadline
      )
    );
    return applied ? await this.save(state) : state;
  }

  /**
   * Whether the identity reads that follow a feed page see it: the page is
   * of the mirror's chain, and they are pinned to a finalized height at or
   * past the page's last height.
   */
  private async readsReach(
    state: MirrorState,
    read: { nextHeight: number; network: string | null }
  ): Promise<boolean> {
    if (isOtherChain(state.chain_id, read.network)) {
      logger.warn(`[FEED PAGE OF ANOTHER CHAIN] [${read.network}] [NEXT RUN]`);
      return false;
    }
    return await this.pinReads(read.nextHeight - 1);
  }

  /**
   * Pins the reads that follow to the gateway's finalized height, read
   * again when it is below `least`; false while it is (a node behind,
   * waited for until the next run). The gateway serves a pinned height for
   * about 13 minutes and a page's reads take seconds. No pin goes below one
   * already used in the run, so the head going back (another node) can't
   * make a later page (of the feed or a full sync) write older state.
   */
  private async pinReads(least: number): Promise<boolean> {
    const floor = Math.max(least, this.highestPin);
    let head = await this.gateway.getHead();
    if (head.finalizedHeight < floor) head = await this.gateway.getHead(true);
    if (head.finalizedHeight < floor) {
      logger.warn(`[READS BEHIND AT ${floor}] [NEXT RUN]`);
      return false;
    }
    this.readAt = head.finalizedHeight;
    this.highestPin = head.finalizedHeight;
    this.pinnedAt = this.now();
    this.identities.clear();
    return true;
  }

  /** The pinned height for a read, when one is set. */
  private pin(): { height?: number } {
    return this.readAt === undefined ? {} : { height: this.readAt };
  }

  /**
   * Runs work whose reads are pinned; false when the gateway no longer (or
   * not yet) holds the pinned height, or answers from another chain: the run
   * stops there, to go on from the same place next time.
   */
  private async unlessHeightGone(work: () => Promise<void>): Promise<boolean> {
    try {
      await work();
      return true;
    } catch (error) {
      if (!isHeightGone(error)) throw error;
      logger.warn(
        `[PINNED READ AT ${this.readAt} REFUSED] [${messageOf(error)}] [NEXT RUN]`
      );
      return false;
    }
  }

  /**
   * Runs one key's work. A failure is logged and reported, not thrown, and
   * the key is kept to try again; a success takes it off, but for the kinds
   * the work says are left (written in part). An identity whose write hits
   * a duplicate key is parked by applyIdentity, which then returns: it
   * goes off this list. A pinned read the gateway refuses (height gone,
   * another chain) is thrown: the whole page is read again.
   */
  private async isolated(
    kinds: RetryKind[],
    key: string,
    report: MirrorRunReport,
    work: () => Promise<RetryKind[] | void>
  ) {
    const id = key.toLowerCase();
    try {
      const left = (await work()) ?? [];
      kinds.forEach((kind) =>
        left.includes(kind)
          ? this.retry[kind].add(id)
          : this.retry[kind].delete(id)
      );
    } catch (error) {
      if (isHeightGone(error)) throw error;
      const message = messageOf(error);
      logger.error(`[${id} NOT MIRRORED] ${message}`);
      report.failed.push(`${id}: ${message}`);
      // To the back of the list, so keys that keep failing don't hold the
      // others back.
      kinds.forEach((kind) => {
        this.retry[kind].delete(id);
        this.retry[kind].add(id);
      });
    }
  }

  /** The principals a feed page touches, with the wallets' old and new ones. */
  private async principalsOf(
    effects: FeedEffects,
    report: MirrorRunReport
  ): Promise<Set<string>> {
    const principals = new Set(effects.principals);
    if (!effects.wallets.size) {
      return principals;
    }
    const wallets = Array.from(effects.wallets);
    try {
      const now = await this.gateway.getIdentitiesByWallets(
        wallets,
        this.pin()
      );
      Object.values(now).forEach((it) => {
        if (it) principals.add(it.principalId.toLowerCase());
      });
    } catch (error) {
      if (isHeightGone(error)) throw error;
      // The records name the identities the wallets joined, and 6529.io's
      // rows the ones they left: the page goes on with those.
      const message = messageOf(error);
      logger.warn(`[WALLETS' IDENTITIES NOT READ] ${message}`);
      report.failed.push(`wallets of the page: ${message}`);
    }
    (await this.db.principalsOfWallets(wallets)).forEach((it) =>
      principals.add(it)
    );
    return principals;
  }

  /**
   * Writes what a page touched: identities, rating targets, then the
   * delegations of the wallets touched. Up to `until`, while the pin is
   * young and for at most PAGE_KEYS keys: the keys not reached go to the
   * retry list (past its limit a full sync starts), so a big page never
   * holds the feed back.
   */
  private async applyEffects(
    effects: FeedEffects,
    report: MirrorRunReport,
    at: MirrorAt,
    until: number = Number.POSITIVE_INFINITY
  ) {
    const principals = await this.principalsOf(effects, report);
    const touched = new Set<string>(effects.wallets);
    let done = 0;
    const left = { principals: 0, targets: 0, wallets: 0 };
    const room = (kind: RetryKind, key: string): boolean => {
      const now = this.now();
      if (
        done < PAGE_KEYS &&
        now < until &&
        now - this.pinnedAt < PIN_WINDOW_MS
      ) {
        done++;
        return true;
      }
      this.retry[kind].add(key.toLowerCase());
      left[kind]++;
      return false;
    };
    // Each key's reads are its own work: one that fails is tried again,
    // the others go on (a refused pin still stops the page).
    for (const principal of Array.from(principals)) {
      if (!room('principals', principal)) continue;
      await this.isolated(['principals'], principal, report, async () => {
        const identity = await this.identity(principal);
        if (!identity) {
          await this.unpark(principal, 'NOT ON THE CHAIN');
          return;
        }
        (await this.applyIdentity(identity, report, at)).forEach((it) =>
          touched.add(it)
        );
        return this.docLeft(identity.principalId) ||
          (identity.mergedInto && this.docLeft(identity.mergedInto))
          ? ['principals']
          : [];
      });
    }
    for (const target of Array.from(effects.ratingTargets)) {
      if (!room('targets', target)) continue;
      await this.isolated(['targets'], target, report, async () => {
        const identity = await this.identity(target);
        return identity
          ? await this.syncTargetRatings(identity, report, at)
          : [];
      });
    }
    for (const holder of Array.from(effects.delegationHolders)) {
      if (HEX20.test(holder)) {
        touched.add(holder);
        continue;
      }
      // A holder identity is done once read: its wallets go on as wallets
      // (each tried again itself when it fails).
      if (!room('wallets', holder)) continue;
      await this.isolated(['wallets'], holder, report, async () => {
        const identity = await this.identity(holder);
        identity?.wallets.forEach((it) => touched.add(it.toLowerCase()));
      });
    }
    for (const wallet of Array.from(touched)) {
      if (!room('wallets', wallet)) continue;
      await this.isolated(['wallets'], wallet, report, () =>
        this.syncWalletDelegations(wallet, report)
      );
    }
    const deferred = left.principals + left.targets + left.wallets;
    if (deferred) {
      report.deferred += deferred;
      logger.warn(
        `[PAGE AT ${at.height} WRITTEN IN PART] [${left.principals} IDENTITIES, ${left.targets} TARGETS, ${left.wallets} WALLETS LEFT TO RETRY]`
      );
    }
  }

  // ---------------------------------------------------------------- one identity

  private async identity(principalId: string): Promise<ChainIdentity | null> {
    const key = principalId.toLowerCase();
    if (!this.identities.has(key)) {
      const identity = await this.gateway.getIdentityByPrincipal(
        key,
        this.pin()
      );
      this.noteLevel(identity);
      this.identities.set(key, identity);
    }
    return this.identities.get(key) ?? null;
  }

  /**
   * The identity's profile document, checked; null: it has none; undefined:
   * leave the profile columns and statements as they are (the document
   * can't be read, or can't be classed this run).
   */
  private async docOf(
    identity: ChainIdentity,
    report: MirrorRunReport
  ): Promise<ProfileDocFields | null | undefined> {
    const cid = identity.profile?.docCid;
    if (!cid) return null;
    return await this.readDoc(identity, cid, report);
  }

  /** Whether a run left an identity's profile document to apply later. */
  private docLeft(principalId: string): boolean {
    return this.docsNotApplied.has(principalId.toLowerCase());
  }

  private async readDoc(
    identity: ChainIdentity,
    cid: string,
    report: MirrorRunReport
  ): Promise<ProfileDocFields | undefined> {
    if (this.importDone === null) {
      // Which checks a document gets depends on the import's done height.
      // Without it no document is applied: the rows stay as they are, and
      // the identity's next feed change or a full sync applies them.
      if (!this.docsHeldBack) {
        this.docsHeldBack = true;
        logger.error(
          `[PROFILE DOCUMENTS NOT APPLIED] [THE IMPORT'S DONE HEIGHT IS UNKNOWN]`
        );
        report.docProblems.push(
          "profile documents not applied this run: the import's done height is unknown"
        );
      }
      return undefined;
    }
    const read = await this.gateway.getProfileDoc(cid).then(
      (bytes) => ({ bytes, error: null }),
      (error: unknown) => ({ bytes: null, error: error ?? 'read failed' })
    );
    if (read.error !== null) {
      report.docProblems.push(
        `${identity.principalId}: ${messageOf(read.error)}`
      );
      // A read that failed is tried again; a CID the gateway refuses as a
      // bad request is the document's own fault, and isn't.
      if (!isBadRequest(read.error)) {
        this.docsNotApplied.add(identity.principalId.toLowerCase());
      }
      return undefined;
    }
    const bytes = read.bytes;
    if (!bytes) {
      report.docProblems.push(
        `${identity.principalId}: ${cid} not in the store`
      );
      return undefined;
    }
    // A document that can't be decoded or checked is its own fault: it's
    // reported, and not tried again until the identity's next change.
    try {
      const problems: string[] = [];
      const tally: ProfileDocTally = { biosTooLong: 0 };
      const fields = toProfileDocFields(
        decodeProfileDoc(bytes),
        problems,
        { imported: isImportedProfileDoc(identity, this.importDone) },
        tally
      );
      if (tally.biosTooLong) {
        report.biosTooLong += tally.biosTooLong;
        logger.warn(
          `[PROFILE BIO LEFT OUT] [${identity.principalId}] [${tally.biosTooLong} OVER 16000 CHARACTERS]`
        );
      }
      problems.forEach((it) =>
        report.docProblems.push(`${identity.principalId}: ${it}`)
      );
      return fields;
    } catch (error) {
      report.docProblems.push(`${identity.principalId}: ${messageOf(error)}`);
      return undefined;
    }
  }

  /**
   * Writes one identity's rows; returns the wallets whose identity changed.
   * A change in which wallets share a key goes to the membership handlers
   * in the same transaction.
   *
   * A write that hits a duplicate key (a stray second row, say) can't
   * succeed until a row or the identity changes: the identity is parked
   * (identity_chain_parked) with one alert, and this returns. A parked
   * identity is skipped until its chain state or the rows its write met
   * change, or a day after it last failed; then it is tried once: a write
   * takes it off the list, a duplicate again keeps it there with a warning
   * (an alert when the key it hits is another). One that is merged or
   * closed, or has too many wallets for a key, is no longer written itself
   * and goes off the list. Any other error is thrown as before.
   */
  async applyIdentity(
    identity: ChainIdentity,
    report: MirrorRunReport,
    at: MirrorAt
  ): Promise<string[]> {
    const wallets = identity.wallets.map((it) => it.toLowerCase());
    this.noteLevel(identity);
    if (isInactive(identity)) {
      await this.unpark(identity.principalId, 'MERGED OR CLOSED');
      report.skippedInactive.push(identity.principalId);
      const survivor = identity.mergedInto
        ? await this.identity(identity.mergedInto)
        : null;
      return survivor?.wallets.length && !survivor.mergedInto
        ? await this.applyIdentity(survivor, report, at)
        : [];
    }
    if (consolidationKeyOf(wallets).length > this.keyWidth) {
      logger.error(
        `[IDENTITY ${identity.principalId} HAS ${wallets.length} WALLETS: TOO MANY FOR A 6529.IO CONSOLIDATION KEY, NOT MIRRORED]`
      );
      report.skippedTooManyWallets.push(identity.principalId);
      // Not written while so: off the parked list (the error above names it).
      await this.unpark(identity.principalId, 'TOO MANY WALLETS FOR A KEY');
      // An imported one is mapped all the same, so its 6529.io row isn't
      // taken for a profile off the chain.
      if (identity.legacyId) await this.profileIdOf(identity);
      return [];
    }
    const key = identity.principalId.toLowerCase();
    const parked = (await this.parkedList()).get(key);
    if (parked && !(await this.parkedIsDue(parked, identity))) {
      logger.info(`[PARKED IDENTITY SKIPPED] [${key}]`);
      return [];
    }
    // Set once known, for the entry when the write is parked.
    const mapped: { profileId: string | null } = { profileId: null };
    let touched: string[];
    try {
      touched = await this.writeIdentity(identity, wallets, report, at, mapped);
    } catch (error) {
      const duplicate = duplicateKeyOf(error);
      if (!duplicate) throw error;
      await this.park(identity, mapped.profileId, duplicate, error, {
        report,
        previous: parked
      });
      return [];
    }
    if (parked) await this.unpark(key, 'MIRRORED');
    return touched;
  }

  /** The parked identities, read from the table once a run. */
  private async parkedList(): Promise<Map<string, ParkedIdentity>> {
    if (this.parked === null) {
      this.parked = await this.db.parkedIdentities();
    }
    return this.parked;
  }

  /**
   * Why a parked identity is tried again, or null while it waits: its
   * chain state changed, the rows its write met changed, or it last failed
   * a day ago or more. `identity`: as the chain has it now, when read.
   */
  private async parkedDueWhy(
    entry: ParkedIdentity,
    identity: ChainIdentity | null
  ): Promise<string | null> {
    if (identity && chainStateOf(identity) !== entry.chain_state) {
      return 'ITS CHAIN STATE CHANGED';
    }
    if (this.now() - entry.last_seen_at >= PARKED_RETRY_MS) {
      return 'A DAY SINCE IT LAST FAILED';
    }
    const rows = await this.db.rowsStateOf(
      entry.profile_id,
      entry.error_message,
      this.keyColumns
    );
    return rows === entry.rows_state ? null : 'THE ROWS ITS WRITE MET CHANGED';
  }

  /** Whether a parked identity met in a page is tried again (logged). */
  private async parkedIsDue(
    entry: ParkedIdentity,
    identity: ChainIdentity
  ): Promise<boolean> {
    const why = await this.parkedDueWhy(entry, identity);
    if (why) {
      logger.info(
        `[PARKED IDENTITY TRIED AGAIN] [${entry.principal_id}] [${why}]`
      );
    }
    return why !== null;
  }

  /**
   * Up to `room` parked identities due a try with no chain change seen:
   * their rows changed (the stray row deleted, say), or they last failed a
   * day ago or more. Tried in the retry batch, as no feed record may touch
   * them; the oldest failures first.
   */
  private async parkedDue(room: number): Promise<string[]> {
    const due: string[] = [];
    const entries = Array.from((await this.parkedList()).values()).sort(
      (a, b) => a.last_seen_at - b.last_seen_at
    );
    for (const entry of entries) {
      if (due.length >= room) break;
      if (await this.parkedDueWhy(entry, null)) due.push(entry.principal_id);
    }
    return due;
  }

  /**
   * Parks an identity whose write hit a duplicate key, or keeps it parked
   * with what this failure met. The write's transaction undid its writes
   * and ended without failing (unlessDuplicateKey), so the transaction
   * layer logs no error for it. Stored first: without the table (the
   * mirror deployed before the dbMigrations loop has made it) a warning,
   * and the duplicate key's own error (`thrown`) is thrown again, so it
   * goes the old way, to the failed and retry lists, with its real cause;
   * any other error storing it is thrown as it is. Then the first park
   * raises the one alert (an error line) and marks it; a run cut short
   * before the mark leaves it for the next run's daily line
   * (alertParkedDaily). Kept parked after a try, it logs a warning, or an
   * alert when the key it hits is another.
   */
  private async park(
    identity: ChainIdentity,
    profileId: string | null,
    duplicate: DuplicateKey,
    thrown: unknown,
    {
      report,
      previous
    }: { report: MirrorRunReport; previous: ParkedIdentity | undefined }
  ) {
    const key = identity.principalId.toLowerCase();
    const now = this.now();
    // The rows state is read from the message as stored, as later runs do.
    const message = duplicate.message.slice(0, PARKED_MESSAGE_LENGTH);
    const entry: ParkedIdentity = {
      principal_id: key,
      profile_id: profileId,
      error_code: duplicate.code,
      error_message: message,
      chain_state: chainStateOf(identity),
      rows_state: await this.db.rowsStateOf(
        profileId,
        message,
        this.keyColumns
      ),
      first_seen_at: previous?.first_seen_at ?? now,
      last_seen_at: now,
      alerted_at: previous?.alerted_at ?? null
    };
    try {
      await this.db.parkIdentity(entry);
    } catch (error) {
      if (!isMissingTable(error)) throw error;
      logger.warn(
        `[IDENTITY NOT PARKED] [${key}] [NO IDENTITY_CHAIN_PARKED TABLE] [ITS DUPLICATE KEY FAILS AND IS KEPT TO RETRY]`
      );
      throw thrown;
    }
    (await this.parkedList()).set(key, entry);
    report.parked.push(`${key}: ${message}`);
    const since = `[PARKED SINCE ${new Date(entry.first_seen_at).toISOString()}]`;
    if (!previous) {
      logger.error(
        `[IDENTITY PARKED] [${key}] [${duplicate.code}] ${message} [SKIPPED UNTIL ITS CHAIN STATE OR THE ROWS ITS WRITE MET CHANGE, OR A DAY ON]`
      );
    } else if (
      duplicateKeyName(previous.error_message) === duplicateKeyName(message)
    ) {
      logger.warn(
        `[PARKED IDENTITY STILL HITS A DUPLICATE KEY] [${key}] [${duplicate.code}] ${message} ${since}`
      );
      return;
    } else {
      logger.error(
        `[PARKED IDENTITY HITS ANOTHER DUPLICATE KEY] [${key}] [${duplicate.code}] ${message} [BEFORE: ${previous.error_message}] ${since}`
      );
    }
    await this.markAlerted([key], now);
  }

  /** Parked identities named by an alert at `now`. */
  private async markAlerted(keys: string[], now: number) {
    await this.db.parkedAlerted(keys, now);
    const parked = await this.parkedList();
    for (const key of keys) {
      const entry = parked.get(key);
      if (entry) parked.set(key, { ...entry, alerted_at: now });
    }
  }

  /**
   * While any identity is parked, one error line a day names them: when
   * one hasn't been named by an alert for a day, or ever (a run cut short
   * after its park). Each is then marked.
   */
  private async alertParkedDaily() {
    const parked = Array.from((await this.parkedList()).values());
    const now = this.now();
    const due = parked.some(
      (it) => it.alerted_at === null || now - it.alerted_at >= PARKED_ALERT_MS
    );
    if (!due) return;
    const keys = parked.map((it) => it.principal_id).sort(compareCodeUnits);
    const more = keys.length - PARKED_NAMED;
    logger.error(
      `[IDENTITIES STILL PARKED] [${keys.length}] [${keys.slice(0, PARKED_NAMED).join(', ')}${more > 0 ? ` AND ${more} MORE` : ''}] [EACH SKIPPED SINCE ITS WRITE HIT A DUPLICATE KEY] [SEE IDENTITY_CHAIN_PARKED]`
    );
    await this.markAlerted(keys, now);
  }

  /** An identity off the parked list, if it was on it. */
  private async unpark(principalId: string, why: string) {
    const key = principalId.toLowerCase();
    const parked = await this.parkedList();
    if (!parked.has(key)) return;
    await this.db.unparkIdentity(key);
    parked.delete(key);
    logger.info(`[PARKED IDENTITY CLEARED] [${key}] [${why}]`);
  }

  /** The write of an active identity's rows (applyIdentity). */
  private async writeIdentity(
    identity: ChainIdentity,
    wallets: string[],
    report: MirrorRunReport,
    at: MirrorAt,
    mapped: { profileId: string | null }
  ): Promise<string[]> {
    const doc = await this.docOf(identity, report);
    const profileId = await this.profileIdOf(identity);
    mapped.profileId = profileId;
    const view: ChainIdentityView = {
      principalId: identity.principalId.toLowerCase(),
      profileId,
      handle: identity.handle,
      wallets,
      primary: (
        identity.primary ??
        identity.anchor ??
        wallets[0]
      ).toLowerCase(),
      doc,
      rep: toNumber(identity.rep?.total),
      cic: toNumber(identity.nic?.total),
      levelRaw: identity.level ? toNumber(identity.level.raw) : null
    };
    const written = await this.db.executeNativeQueriesInTransaction(
      async (conn) => {
        const state = await this.db.readIdentityState(
          wallets,
          profileId,
          identity.handle,
          view.primary,
          conn
        );
        // A level read below the height of the last one written (a sweep's)
        // isn't written over it: the row keeps its own.
        const readHeight = this.readAt ?? at.height;
        const levelHeight = await this.db.levelHeightOf(view.principalId, conn);
        const levelFresh = levelHeight === null || readHeight >= levelHeight;
        const plan = planIdentity(
          levelFresh ? view : { ...view, levelRaw: null },
          state
        );
        // A duplicate key undoes these writes alone and comes back as a
        // value: the transaction ends with its reads (see park).
        return await this.db.unlessDuplicateKey(conn, async () => {
          await this.db.applyIdentityPlan(
            plan,
            CHAIN_BLOCK_BASE + Number(identity.createdHeight ?? 0),
            this.now(),
            conn,
            // A leaving wallet's own event; else the identity's; else (a
            // full sync, which reads no events) the mirror's clock.
            (wallet) =>
              at.times?.wallets.get(wallet.toLowerCase()) ??
              at.times?.principals.get(view.principalId.toLowerCase()) ??
              this.now()
          );
          await this.membershipChanged(
            membershipChangeOf(plan, state, at.height),
            conn
          );
          if (plan.regroupedWallets.length) {
            await this.db.queueRegroups(
              plan.regroupedWallets,
              this.now(),
              conn
            );
          }
          if (levelFresh && view.levelRaw !== null) {
            await this.db.setLevelHeight(view.principalId, readHeight, conn);
          }
          return plan;
        });
      }
    );
    // Thrown once the transaction has ended, for applyIdentity to park.
    if ('duplicate' in written) throw written.duplicate;
    const plan = written.value;
    report.regroupedWallets = Array.from(
      new Set([...report.regroupedWallets, ...plan.regroupedWallets])
    );
    if (plan.orphanedProfiles.length) {
      logger.warn(
        `[PROFILES LEFT WITHOUT WALLETS] [${plan.orphanedProfiles.join(', ')}] [THEIR WALLETS JOINED ${identity.principalId}]`
      );
      // One line each, for the follow-up that moves their references.
      for (const old of plan.orphanedProfiles) {
        logger.warn(
          `[PROFILE ORPHANED] ${JSON.stringify({
            old_profile_id: old,
            profile_id: plan.identity.profile_id,
            principal_id: identity.principalId.toLowerCase(),
            wallets: plan.orphanedWallets[old] ?? [],
            height: at.height
          })}`
        );
      }
      report.orphanedProfiles.push(...plan.orphanedProfiles);
    }
    report.identities++;
    return plan.touchedWallets;
  }

  /** Each membership handler, in the mirror's transaction. */
  private async membershipChanged(
    change: MembershipChange | null,
    conn: ConnectionWrapper<any>
  ) {
    if (!change) return;
    for (const handler of this.membershipHandlers) {
      await handler(change, { connection: conn });
    }
  }

  private ratingRow(
    rating: ChainRating,
    raterProfileId: string
  ): RatingRowWrite | null {
    const value = Math.trunc(toNumber(rating.value));
    if (!value || Math.abs(value) > MAX_RATING) return null;
    const matter = rating.matter.toUpperCase();
    // The help bot's credits stay on 6529.io: none come from the chain.
    if (matter === 'REP' && isHelpBotCreditCategory(rating.category?.name)) {
      return null;
    }
    const base = {
      rater_profile_id: raterProfileId,
      rating: value,
      rater_principal: rating.rater.toLowerCase(),
      height: rating.updatedHeight ?? null
    };
    if (matter === 'NIC' || matter === 'CIC') {
      return { ...base, matter: 'CIC', matter_category: 'CIC' };
    }
    if (matter !== 'REP' || !rating.category?.name) return null;
    return { ...base, matter: 'REP', matter_category: rating.category.name };
  }

  /**
   * A target's REP and CIC rows become the chain's ratings of it (the
   * rating event log is the rating events follower's). A rater
   * whose profile id can't be settled yet is left as it is (the rows under
   * the ids it could get stay), the others are written, removals included,
   * and the target is left to try again (['targets']).
   */
  async syncTargetRatings(
    identity: ChainIdentity,
    report: MirrorRunReport,
    at: MirrorAt
  ): Promise<RetryKind[]> {
    if (isInactive(identity)) return [];
    const targetProfileId = await this.profileIdOf(identity);
    const ratings: ChainRating[] = [];
    if ((identity.rep?.raters ?? 0) + (identity.nic?.raters ?? 0) > 0) {
      let after: string | null = null;
      for (;;) {
        const page = await this.gateway.getRatings(
          { target: identity.principalId },
          { after, limit: 1000, ...this.pin() }
        );
        ratings.push(...(page?.items ?? []));
        if (!page?.next) break;
        after = page.next;
      }
    }
    const rows: RatingRowWrite[] = [];
    const unsettled: string[] = [];
    const keepRaters: string[] = [];
    // Mapped raters by their mapping, in one read; an identity is read only
    // for a rater with none.
    const mapped = await this.db.profileIdsOfPrincipals(
      ratings.map((it) => it.rater)
    );
    for (const rating of ratings) {
      let raterProfileId = mapped.get(rating.rater.toLowerCase());
      if (!raterProfileId) {
        const rater = await this.identity(rating.rater);
        if (!rater) continue;
        try {
          // A merged or closed rater is named without storing a mapping.
          raterProfileId = isInactive(rater)
            ? (await this.profileIdForSites(rater)).profileId
            : await this.profileIdOf(rater);
        } catch (error) {
          if (!(error instanceof ChainReadRetryLater)) throw error;
          unsettled.push(rater.principalId);
          keepRaters.push(...(await this.ids.candidateIds(rater)));
          continue;
        }
      }
      const row = this.ratingRow(rating, raterProfileId);
      if (row) rows.push(row);
    }
    if (unsettled.length) {
      logger.warn(
        `[RATERS NOT SETTLED] [${identity.principalId}] [${unsettled.join(', ')}] [TRIED AGAIN]`
      );
    }
    await this.db.executeNativeQueriesInTransaction((conn) =>
      this.db.replaceTargetRatings(targetProfileId, rows, this.now(), conn, {
        keepRaters
      })
    );
    report.ratingTargets++;
    return unsettled.length ? ['targets'] : [];
  }

  /** A wallet's delegation rows become its own and its identity's records. */
  async syncWalletDelegations(wallet: string, report: MirrorRunReport) {
    const groups =
      (await this.gateway.getDelegationsOfWallet(wallet, this.pin())) ?? [];
    const rows: DelegationRowWrite[] = [];
    for (const group of groups) {
      let records = group.records;
      if (group.more) {
        records = [];
        let after: string | null = null;
        for (;;) {
          const page = await this.gateway.getDelegations(
            { holder: group.holder },
            { after, limit: 1000, ...this.pin() }
          );
          records.push(...(page?.items ?? []));
          if (!page?.next) break;
          after = page.next;
        }
      }
      for (const record of records) {
        const row = toDelegationRow(wallet, record);
        if (row) rows.push(row);
      }
    }
    await this.db.executeNativeQueriesInTransaction((conn) =>
      this.db.replaceWalletDelegations(wallet.toLowerCase(), rows, conn)
    );
    report.delegationWallets++;
  }
}

export const identityChainMirror = new IdentityChainMirror();

export { toDelegationRow };
