/**
 * The 6529 chain's public gateway (the node's read-and-submit API mode behind
 * 6529's gateway). Shapes as the API answers them: camelCase, `0x` lowercase
 * hex for bytes, addresses and ids; 64- and 128-bit values (amounts, sums,
 * TDH, xTDH) as decimal strings; heights, slots, times and counts as numbers.
 */

/** Which state a read came from, on every answer. */
export interface ChainReadStamp {
  readonly at: 'finalized' | 'head';
  readonly height: number;
  readonly root: string;
  readonly slot: number;
  /** The block's slot start, Unix ms. */
  readonly time: number;
  readonly finalizedHeight: number;
  readonly headHeight: number;
  readonly network: string;
}

/** One answer: its data, the state it read and the next page's cursor. */
export interface ChainAnswer<T> {
  readonly read: ChainReadStamp;
  readonly data: T;
  readonly next: string | null;
}

export interface ChainReadOptions {
  /**
   * Pin the read to this height. Without it the client pins the latest
   * finalized height it knows (refreshed every few seconds), so the reads of
   * one task agree. A height the gateway no longer holds throws
   * ChainGatewayError with code `height_gone`: re-pin and restart the list.
   */
  readonly height?: number;
  /** `head` reads the unfinalized head (never cached, never pinned). */
  readonly at?: 'finalized' | 'head';
  /**
   * The chain the read must be of (a walk pinned to one chain): an answer
   * of another throws `wrong_network`, so a relaunch is never crossed
   * silently.
   */
  readonly network?: string;
}

/**
 * A page of a list. Without `height` each page follows the head, so a walk
 * over many pages can span heights: pass the first page's `read.height` as
 * `height` to read every page of one state.
 */
export interface ChainPageOptions extends ChainReadOptions {
  readonly after?: string | null;
  readonly limit?: number;
}

/**
 * A page of a list. A page can be empty and still have a `next` (the
 * node's walks stop after so many keys scanned): follow `next` until it
 * is null, never stop at an empty page.
 */
export interface ChainPage<T> {
  readonly items: T[];
  readonly next: string | null;
  readonly read: ChainReadStamp;
}

export interface ChainHead {
  readonly headHeight: number;
  /**
   * The finalized height reads pin to: the highest seen on this network,
   * never going back when a node behind the others answers the status.
   */
  readonly finalizedHeight: number;
  /** The finalized height the node that answered the status is at. */
  readonly nodeFinalizedHeight?: number;
  /**
   * The pinned block's slot start, Unix ms: the answering node's when the
   * pin is its own finalized height, else the time read with the pin when
   * it was raised (a status, a feed page or a read stamp of that height);
   * null when no read carried it.
   */
  readonly finalizedTime: number | null;
  /** The answering node's finalized block's slot start, Unix ms. */
  readonly nodeFinalizedTime?: number;
  /** Heights `?height=` can still pin. */
  readonly pinnable: { readonly from: number; readonly to: number } | null;
  /** The chain's network id; another one means another chain (a relaunch). */
  readonly network: string | null;
  /**
   * Whether the node that answered is ready (its head current, its driver
   * passing). One that isn't still answers its finalized state, which the
   * client reads; always set by the client.
   */
  readonly ready?: boolean;
  /** Why the node isn't ready, when it isn't. */
  readonly notReady?: string | null;
}

export interface ChainStatus {
  readonly api: string;
  readonly node: string;
  readonly ready: boolean;
  readonly notReady?: string | null;
  readonly lagSlots?: number | null;
  /** Null while the node has no state to read yet. */
  readonly head: ChainReadStamp | null;
  readonly finalized: ChainReadStamp | null;
  readonly pinnable?: { readonly from: number; readonly to: number };
  readonly ruleVersion: number;
  readonly feed?: unknown;
  readonly membershipDays?: number[];
}

export interface ChainLevel {
  readonly level: number;
  readonly raw: string;
  readonly rep: string;
  readonly tdh: string;
  readonly tdhDay: number;
}

/** A page of identities by level, highest `raw` first. */
export interface ChainLevelRanking {
  /** The finalized height the ranking was built at. */
  readonly rankedAt: number;
  readonly count: number;
  readonly rows: {
    readonly rank: number;
    readonly level: number;
    readonly raw: string;
    readonly identity: ChainIdentity;
  }[];
}

export interface ChainIdentity {
  readonly principalId: string;
  readonly kind: string;
  readonly status: string;
  readonly createdHeight: number;
  readonly handle: string | null;
  readonly anchor: string;
  readonly primary: string;
  readonly primarySource: 'delegation' | 'anchor';
  /** BoundAt order; the anchor first for imported identities. */
  readonly wallets: string[];
  readonly profile: {
    readonly docCid: string;
    readonly version: number;
    readonly updatedHeight: number;
  } | null;
  readonly rep: { readonly total: string; readonly raters: number };
  readonly nic: { readonly total: string; readonly raters: number };
  /**
   * Null when the answering node hasn't copied the read's TDH day lists
   * yet: not "no level", so a caller keeps the value it had.
   */
  readonly level: ChainLevel | null;
  readonly mergedInto: string | null;
  /** The 6529.io profile id it was imported from, when the API gives it. */
  readonly legacyId?: string | null;
  /**
   * The wallet that made the identity, fixed for its life: for one the
   * import created, the file's `primary` (its anchor at the import); for
   * one made on the chain, IDENTITY_CREATE's signer. Null when it has
   * neither; absent from a gateway older than the field.
   */
  readonly founder?: string | null;
  /**
   * Whether the identity holds an AccountPolicy record, in force or
   * pending, at the read's height (CHAIN-SPEC 1.14). While it does, its
   * answers of use case 1, 2 or 3 read its own identity records alone.
   * Absent from a gateway older than the field, read as false.
   */
  readonly hasPolicy?: boolean;
}

export interface ChainHandle {
  readonly handle: string;
  readonly valid: boolean;
  readonly available: boolean;
  readonly status: 'free' | 'claimed' | 'reserved' | 'invalid' | 'other';
  /** For an invalid handle: the rule it breaks. */
  readonly rule?: string;
  readonly principalId: string | null;
  readonly since: number | null;
  /** When a reservation ends (a decimal string), for a reserved handle. */
  readonly reservedUntil: string | null;
  /**
   * Read `for` an identity: whether it may claim the handle now (free and
   * `handleClaim.eligible`). Absent without `for`, or from an older node.
   */
  readonly claimable?: boolean;
  readonly handleClaim?: ChainHandleClaim;
}

/**
 * Whether one identity may claim a handle now, under rule version 8's
 * handle limits (`GET /v1/handles/{handle}?for=<principalId>`). Before
 * rule version 8 every claim is open: `eligible` true, `minTdh` null.
 */
export interface ChainHandleClaim {
  readonly eligible: boolean;
  /**
   * Its seasoned wallets' TDH (a decimal string); null when the answering
   * node holds no TDH lists of the read's day (`tdh_unchecked`).
   */
  readonly seasonedTdh: string | null;
  /** The TDH a claim needs (a decimal string). */
  readonly minTdh: string | null;
  /** When its wait between two claims ends (ms), while it runs. */
  readonly nextClaimAt: number | null;
  readonly shortNamesOpen: boolean;
  /**
   * Why it may not claim: `short` (a 3 or 4 character handle while the
   * currency is $fake6529), `wait`, `tdh`, or `tdh_unchecked` (the node
   * couldn't read the TDH, which the claim checks when it runs).
   */
  readonly reason: 'short' | 'wait' | 'tdh' | 'tdh_unchecked' | null;
}

/**
 * Rule version 8's handle limits (`GET /v1/handle-rules`), with no
 * identity: the rule set at the read's next slot.
 */
export interface ChainHandleRules {
  /** The TDH (a decimal string) an identity's seasoned wallets must hold. */
  readonly minTdh: string;
  /**
   * The TDH days a wallet must be in an identity before its TDH counts for
   * a claim; a wallet imported with the identity counts at once.
   */
  readonly seasonDays: number;
  /** The wait between two claims of one identity, in whole days rounded up. */
  readonly claimWaitDays: number;
  /** Whether 3 and 4 character handles can be claimed. */
  readonly shortNamesOpen: boolean;
  /** The fewest characters a handle claimed now may have. */
  readonly minLength: number;
}

export interface ChainMembershipWallet {
  readonly wallet: string;
  readonly principalId: string | null;
  /**
   * The height the wallet first joined this identity (one that left and
   * came back keeps it; the history has each change).
   */
  readonly firstBoundHeight?: number | null;
  readonly via?: string;
  readonly index?: number;
  readonly boundCycle?: number;
  readonly wallets?: string[];
  /** For a wallet bound to none: when it left, and the identity it left. */
  readonly leftAt?: { readonly leftMs: number; readonly from: string } | null;
}

/**
 * A wallet's standing under the identity control rule (rule version 11):
 * `senior` counts toward a majority, starts and cancels a change;
 * `probation` and `junior` wallets are too new to.
 */
export type ChainControlStanding = 'senior' | 'probation' | 'junior';

/** One of an identity's pending control changes, as the node reads it. */
export interface ChainControlChange {
  /** POLICY_CANCEL kind 4's proposalId. */
  readonly changeId: string;
  readonly kind: 'join' | 'remove' | 'firstPolicy' | 'unknown';
  /** The wallet that signed it in entry 0. */
  readonly proposer: string;
  /** The wallet it joins or removes; null or absent for a first policy. */
  readonly wallet?: string | null;
  readonly policyMembers?: number | null;
  /** Unix ms: when it applies, if still valid then. */
  readonly dueMs: number;
}

/** A control change that lapsed when it came due, kept until the next. */
export interface ChainLapsedControlChange extends ChainControlChange {
  readonly lapsedMs: number;
  readonly reason: string;
  readonly reasonCode: number;
}

/**
 * An identity's control under the identity control rule
 * (GET /v1/identities/{p}/control).
 */
export interface ChainIdentityControl {
  readonly principalId: string;
  /** Whether the chain runs the identity control rule. */
  readonly controlRule: boolean;
  /** Whether the rule decides for this identity: it has no policy in force. */
  readonly decides: boolean;
  readonly policyInForce: boolean;
  readonly tdhDay: number;
  /** Its bound wallets, each with its standing. */
  readonly wallets: {
    readonly wallet: string;
    readonly standing: ChainControlStanding;
  }[];
  /** How many of its wallets are senior. */
  readonly seniors: number;
  /**
   * How many senior wallets' signatures apply a change at once (more than
   * half of `seniors`); null when it has no senior wallet.
   */
  readonly atOnceSigners: number | null;
  /** How long a change signed by fewer waits. */
  readonly memberChangeDelayMs: number;
  /** Its pending changes, oldest first. */
  readonly pending: ChainControlChange[];
  readonly lapsed: ChainLapsedControlChange[];
  /**
   * The chain height the answer was read at: its read stamp's `height`,
   * which getIdentityControl adds. Not a field of the node's data.
   */
  readonly readHeight?: number;
}

/**
 * A 6529 wallet's own signing rules (rule version 9, GET /v1/wallets/{W}):
 * present only for a wallet that has set a policy of its own.
 */
export interface ChainWalletRules {
  readonly wallet: string;
  readonly policy: Record<string, unknown>;
  readonly seq?: number;
}

/** Every binding change of a wallet the gateway's feed holds, ascending. */
export interface ChainWalletHistory {
  readonly wallet: string;
  /** The wallet's principal at height H: the last change at or below H. */
  readonly changes: {
    readonly height: number;
    readonly principalId: string | null;
  }[];
  /**
   * The height ranges the feed holds, `[from, to]` inclusive: the history
   * is exact only within them.
   */
  readonly ranges: [number, number][];
  /** The height the gateway read at. */
  readonly readHeight: number;
}

/** The import file's entry an identity was created from. */
export interface ChainImportedIdentity {
  readonly principalId: string;
  readonly legacyId: string | null;
  readonly handle: string | null;
  readonly wallets: string[];
  readonly primary: string | null;
  /** The ProfileDoc the import wrote (hex CID), or null. */
  readonly profileDocCid: string | null;
  readonly xtdh?: string;
}

/** The document store's answer to an upload. */
export interface ChainStoredDoc {
  /** Base32 (`b...`). */
  readonly cid: string;
  readonly cid_hex: string;
  readonly codec: string;
  readonly size: number;
  readonly url?: string;
}

export interface ChainMembershipDay {
  readonly record: Record<string, unknown> | null;
  readonly saved: Record<string, unknown> | null;
}

export interface ChainMembershipDayWallets {
  readonly record: Record<string, unknown> | null;
  readonly wallets: { readonly wallet: string; readonly principalId: string }[];
}

export interface ChainDelegation {
  readonly scope: 'identity' | 'wallet';
  readonly holder: string;
  readonly collection: string;
  readonly delegate: string;
  readonly useCase: number;
  readonly allTokens: boolean;
  readonly tokenId: string;
  /** Unix seconds, decimal. */
  readonly expiry: string;
  readonly expired: boolean;
  readonly source: 'imported' | 'set';
  readonly setHeight: number;
  readonly ethBlock: number | null;
  readonly logIndex: number | null;
  readonly setBy: string | null;
}

export interface ChainDelegationFilters {
  readonly useCase?: number;
  readonly collection?: string;
  readonly delegate?: string;
  /** Leave out records expired at the read's block time. */
  readonly live?: boolean;
}

export type ChainDelegationQuery = ChainDelegationFilters &
  (
    | { readonly holder: string }
    | { readonly byDelegate: string }
    | { readonly byCollection: string }
    | { readonly byUseCase: number }
  );

export interface ChainWalletDelegations {
  readonly scope: 'wallet' | 'identity';
  readonly holder: string;
  readonly records: ChainDelegation[];
  readonly more: boolean;
}

export type ChainRatingMatter = 'rep' | 'nic';

export interface ChainRating {
  readonly rater: string;
  readonly target: string;
  readonly targetKind?: string;
  readonly matter: string;
  readonly category: { readonly id: string; readonly name: string | null };
  readonly value: string;
  readonly updatedHeight: number;
  readonly viaGrant: string | null;
}

export interface ChainRatingTotal {
  readonly matter: string;
  readonly category: { readonly id: string; readonly name: string | null };
  readonly total: string;
  readonly raters: number;
}

/**
 * A proxy TDH grant (`GET /v1/ptdh/grants/{grantId}`), the fields read
 * here: the grantor's principal, and the grantee, an identity or a wallet.
 */
export interface ChainPtdhGrant {
  readonly grantId: string;
  readonly grantor: string;
  readonly grantee: {
    readonly kind: 'identity' | 'wallet';
    readonly principalId: string | null;
    readonly wallet: string | null;
  };
  readonly status: string;
}

export interface ChainFeedRecord {
  readonly family: string;
  readonly name: string;
  readonly key: string;
  /** null: the record was deleted in this block. */
  readonly value: unknown;
  readonly keyFields?: Record<string, unknown>;
  readonly valueFields?: Record<string, unknown> | null;
  /**
   * Written by the identity import (true), by a transaction (false), or
   * unknown (null: a block that completed the import and ran transactions;
   * ask `/v1/identities/{p}/imported`).
   */
  readonly byImport?: boolean | null;
  /**
   * The record's last writer in its block: a transaction, or system work
   * (the import, the rating scan, the binding step, ...); null for a block
   * the node recorded before it kept writers.
   */
  readonly writer?: ChainFeedWriter | null;
}

export type ChainFeedWriter =
  | {
      readonly kind: 'tx';
      readonly txId: string;
      readonly opType: number | string;
      readonly opName: string;
    }
  | {
      readonly kind: 'system';
      readonly step:
        | 'IMPORT'
        | 'RATING_SCAN'
        | 'BINDING'
        | 'MEMBERSHIP_DAY'
        | 'QUEUE'
        | 'SYSTEM';
    };

export interface ChainFeedBlock {
  readonly height: number;
  readonly slot: number;
  readonly root: string;
  /** The block's slot start, Unix ms. */
  readonly time: number;
  /** Set on a block that moved the identity import. */
  readonly import?: {
    readonly next: number;
    readonly count: number;
    readonly doneHeight: number | null;
    readonly completedHere: boolean;
  } | null;
  /**
   * False when the page ends inside this block: the next page gives the
   * block again with the rest of its records (from `recordsFrom`). Always
   * set in a page the client returns (it refuses a page without it);
   * optional for callers' own blocks.
   */
  readonly complete?: boolean;
  /**
   * The position in the block's writes its records here start at: the
   * cursor's index for the block a page was asked from inside, else 0.
   */
  readonly recordsFrom?: number;
  readonly records: ChainFeedRecord[];
}

/** Where a page of the feed starts: a height, or the gateway's `next`. */
export type ChainFeedCursor = number | string;

export interface ChainFeedPage {
  readonly from: ChainFeedCursor;
  /** The last height given whole. */
  readonly through: number;
  readonly blocks: ChainFeedBlock[];
  readonly ranges?: unknown;
  /**
   * Where the next page starts, as the gateway gave it (`through + 1`, or
   * `height:index` inside a block): pass it back as it is.
   */
  readonly next: ChainFeedCursor;
  /**
   * The next height to read whole (`through + 1`, never below the height
   * asked from): what a caller keeps between runs, rather than `next`.
   * Reading from it again repeats at most the block a page ended inside.
   * A `height:index` cursor holds only for the families filter it was
   * read with: never pass it with another.
   */
  readonly nextHeight: number;
  /**
   * Nothing at or past the height asked from: the node's finalized head is
   * reached (a node behind another gives `through` below it).
   */
  readonly atHead: boolean;
  /** The network id of the chain the page was read from. */
  readonly network?: string | null;
}

export interface ChainDraftRequest {
  readonly opType: string | number;
  readonly opVersion?: number;
  readonly principal?: string | null;
  readonly signer?: string;
  readonly keyType?: number;
  readonly keyId?: string;
  readonly authRef?: string;
  readonly body: Record<string, unknown>;
  readonly nonce?: number;
  readonly nonceLane?: number;
  readonly validForMs?: number;
  readonly notBefore?: number;
  readonly expiresAt?: number;
  readonly maxFee?: string;
  /**
   * Best left out: the draft then reserves step 9's bound plus 150,000 RU.
   * From 0.27.0 a value below the bound is refused (400); before, it was
   * raised to the bound alone.
   */
  readonly maxWork?: number;
  readonly tipPerRu?: string;
}

export interface ChainDraft {
  /** The EIP-712 digest every signature signs. */
  readonly txId: string;
  readonly opType: number;
  readonly opName: string;
  readonly opVersion: number;
  readonly typedData: Record<string, unknown>;
  readonly unsigned: string;
  readonly envelope: Record<string, unknown>;
  readonly signatures: {
    readonly role: number;
    readonly keyType: number;
    readonly signer: string;
  }[];
  readonly fee: Record<string, unknown>;
  readonly readAt: number;
}

export interface ChainSignature {
  readonly role: number;
  readonly keyType: number;
  readonly sig: string;
}

export type ChainSubmitRequest =
  | { readonly signed: string }
  | { readonly unsigned: string; readonly signatures: ChainSignature[] };

export interface ChainSubmitResult {
  readonly txId: string;
  readonly accepted: boolean;
  readonly eligibleAt?: number;
  readonly opType?: number;
}

/**
 * A transaction's row on the node's chain, as `GET /v1/tx/{id}` gives it
 * from release 0.31.13 (the fields 6529.io reads).
 */
export interface ChainTxRow {
  readonly id?: string;
  readonly opType?: number | null;
  readonly name?: string | null;
  /** The acting identity, null for principal zero. */
  readonly principal?: string | null;
  readonly result?: { readonly ok?: boolean | null } | null;
  readonly state?: 'final' | 'in_block' | 'failed';
}

export interface ChainTx {
  readonly status: 'final' | 'in_block' | 'failed' | 'pending';
  readonly height?: number;
  readonly block?: string;
  readonly position?: number;
  readonly opType?: number;
  readonly result?: {
    readonly code: number | string;
    readonly name: string;
    readonly detail?: number;
    readonly feePaid?: string;
    readonly ruUsed?: number;
  };
  /** Its row, from gateway release 0.31.13; absent before, null when unindexed. */
  readonly row?: ChainTxRow | null;
}

export interface ChainTdhQuery {
  readonly day?: number;
  readonly wallet?: string;
  /** With `day`: `wallets`, `identities` or `tokens` lists that day's rows. */
  readonly list?: 'wallets' | 'identities' | 'tokens';
}

/** Request-local presentation only. Never advance a durable cursor from this. */
export interface ChainCompletedBlock extends ChainFeedBlock {
  readonly final: false;
  readonly parentRoot: string;
}

export interface ChainCompletedChanges {
  readonly read: ChainReadStamp;
  readonly blocks: ChainFeedBlock[];
  /** Null means incomplete. Discard the whole page in that case. */
  readonly head: ChainCompletedBlock[] | null;
}
