import {
  concat,
  keccak256,
  recoverAddress,
  toBeHex,
  toUtf8Bytes,
  TypedDataEncoder,
  TypedDataField,
  zeroPadValue
} from 'ethers';
import {
  ChainGatewayClient,
  ChainGatewayError,
  chainGatewayClient
} from '@/chain-gateway/chain-gateway.client';
import {
  ChainIdentityControl,
  ChainSignature,
  ChainSubmitRequest,
  ChainSubmitResult,
  ChainTx
} from '@/chain-gateway/chain-gateway.types';
import {
  ApiErrorDetails,
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { Logger } from '@/logging';
import { ConnectionWrapper } from '@/sql-executor';
import { rateLimitingService } from '@/api/rate-limiting/rate-limiting.service';
import {
  chainPendingOperationsDb,
  ChainPendingOperationsDb,
  PendingOperation,
  PendingSigner
} from './chain-pending-operations.db';
import {
  EnvelopeHead,
  readEnvelopeHead,
  signatureListBytes,
  splitSingleSignature
} from './chain-envelope';
import {
  chainRelayRateLimitsFromEnv,
  ChainRelayThrottle,
  RelayRateLimiter,
  RelayRateLimits,
  RetryLaterException
} from './chain-relay-limits';
import { assertWavesOperationOpen } from './chain-relay-waves';
import {
  chainRoleOf,
  MAX_JOIN_COSIGNERS,
  ROLE_COSIGNER,
  ROLE_JOINER,
  ROLE_SIGNER,
  signerSlot
} from './chain-signer-slots';

const logger = Logger.get('CHAIN_RELAY');

/** keyType 1: an Ethereum wallet's secp256k1 signature over the txId. */
export const WALLET_KEY_TYPE = 1;
/** The one operation held here, and its code. */
export const IDENTITY_JOIN = 'IDENTITY_JOIN';
const IDENTITY_JOIN_CODE = 0x010f;
/**
 * The identity control rule's limits on waiting changes (rule version 11,
 * chain-exec control.rs `propose`, 0x2117 CHANGE_LIMIT): at most 2 pending
 * changes one wallet proposed, and 32 of one identity. `propose` deletes
 * the identity's lapsed changes before it counts, so only pending ones
 * count.
 */
const MAX_WAITING_PER_WALLET = 2;
const MAX_WAITING_PER_IDENTITY = 32;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Codes of the checks just before sending that may clear on their own
 * within a block or two: the join stays pending, for a retry.
 */
const WAIT_FOR_SENT_JOINS = 'WAIT_FOR_SENT_JOINS';

const OBJECT_ID_TAG = keccak256(toUtf8Bytes('6529.ObjectId.v1'));

/**
 * `ObjectId = H("6529.ObjectId.v1", bytes32 txId, uint32 subIndex, uint16
 * kind)` (chain-tx ids.rs `object_id`): an object a transaction creates.
 * The tag is hashed, and each value is ABI-encoded as a 32-byte word.
 */
export function objectId(txId: string, subIndex: number, kind: number): string {
  return keccak256(
    concat([
      OBJECT_ID_TAG,
      zeroPadValue(txId, 32),
      zeroPadValue(toBeHex(subIndex), 32),
      zeroPadValue(toBeHex(kind), 32)
    ])
  );
}

/**
 * The id of the pending control change a waiting join becomes (chain-exec
 * control.rs `propose`): `ObjectId(txId, 0, IDENTITY_JOIN)`.
 */
export function joinChangeId(txId: string): string {
  return objectId(txId, 0, IDENTITY_JOIN_CODE);
}

/** A directly submitted envelope's cap. */
const MAX_UNSIGNED_BYTES = 128 * 1024;
/** A held join's caps: its envelope is about 300 bytes, its typed data 2 KiB. */
const MAX_JOIN_UNSIGNED_BYTES = 4 * 1024;
const MAX_JOIN_TYPED_DATA_CHARS = 8 * 1024;
/** The chain's maxValidityMs (GET /v1/ops) when it can't be read: a day. */
const DEFAULT_MAX_VALIDITY_MS = 24 * 60 * 60 * 1000;
/** How long the chain's maxValidityMs, once read, is kept. */
const OPS_TTL_MS = 10 * 60_000;
/** How many pending joins one wallet may have created at once. */
const MAX_OPEN_PER_CREATOR = 5;
/** How long a read waits for the chain to say what became of a submit. */
const CHAIN_CHECK_MS = 3_000;
/**
 * How long holding a join waits for the gateway's reads (the identity
 * check, the chain's maxValidityMs), so a slow gateway gives a quick 503.
 */
const GATEWAY_READ_MS = 5_000;
/** How often reads ask the chain about one operation, at most. */
const CHECK_EVERY_MS = 10_000;
/**
 * How long past its expiry, in the chain's time, an operation the chain
 * doesn't hold is taken as never landed: time for the blocks before its
 * expiry to reach the node that answers.
 */
const SETTLE_GRACE_MS = 5 * 60_000;
/**
 * keyType 2: an Ed25519 session key's signature over the txId. A session key
 * signs under the CAPABILITY_GRANT the header's authRef names, with keyType
 * 2 or, for a secp256k1 key, keyType 1.
 */
export const SESSION_KEY_TYPE = 2;
/** A grant's key's signature length by key type. */
const GRANT_SIG_BYTES: Readonly<Record<number, number>> = { 1: 65, 2: 64 };
/**
 * The operations this relay forwards from a session key: its grant's
 * (grant_ops: PROFILE_REPLACE and RATING_SET from rule version 6, which
 * opens identities and grants; VOTE_SET and POLL_BALLOT_SET from rule
 * version 7; PTDH_REVOKE and PTDH_RATE from rule version 10, proxy TDH)
 * and the two every key has by the chain's rules (a NONCE_SKIP of its own
 * nonces, a CAPABILITY_REVOKE of its own grant). The chain checks each
 * against the key and its capability grant; a PTDH_RATE spends that
 * capability grant's REP or NIC budget (REP for a wave), as a RATING_SET
 * does. The relay refuses every other operation from a session key. At
 * the chain PTDH_GRANT and PTDH_END_SET are wallet-only (0x020D).
 */
export const SESSION_KEY_OPS: ReadonlySet<number> = new Set([
  0x0102, 0x0201, 0x0303, 0x0606, 0x0608, 0x0701, 0x0802, 0x0804
]);
/** A directly submitted signed operation's cap: its envelope and signatures. */
const MAX_SIGNED_BYTES = MAX_UNSIGNED_BYTES + 16 * 1024;
/**
 * The chain's maxTxBytes (param 0x0204): a session key's whole transaction,
 * signature list included, fits in it. A vote is about 380 bytes.
 */
const MAX_SESSION_OP_BYTES = 4096;

const TX_ID = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const SIGNATURE = /^0x[0-9a-f]{130}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})+$/;
const ZERO_WORD = '0x' + '0'.repeat(64);
/** A wallet's key id in a header: 12 zero bytes, then its address. */
const ADDRESS_WORD = /^0x0{24}([0-9a-f]{40})$/;

export interface PendingOperationInput {
  readonly txId: string;
  readonly opType: string | number;
  readonly principal: string | null;
  readonly unsigned: string;
  /** The draft's EIP-712 typed data: the other wallets sign it. */
  readonly typedData: ChainTypedData;
  /** Unix ms, the draft's expiresAt. */
  readonly expiresAt: number;
  /**
   * The draft's signer list: who must sign, in which role. A join's are its
   * typed data's signer (role 0) and joining wallet (role 4), and any other
   * wallets of the identity that also sign (role 2), listed in ascending
   * order of address.
   */
  readonly required: {
    readonly role: number;
    readonly keyType: number;
    readonly signer: string;
  }[];
  /** The signatures given so far (at least the creator's). */
  readonly signatures: ChainSignature[];
}

/**
 * A signed operation to relay, with its draft's txId: the digest every
 * signer signed. The gateway client checks that the node's answer is of
 * this transaction.
 */
export type RelaySubmitRequest = ChainSubmitRequest & {
  readonly txId: string;
};

/** A relayed submit's answer: the node's, with its outcome. */
export type RelaySubmitResult = ChainSubmitResult & {
  readonly outcome: 'accepted';
};

type Gateway = Pick<
  ChainGatewayClient,
  | 'submit'
  | 'getTx'
  | 'getOps'
  | 'getIdentityByWallet'
  | 'getIdentityControl'
  | 'getWalletRules'
>;

/**
 * A held operation as the relay answers it when it holds it: with `notice`,
 * plain words on what the chain will do with it (that it waits before it
 * applies), when the relay expects that. Not stored.
 */
export type HeldOperation = PendingOperation & { readonly notice?: string };

/**
 * What became of a join once it is final in a block, from the identity's
 * control read after it (stored in the result as `control`, camelCase as
 * the rest of the result): it waits as a pending control change, with that
 * change's id (joinChangeId, POLICY_CANCEL kind 4's proposalId) and due
 * time, or the joining wallet is bound.
 */
export type JoinOutcome =
  | {
      readonly state: 'waiting';
      readonly changeId: string;
      readonly dueMs: number;
    }
  | { readonly state: 'applied' };

/**
 * A join this relay sent for the same identity from the same wallet,
 * listed until the grace after its expiry: a read of the head may not show
 * it yet.
 */
export interface SentJoin {
  readonly txId: string;
  readonly held: HeldJoin;
  /** Its row, as read for the check. */
  readonly op: PendingOperation;
}

export interface ChainTypedData {
  readonly domain: Record<string, unknown>;
  readonly primaryType: string;
  readonly types: Record<string, TypedDataField[]>;
  readonly message: Record<string, unknown>;
}

/**
 * The EIP-712 digest of typed data (what a wallet signs), or null. Its
 * types must make its primaryType the struct signed, so what is read from
 * the message is what the digest is of.
 */
export function typedDataDigest(typedData: ChainTypedData): string | null {
  try {
    const { EIP712Domain: _domain, ...types } = typedData.types ?? {};
    if (TypedDataEncoder.getPrimaryType(types) !== typedData.primaryType) {
      return null;
    }
    return TypedDataEncoder.hash(
      typedData.domain as never,
      types,
      typedData.message
    ).toLowerCase();
  } catch {
    return null;
  }
}

/** What an identity join's typed data says, so what its signers sign. */
export interface JoinTerms {
  readonly principal: string;
  /** The identity's wallet, which signs it in role 0. */
  readonly signer: string;
  /** The wallet joining the identity, which signs it in role 4. */
  readonly joiner: string;
  /** Unix ms: the window the chain takes it in. */
  readonly notBefore: number;
  readonly expiresAt: number;
}

/**
 * A join to hold: its terms, and the other wallets of the identity that
 * also sign it (the chain's co-signers, role 2), in ascending order of
 * address. The co-signers are not in the typed data or the txId: the chain
 * recovers each from its signature, so they are checked against the
 * chain's state, not the draft.
 */
export interface HeldJoin {
  readonly join: JoinTerms;
  readonly cosigners: readonly string[];
}

/** The EIP-712 types of the fields read from a join, as the node drafts it. */
const JOIN_FIELDS: Record<string, Record<string, string>> = {
  IdentityJoin: { header: 'TxHeader', body: 'IdentityJoinBody' },
  TxHeader: {
    principal: 'bytes32',
    keyType: 'uint8',
    keyId: 'bytes32',
    notBefore: 'uint64',
    expiresAt: 'uint64'
  },
  IdentityJoinBody: { wallet: 'address' }
};

/**
 * The terms of an identity join a wallet signs, read from its typed data
 * (the node's draft: an IdentityJoin of a TxHeader and an IdentityJoinBody),
 * or null when it is no such join. The typed data hashes to the txId every
 * signature is of, so these are what was signed.
 */
export function joinTermsOf(typedData: ChainTypedData): JoinTerms | null {
  if (typedData?.primaryType !== 'IdentityJoin') return null;
  for (const [struct, fields] of Object.entries(JOIN_FIELDS)) {
    const members = typedData.types?.[struct];
    if (!Array.isArray(members)) return null;
    for (const [name, type] of Object.entries(fields)) {
      if (!members.some((it) => it?.name === name && it?.type === type)) {
        return null;
      }
    }
  }
  const { header, body } = (typedData.message ?? {}) as {
    header?: Record<string, unknown>;
    body?: Record<string, unknown>;
  };
  const text = (value: unknown) =>
    typeof value === 'string' ? value.trim().toLowerCase() : '';
  const principal = text(header?.principal);
  const keyId = ADDRESS_WORD.exec(text(header?.keyId));
  const joiner = text(body?.wallet);
  const notBefore = Number(header?.notBefore);
  const expiresAt = Number(header?.expiresAt);
  if (
    !TX_ID.test(principal) ||
    principal === ZERO_WORD ||
    Number(header?.keyType) !== WALLET_KEY_TYPE ||
    !keyId ||
    !ADDRESS.test(joiner) ||
    !Number.isSafeInteger(notBefore) ||
    !Number.isSafeInteger(expiresAt)
  ) {
    return null;
  }
  return {
    principal,
    signer: '0x' + keyId[1],
    joiner,
    notBefore,
    expiresAt
  };
}

/** Whether an operation type, by name or code, is IDENTITY_JOIN. */
function isIdentityJoin(opType: string | number): boolean {
  const it = String(opType).trim();
  return (
    it.toUpperCase() === IDENTITY_JOIN || Number(it) === IDENTITY_JOIN_CODE
  );
}

function badRequest(message: string): never {
  throw new BadRequestException(message);
}

/**
 * A join the chain would refuse as it stands: 400 with the relay's own
 * code (never the chain's names), so a caller can tell the reasons apart.
 */
function refuse(code: string, message: string): never {
  throw new CustomApiCompliantException(400, message, code);
}

/** 503 CHAIN_UNAVAILABLE: the chain could not be read for a check. */
function unavailable(what: string, why: string): CustomApiCompliantException {
  return new CustomApiCompliantException(
    503,
    `The 6529 Network could not be read to ${what}: ${why}`,
    'CHAIN_UNAVAILABLE'
  );
}

/** A wait in words: whole days, else whole hours, rounded up. */
function waitWords(ms: number): string {
  if (ms > 0 && ms % DAY_MS === 0) {
    const days = ms / DAY_MS;
    return days === 1 ? '1 day' : `${days} days`;
  }
  const hours = Math.max(1, Math.ceil(ms / 3_600_000));
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

/**
 * The co-signers (role 2) a join's `required` lists, checked: each a
 * wallet's (keyType 1), none twice, neither entry 0 nor the joining wallet,
 * in ascending order of address, at most MAX_JOIN_COSIGNERS. Whether each
 * is a long-standing wallet of the identity is the chain's state's
 * (checkControl).
 */
function checkCosigners(
  join: JoinTerms,
  required: readonly { role: number; key_type: number; signer: string }[]
): string[] {
  const listed = required
    .filter((it) => it.role === ROLE_COSIGNER)
    .map((it) => it.signer);
  if (listed.length > MAX_JOIN_COSIGNERS) {
    badRequest(
      `At most ${MAX_JOIN_COSIGNERS} other wallets of your identity can also sign a join`
    );
  }
  const seen = new Set<string>();
  listed.forEach((wallet, i) => {
    if (!ADDRESS.test(wallet)) {
      badRequest('Each wallet that also signs must be 0x and 40 hex digits');
    }
    if (wallet === join.signer) {
      badRequest(
        `${wallet} starts this join, so it is not listed again among the wallets that also sign`
      );
    }
    if (wallet === join.joiner) {
      badRequest(
        `${wallet} is the wallet joining, so it can't also sign for your identity`
      );
    }
    if (seen.has(wallet)) {
      badRequest(`${wallet} is listed twice among the wallets that also sign`);
    }
    if (i > 0 && wallet < listed[i - 1]) {
      badRequest(
        'List the wallets that also sign in ascending order of address'
      );
    }
    seen.add(wallet);
  });
  return listed;
}

/** A join's signers that have signing rules of their own (ownRulesOf). */
interface OwnRules {
  readonly starter: boolean;
  readonly cosigners: readonly string[];
}

/**
 * On the identity path (entry 0 has no rules of its own) every co-signer
 * counts: each must be senior, and one with rules of its own is refused,
 * since the chain would need its POLICY rule met by the join's signers and
 * the relay can't check that.
 */
function checkCosignersMayCount(
  cosigners: readonly string[],
  standing: ReadonlyMap<string, string>,
  ownRules: OwnRules
) {
  for (const wallet of cosigners) {
    if (standing.get(wallet) !== 'senior') {
      refuse(
        'WALLET_TOO_NEW',
        `${wallet} is too new to sign a change to your identity's wallets. Only long-standing wallets can also sign.`
      );
    }
    if (ownRules.cosigners.indexOf(wallet) >= 0) {
      refuse(
        'WALLET_HAS_OWN_RULES',
        `${wallet} has its own signing rules, which the relay can't check for a join. Only wallets of your identity without their own signing rules can also sign.`
      );
    }
  }
}

/**
 * The limits on waiting changes (0x2117 CHANGE_LIMIT) for a join that will
 * wait: entry 0's pending changes and the identity's, as the head shows
 * them. Then, at send time, the joins this relay sent that will wait and
 * the head doesn't show yet (not pending, lapsed or applied): when only
 * they pass a limit, WAIT_FOR_SENT_JOINS, which leaves the join pending.
 */
function checkWaitingLimits(
  control: ChainIdentityControl,
  held: HeldJoin,
  starterRules: boolean,
  sent: readonly SentJoin[],
  delay: string
) {
  const { signer } = held.join;
  const why = starterRules
    ? `${signer} has its own signing rules, so the 6529 Network counts its signature alone and this join would wait`
    : `This join would wait ${delay}`;
  const proposed = control.pending.filter(
    (it) => lower(it.proposer) === signer
  ).length;
  const waiting = control.pending.length;
  if (proposed >= MAX_WAITING_PER_WALLET) {
    refuse(
      'TOO_MANY_WAITING_CHANGES',
      `${why}, and ${signer} already started ${proposed} changes that are waiting. A wallet can have at most ${MAX_WAITING_PER_WALLET} waiting. Cancel one, or start this join after one applies.`
    );
  }
  if (waiting >= MAX_WAITING_PER_IDENTITY) {
    refuse(
      'TOO_MANY_WAITING_CHANGES',
      `${why}, and your identity already has ${waiting} changes waiting, the most the 6529 Network holds. Cancel one, or start this join after one applies.`
    );
  }
  const counted = unseenWaitingJoins(control, starterRules, sent);
  const unseen = counted.length;
  const retry =
    'It stays pending. Retry it after one of them applies, is cancelled or fails.';
  if (proposed + unseen >= MAX_WAITING_PER_WALLET) {
    throw new WaitForSentJoins(
      `${why}, and ${signer} already started ${proposed + unseen} changes that are waiting or just sent. A wallet can have at most ${MAX_WAITING_PER_WALLET} waiting. ${retry}`,
      counted
    );
  }
  if (waiting + unseen >= MAX_WAITING_PER_IDENTITY) {
    throw new WaitForSentJoins(
      `${why}, and your identity has ${waiting + unseen} changes waiting or just sent, the most the 6529 Network holds. ${retry}`,
      counted
    );
  }
}

/**
 * A limit only joins just sent pass, which the chain doesn't show yet: not
 * a refusal, as they may still fail. The join stays pending. `counted`:
 * the sent joins counted.
 */
class WaitForSentJoins extends CustomApiCompliantException {
  constructor(
    message: string,
    readonly counted: readonly SentJoin[]
  ) {
    super(409, message, WAIT_FOR_SENT_JOINS);
  }
}

/**
 * The signers the rule counts (`decide`): entry 0 alone when it has rules
 * of its own (the wallet path), else entry 0 and each co-signer.
 */
function countedSigners(
  starterRules: boolean,
  cosigners: readonly string[]
): number {
  return starterRules ? 1 : 1 + cosigners.length;
}

/**
 * The sent joins that will wait and that the head doesn't show: not a
 * pending or lapsed change (by their change id), their joining wallet not
 * bound. Each from the same entry 0, so it counts alone when entry 0 has
 * rules of its own; else it waits when its signers are too few.
 */
function unseenWaitingJoins(
  control: ChainIdentityControl,
  starterRules: boolean,
  sent: readonly SentJoin[]
): SentJoin[] {
  const seen = new Set(
    control.pending.concat(control.lapsed).map((it) => lower(it.changeId))
  );
  const bound = new Set(control.wallets.map((it) => lower(it.wallet)));
  const atOnce = control.atOnceSigners ?? Number.POSITIVE_INFINITY;
  return sent.filter(
    (it) =>
      !seen.has(joinChangeId(it.txId)) &&
      !bound.has(it.held.join.joiner) &&
      countedSigners(starterRules, it.held.cosigners) < atOnce
  );
}

function lower(value: string): string {
  return value.trim().toLowerCase();
}

/** The wallet that signed `txId` with this 65-byte signature, or null. */
export function walletSignerOf(txId: string, sig: string): string | null {
  try {
    return recoverAddress(txId, sig).toLowerCase();
  } catch {
    return null;
  }
}

function isSigner(op: PendingOperation, wallet: string): boolean {
  const me = lower(wallet);
  return op.signers.some((it) => it.signer === me);
}

/** A party is one of the operation's signers; its creator is one too. */
function isParty(op: PendingOperation, wallet: string): boolean {
  return op.created_by === lower(wallet) || isSigner(op, wallet);
}

/**
 * The codes in the client's REFUSALS that refuse the operation itself: it
 * wasn't taken and won't be as it is. The rest of that list is the gateway
 * refusing this backend's own access or request (unauthorized, forbidden,
 * bad_path, ...). That says nothing against the operation, and it wasn't
 * taken, so it may be sent again.
 */
const OPERATION_REFUSALS = [
  'inadmissible',
  'not_admitted',
  'bad_request',
  'too_large',
  'body_too_large',
  'head_too_large',
  'bad_body'
];

/**
 * What a failed submit says of the transaction.
 * - `unknown`: it may have landed. The client throws outcome_unknown once
 *   the request may have reached the node (a 504, another 5xx, a timeout, a
 *   connection lost on the way, or an answer of another transaction than
 *   the drafted one, whose txId it carries). It is never sent again: that
 *   would be refused as a duplicate. The chain says what became of it.
 * - `refused`: the node refused the operation itself.
 * - `not_taken`: the node surely didn't take it (the client already sent it
 *   again after a 503, a 429 or a connection that never opened), the
 *   request never left this backend (the client not configured, or one of
 *   its own checks before sending), or the gateway refused this backend's
 *   access. It may be sent again.
 */
export interface SubmitFailure {
  readonly outcome: 'unknown' | 'refused' | 'not_taken';
  /** The draft's txId. */
  readonly txId: string;
  /** Another txId the node named, when it isn't the draft's. */
  readonly nodeTxId: string | null;
  /** The client's error code, when it gave one. */
  readonly code: string | null;
  readonly message: string;
}

export function submitFailure(error: unknown, txId: string): SubmitFailure {
  const message = (error as Error)?.message ?? String(error);
  const failure = (
    outcome: SubmitFailure['outcome'],
    code: string | null,
    named?: string
  ): SubmitFailure => {
    const other = named?.toLowerCase();
    return {
      outcome,
      txId,
      nodeTxId: other && other !== txId ? other : null,
      code,
      message
    };
  };
  if (!(error instanceof ChainGatewayError)) {
    // Not one the client classified: nothing says the request never left.
    return failure('unknown', null);
  }
  if (error.code === 'outcome_unknown') {
    return failure('unknown', error.code, error.txId);
  }
  // The client's own refusals before sending (no status): its settings, or
  // an argument it checks. Nothing reached the node.
  if (
    error.code === 'not_configured' ||
    (error.code === 'bad_request' && error.status === null)
  ) {
    return failure('not_taken', error.code);
  }
  if (OPERATION_REFUSALS.indexOf(error.code) >= 0) {
    return failure('refused', error.code, error.txId);
  }
  return failure('not_taken', error.code);
}

/** What the relay records and answers when a submit's outcome is unknown. */
function unknownMessage(failure: SubmitFailure): string {
  return failure.nodeTxId
    ? `The 6529 Network took ${failure.nodeTxId}, not ${failure.txId}: ask the chain for both (${failure.message})`
    : `The 6529 Network may have taken ${failure.txId}: ask the chain for it before sending it again (${failure.message})`;
}

/**
 * An operation's `result`, which always says its `outcome`: `accepted`
 * (the node took it: its answer, or what the chain holds as `tx`),
 * `unknown` (it may have landed) or `refused` (it didn't and won't: the
 * node's `code`, or `expired`).
 */
function acceptedResult(result: ChainSubmitResult): string {
  return JSON.stringify({ ...result, outcome: 'accepted' });
}

function unknownResult(txId: string, nodeTxId: string | null): string {
  return JSON.stringify({
    txId,
    outcome: 'unknown',
    ...(nodeTxId ? { nodeTxId } : {})
  });
}

function refusedResult(
  txId: string,
  code: string | null,
  more: Record<string, unknown> = {}
): string {
  return JSON.stringify({ txId, outcome: 'refused', code, ...more });
}

/** A sent operation's result that the chain has yet to make final. */
interface OpenResult {
  readonly result: Record<string, unknown>;
  readonly outcome: 'unknown' | 'accepted';
  /** Another txId the node named. */
  readonly nodeTxId: string | null;
  /**
   * When a read last asked the chain (Unix ms), as stored, or null. A
   * read's write applies only while it is still this one.
   */
  readonly checkedAt: number | null;
}

/**
 * The result of a SUBMITTED operation while the chain has yet to settle
 * it: unknown, or accepted but not yet final in a block. Null otherwise.
 */
function openResultOf(op: PendingOperation): OpenResult | null {
  if (op.status !== 'SUBMITTED' || !op.result_json) return null;
  try {
    const result = JSON.parse(op.result_json) as Record<string, unknown>;
    const outcome = result?.outcome;
    const final =
      (result?.tx as { status?: unknown } | undefined)?.status === 'final';
    if (outcome !== 'unknown' && !(outcome === 'accepted' && !final)) {
      return null;
    }
    return {
      result,
      outcome,
      nodeTxId: typeof result.nodeTxId === 'string' ? result.nodeTxId : null,
      checkedAt: typeof result.checkedAt === 'number' ? result.checkedAt : null
    };
  } catch {
    return null;
  }
}

/**
 * When a sent join the chain has settled stops counting against the limits
 * on waiting changes: the height a read of the head must reach to show what
 * it did, 0 when nothing landed, or null while it still counts.
 * - Final in a block (SUBMITTED, its `tx` final), or failed in a block
 *   (FAILED with the chain's `tx` stored): that block's height.
 * - FAILED with no `tx` stored (it expired held nowhere, or the node
 *   refused it before it landed), or PENDING again (the node surely didn't
 *   take it) and maybe cancelled since: 0.
 * - A stored `tx` without a height, or a result that can't be read: null.
 */
function settledFloor(op: PendingOperation): number | null {
  if (op.status === 'PENDING' || op.status === 'CANCELLED') return 0;
  let result: unknown;
  try {
    result = JSON.parse(op.result_json ?? 'null');
  } catch {
    return null;
  }
  if (!result || typeof result !== 'object') return null;
  const tx = (result as { tx?: { status?: unknown; height?: unknown } }).tx;
  if (op.status === 'FAILED') {
    return tx === undefined ? 0 : blockHeightOf(tx);
  }
  return tx?.status === 'final' ? blockHeightOf(tx) : null;
}

/** A stored `tx`'s block height, or null when it has none. */
function blockHeightOf(tx: { height?: unknown } | null): number | null {
  const height = tx?.height;
  return typeof height === 'number' &&
    Number.isSafeInteger(height) &&
    height > 0
    ? height
    : null;
}

/**
 * Whether a read of the identity's control shows what a settled sent join
 * did (settledFloor): always when nothing landed, else once the read's
 * height reaches its block's. A read without a height shows no block.
 * Also whether a read is no older than an earlier read at that height.
 */
function readShows(control: ChainIdentityControl, floor: number): boolean {
  if (floor === 0) return true;
  const height = control.readHeight;
  return typeof height === 'number' && height >= floor;
}

/**
 * The floors (settledFloor) of the sent joins already settled when listed,
 * by txId. One still open, or whose stored result can't be read, has none.
 */
function listedFloors(sent: readonly SentJoin[]): Map<string, number> {
  const floors = new Map<string, number>();
  for (const it of sent) {
    const floor = openResultOf(it.op) ? null : settledFloor(it.op);
    if (floor !== null) floors.set(it.txId, floor);
  }
  return floors;
}

/**
 * The sent joins a read of the head counts: each without a floor, and each
 * whose floor the read doesn't show (readShows).
 */
function countedOn(
  control: ChainIdentityControl,
  sent: readonly SentJoin[],
  floors: ReadonlyMap<string, number>
): SentJoin[] {
  return sent.filter((it) => {
    const floor = floors.get(it.txId);
    return floor === undefined || !readShows(control, floor);
  });
}

/**
 * Where the chain has a transaction: in a block or the pool (`tx`), held
 * nowhere as of the chain time of the read (`notHeldAt`, null when the
 * answer carried none), or null when it can't say in time.
 */
type ChainPlace =
  | { readonly tx: ChainTx }
  | { readonly notHeldAt: number | null }
  | null;

/**
 * A chain result in the words a refusal of the node has: its code as 0x and
 * four capital hex digits, its name, and its detail when it has one
 * ("0x210E REJOIN_WAIT, detail 1"), which is what callers read a refusal's
 * name and detail from.
 */
function resultWords(tx: ChainTx): string {
  const name = tx.result?.name ?? 'failed';
  const raw = tx.result?.code;
  const text = typeof raw === 'string' ? raw.trim() : '';
  const code =
    typeof raw === 'number'
      ? raw
      : /^(?:0x[0-9a-f]+|\d+)$/i.test(text)
        ? Number(text)
        : NaN;
  const detail = tx.result?.detail;
  const words =
    Number.isSafeInteger(code) && code >= 0 && code <= 0xffff
      ? `0x${code.toString(16).toUpperCase().padStart(4, '0')} ${name}`
      : name;
  return Number.isSafeInteger(detail) ? `${words}, detail ${detail}` : words;
}

/** Whether an operation has been sent: its state is the chain's now. */
function isSent(op: PendingOperation): boolean {
  return op.status === 'SUBMITTED' || op.status === 'FAILED';
}

const TIMED_OUT = Symbol('timed out');

/** A promise's value, or TIMED_OUT once `ms` have passed first. */
async function within<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** MySQL rolled this transaction back to break a deadlock. */
function isDeadlock(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ER_LOCK_DEADLOCK';
}

/** Two first posts of one operation at once: the second insert lost. */
function isInsertRace(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ER_DUP_ENTRY' || isDeadlock(error);
}

function hexBytes(hex: string): number {
  return (lower(hex).length - 2) / 2;
}

/** The gateway's own wait, in seconds, from 1 to 60 (5 when it gave none). */
function retryAfterSecondsOf(error: ChainGatewayError): number {
  const ms = (error as { retryAfterMs?: number }).retryAfterMs;
  return Math.min(60, Math.max(1, Math.ceil((ms ?? 5000) / 1000)));
}

/** A gateway answering 429 or 503 (after the client's own retries). */
function isBusy(error: unknown): boolean {
  return (
    error instanceof ChainGatewayError &&
    (error.status === 429 || error.status === 503)
  );
}

/**
 * A direct submit's failure as an API answer. Each carries `tx_id` and an
 * `outcome`: `refused` (422), `unknown` (502: it may have landed, so ask the
 * chain and don't send it again) or `not_taken` (it may be sent again: 503
 * CHAIN_BUSY with Retry-After when the gateway was busy or rate limiting,
 * else 502).
 */
function gatewayFailure(error: unknown, txId: string): never {
  const failure = submitFailure(error, txId);
  const details: ApiErrorDetails = {
    tx_id: txId,
    outcome: failure.outcome,
    ...(failure.nodeTxId ? { node_tx_id: failure.nodeTxId } : {})
  };
  if (failure.outcome === 'refused') {
    throw new CustomApiCompliantException(
      422,
      `The 6529 Network refused the operation: ${failure.message}`,
      'CHAIN_REFUSED',
      details
    );
  }
  if (failure.outcome === 'unknown') {
    throw new CustomApiCompliantException(
      502,
      unknownMessage(failure),
      'CHAIN_OUTCOME_UNKNOWN',
      details
    );
  }
  if (isBusy(error)) {
    throw new RetryLaterException(
      503,
      `The 6529 Network is busy: ${failure.message}`,
      'CHAIN_BUSY',
      retryAfterSecondsOf(error as ChainGatewayError),
      details
    );
  }
  throw new CustomApiCompliantException(
    502,
    `The 6529 Network could not be reached: ${failure.message}`,
    'CHAIN_UNAVAILABLE',
    details
  );
}

/**
 * A gateway read's failure (a session key's caller check) as an API answer:
 * never CHAIN_REFUSED. 503 CHAIN_BUSY with Retry-After when the gateway was
 * busy or rate limiting, else 502 CHAIN_UNAVAILABLE: send again later.
 */
function readFailure(error: unknown): never {
  if (!(error instanceof ChainGatewayError)) throw error;
  if (isBusy(error)) {
    throw new RetryLaterException(
      503,
      `The 6529 Network is busy: ${error.message}`,
      'CHAIN_BUSY',
      retryAfterSecondsOf(error)
    );
  }
  throw new CustomApiCompliantException(
    502,
    `The 6529 Network could not be reached: ${error.message}`,
    'CHAIN_UNAVAILABLE'
  );
}

/** Whether a held signer list is the given one: same roles, key types, wallets. */
function sameSigners(
  held: readonly { role: number; key_type: number; signer: string }[],
  given: readonly { role: number; key_type: number; signer: string }[]
): boolean {
  return (
    held.length === given.length &&
    held.every((expected) =>
      given.some(
        (signer) =>
          signer.role === expected.role &&
          signer.key_type === expected.key_type &&
          signer.signer === expected.signer
      )
    )
  );
}

/**
 * Relays operations people sign with their wallets to the 6529 chain
 * through the gateway's service lane, and holds an identity join, which
 * needs the identity's wallet, the joining one and any other wallets of
 * the identity listed to also sign, until all have signed. Each signature
 * is checked against its signer before it is kept; the chain checks
 * everything again. Under the identity control rule (rule version 11) a
 * join is held, and sent, only while the chain would take it as it
 * stands.
 *
 * It also relays the operations a session key signs under its grant
 * (SESSION_KEY_OPS: profile edits, votes, poll ballots, ratings, and proxy
 * TDH revokes and ratings), only those and only for the identity of the
 * signed-in wallet. For a PTDH_RATE that is the grantee's identity, the
 * transaction's principal; the chain writes the rating as the grantor's.
 * The chain checks the key, its grant and the grant's budgets.
 *
 * Every relayed write counts against the signed-in wallet's and the source
 * address's budgets; a session key's also against its identity's.
 */
export class ChainRelayService {
  private readonly throttle: ChainRelayThrottle;

  constructor(
    private readonly gateway: Gateway = chainGatewayClient,
    private readonly db: ChainPendingOperationsDb = chainPendingOperationsDb,
    private readonly now: () => number = () => Date.now(),
    private readonly waits: {
      /** For a read of a sent operation's place on the chain. */
      readonly chainCheckMs?: number;
      /** For the gateway's reads when a join is held. */
      readonly gatewayReadMs?: number;
    } = {},
    limiter: RelayRateLimiter = rateLimitingService,
    limits: () => RelayRateLimits = chainRelayRateLimitsFromEnv
  ) {
    this.throttle = new ChainRelayThrottle(limiter, limits);
  }

  /** The chain's maxValidityMs as last read, and when. */
  private maxValidity: { readonly ms: number; readonly at: number } | null =
    null;

  /**
   * Relays a fully signed operation. `txId` is its draft's, which every
   * signer signed: the node's answer must be of it, and a failure names it.
   * `caller` is the signed-in wallet and `address` the request's source
   * address: they are rate limited, and a session key's operation must be
   * for the caller's identity.
   */
  async submit(
    request: RelaySubmitRequest,
    caller?: string,
    address?: string | null
  ): Promise<RelaySubmitResult> {
    const txId = lower(String(request.txId ?? ''));
    if (!TX_ID.test(txId)) badRequest('tx_id must be 32 bytes of 0x hex');
    const bytes = 'signed' in request ? request.signed : request.unsigned;
    if ('signed' in request) {
      const hex = lower(request.signed);
      if (!HEX_BYTES.test(hex) || hexBytes(hex) > MAX_SIGNED_BYTES) {
        badRequest(`signed must be 0x hex bytes, at most ${MAX_SIGNED_BYTES}`);
      }
    } else {
      this.checkUnsigned(request.unsigned, MAX_UNSIGNED_BYTES);
    }
    const head = readEnvelopeHead(bytes);
    // Waves operations open on the 6529 chain at the switch-on: none is
    // relayed before it, whoever signs it (chain-relay-waves.ts).
    assertWavesOperationOpen(head, this.now());
    const viaGrant =
      (head !== null &&
        (head.keyType !== WALLET_KEY_TYPE || head.authRef !== null)) ||
      ('signatures' in request &&
        request.signatures.some((it) => it.keyType !== WALLET_KEY_TYPE));
    if (viaGrant) {
      this.checkGrantSigned(request, head);
    } else if ('signatures' in request) {
      request.signatures.forEach((it) => this.checkSignatureShape(it));
    }
    if (caller) {
      await this.throttle.take(
        ChainRelayThrottle.callerBuckets(caller, address)
      );
    }
    if (viaGrant) {
      await this.checkGrantCaller(head!, caller);
      await this.throttle.take([{ kind: 'principal', id: head!.principal }]);
    }
    let result: ChainSubmitResult;
    try {
      result = await this.gateway.submit({ ...request, txId });
    } catch (error) {
      return gatewayFailure(error, txId);
    }
    if (head && result.opType !== undefined && result.opType !== head.opType) {
      logger.error(
        `[RELAY ${txId}] the gateway read operation ${result.opType}, the envelope says ${head.opType}`
      );
    }
    return { ...result, outcome: 'accepted' };
  }

  /**
   * An operation signed under a grant: a session key (keyType 2, or 1 for a
   * secp256k1 key) with its grant in authRef, a non-zero principal, one of
   * SESSION_KEY_OPS, one signature (role 0, the header's key type, 64 or 65
   * bytes) in either request form, and at most MAX_SESSION_OP_BYTES whole.
   */
  private checkGrantSigned(
    request: RelaySubmitRequest,
    head: EnvelopeHead | null
  ) {
    if (!head) {
      badRequest('The operation is not a 6529 Network transaction');
    }
    const sigBytes = GRANT_SIG_BYTES[head.keyType];
    if (head.authRef === null || sigBytes === undefined) {
      badRequest(
        'Only wallets (keyType 1) and session keys (keyType 1 or 2, with their grant) sign the operations relayed here'
      );
    }
    if (!SESSION_KEY_OPS.has(head.opType)) {
      badRequest(
        'A session key may not sign this operation: sign it with your wallet'
      );
    }
    if (head.principal === ZERO_WORD) {
      badRequest('A session key signs for an identity: principal is zero');
    }
    const oneSignature = `A session key's operation carries one signature: role 0, keyType ${head.keyType}, ${sigBytes} bytes, nothing after it`;
    let signatures: readonly ChainSignature[];
    let wholeBytes: number;
    if ('signed' in request) {
      const split = splitSingleSignature(request.signed, sigBytes);
      if (!split) badRequest(oneSignature);
      signatures = [split.signature];
      wholeBytes = hexBytes(request.signed);
    } else {
      signatures = request.signatures;
      wholeBytes =
        hexBytes(request.unsigned) +
        signatureListBytes(signatures.map((it) => hexBytes(it.sig)));
    }
    const [signature, ...more] = signatures;
    if (
      more.length ||
      signature?.role !== 0 ||
      signature.keyType !== head.keyType ||
      !HEX_BYTES.test(lower(signature.sig)) ||
      hexBytes(signature.sig) !== sigBytes
    ) {
      badRequest(oneSignature);
    }
    if (wholeBytes > MAX_SESSION_OP_BYTES) {
      badRequest(
        `A session key's operation is at most ${MAX_SESSION_OP_BYTES} bytes with its signature`
      );
    }
  }

  /**
   * The signed-in wallet must be bound to the identity the key signs for.
   * The identity is read at the latest finalized height the gateway client
   * pinned, a few seconds behind the head: a wallet bound in the last blocks
   * reads as unbound until they finalize.
   */
  private async checkGrantCaller(head: EnvelopeHead, caller?: string) {
    if (!caller) {
      throw new ForbiddenException("Sign in to send a session key's operation");
    }
    let principalId: string | null;
    try {
      principalId =
        (await this.gateway.getIdentityByWallet(caller))?.principalId ?? null;
    } catch (error) {
      return readFailure(error);
    }
    if (!principalId || lower(principalId) !== head.principal) {
      throw new ForbiddenException(
        'The session key signs for an identity your wallet is not bound to'
      );
    }
  }

  private checkUnsigned(unsigned: string, maxBytes: number) {
    const hex = lower(unsigned);
    if (!HEX_BYTES.test(hex) || (hex.length - 2) / 2 > maxBytes) {
      badRequest(`unsigned must be 0x hex bytes, at most ${maxBytes}`);
    }
  }

  private checkSignatureShape(signature: ChainSignature) {
    if (!Number.isInteger(signature.role) || signature.role < 0) {
      badRequest('A signature needs its role');
    }
    if (signature.keyType !== WALLET_KEY_TYPE) {
      badRequest('Only wallet signatures (keyType 1) are accepted here');
    }
    if (!SIGNATURE.test(lower(signature.sig))) {
      badRequest('A signature must be 65 bytes of 0x hex');
    }
  }

  /**
   * Checks a join to hold and returns its terms. Everything held is read
   * from the typed data, which hashes to the txId every signature is of;
   * a given field that says otherwise is refused, so no wallet can show
   * another wallet an operation that isn't what it would sign.
   */
  private checkInput(input: PendingOperationInput): HeldJoin {
    if (!TX_ID.test(lower(input.txId)))
      badRequest('txId must be 32 bytes of 0x hex');
    this.checkUnsigned(input.unsigned, MAX_JOIN_UNSIGNED_BYTES);
    if (
      JSON.stringify(input.typedData ?? null).length > MAX_JOIN_TYPED_DATA_CHARS
    ) {
      badRequest('typed_data is too large');
    }
    if (typedDataDigest(input.typedData) !== lower(input.txId)) {
      badRequest('typed_data does not hash to tx_id');
    }
    if (!isIdentityJoin(input.opType)) {
      badRequest('Only identity joins (IDENTITY_JOIN) are held here');
    }
    const join = joinTermsOf(input.typedData);
    if (!join) {
      badRequest(
        "typed_data is not an identity join's, signed by a wallet (keyType 1)"
      );
    }
    if (input.principal === null || lower(input.principal) !== join.principal) {
      badRequest("principal is not the typed data's");
    }
    if (input.expiresAt !== join.expiresAt) {
      badRequest("expires_at is not the typed data's");
    }
    const given = input.required.map((it) => ({
      role: it.role,
      key_type: it.keyType,
      signer: lower(String(it.signer ?? ''))
    }));
    const cosigners = checkCosigners(join, given);
    const expected = joinSigners(join, cosigners).map((it) => ({
      ...it,
      role: chainRoleOf(it.role)
    }));
    if (!sameSigners(expected, given)) {
      badRequest(
        "required must name the typed data's signer in role 0 and its joining wallet in role 4, each once, and only other wallets that also sign besides them"
      );
    }
    return { join, cosigners };
  }

  private checkSignature(
    txId: string,
    signer: { signer: string },
    signature: ChainSignature
  ) {
    this.checkSignatureShape(signature);
    if (walletSignerOf(txId, lower(signature.sig)) !== lower(signer.signer)) {
      badRequest(
        `The signature given is not ${signer.signer}'s signature of this operation`
      );
    }
  }

  /**
   * The stored signer a signature given with a new join is for, its
   * signature checked: entry 0's or the joining wallet's by its role, a
   * co-signer's (role 2) by the wallet that made it, recovered once, which
   * must be one the join lists.
   */
  private signerOfGiven(
    txId: string,
    signers: readonly HeldSigner[],
    signature: ChainSignature
  ): HeldSigner {
    if (signature.role === ROLE_COSIGNER) {
      this.checkSignatureShape(signature);
      const wallet = walletSignerOf(txId, lower(signature.sig));
      const signer = signers.find(
        (it) => chainRoleOf(it.role) === ROLE_COSIGNER && it.signer === wallet
      );
      if (!signer) {
        badRequest(
          'A signature given is not from one of the other wallets this join lists to sign'
        );
      }
      return signer;
    }
    const signer =
      signature.role === ROLE_SIGNER || signature.role === ROLE_JOINER
        ? signers.find((it) => it.role === signerSlot(signature.role))
        : undefined;
    if (!signer) badRequest(`No signer has role ${signature.role}`);
    this.checkSignature(txId, signer, signature);
    return signer;
  }

  /**
   * A new join's window must be one the chain takes: unexpired, and from
   * its notBefore to its expiry and from now to its expiry at most the
   * chain's maxValidityMs. That also bounds how long it is held.
   */
  private async checkWindow(join: JoinTerms) {
    if (join.expiresAt <= this.now()) {
      badRequest('The operation has expired: draft it again');
    }
    const max = await this.maxValidityMs();
    if (
      join.expiresAt - join.notBefore > max ||
      join.expiresAt > this.now() + max
    ) {
      badRequest(
        `A join may be valid for at most ${max} ms (the chain's maxValidityMs): draft it again`
      );
    }
  }

  /** The chain's maxValidityMs, read now and then; a day when unreadable. */
  private async maxValidityMs(): Promise<number> {
    const now = this.now();
    if (this.maxValidity && now - this.maxValidity.at < OPS_TTL_MS) {
      return this.maxValidity.ms;
    }
    try {
      const ops = await within(this.gateway.getOps(), this.gatewayReadMs);
      const ms = ops === TIMED_OUT ? NaN : Number(ops?.maxValidityMs);
      if (Number.isSafeInteger(ms) && ms > 0) {
        this.maxValidity = { ms, at: now };
        return ms;
      }
    } catch (error) {
      logger.warn(
        `[RELAY OPS UNREAD] ${(error as Error)?.message ?? error}: taking a day`
      );
    }
    return DEFAULT_MAX_VALIDITY_MS;
  }

  /**
   * The wallet signing in role 0 must be a wallet of the identity it joins
   * another wallet to, now (at the latest finalized height). Otherwise any
   * wallet could put joins to any identity in another wallet's list. When
   * the chain can't be read, nothing is held unchecked: 503.
   */
  private async checkMembership(join: JoinTerms) {
    const identity = await this.chainRead(
      'check the join',
      this.gateway.getIdentityByWallet(join.signer)
    );
    const principal = lower(identity?.principalId ?? '');
    if (principal !== join.principal) {
      badRequest(
        'The wallet signing in role 0 is not a wallet of the identity the join is to'
      );
    }
  }

  /**
   * The identity control rule's checks (rule version 11, chain-exec
   * control.rs `decide` and `propose`), on the identity's control as the
   * chain's head reads it, so the relay never sends a join the chain would
   * refuse in a block, its fee taken. Run before a join is held, and again
   * just before it is sent (checkWithSent), there with the joins this relay
   * sent for the identity from the same wallet that the read doesn't show.
   *
   * - Each signer must be a wallet of the identity (step 9).
   * - The rule decides (no policy in force): entry 0 must be a senior
   *   wallet of the identity (else 0x2116 NOT_SENIOR). Under rule version
   *   9's wallet rules an entry 0 with a policy of its own counts as the
   *   identity's one signer (`decide`'s wallet path): its co-signers aren't
   *   counted or checked, so its join waits unless it is the identity's
   *   one senior wallet. Otherwise (the identity path)
   *   every co-signer must be senior too, and one with a policy of its own
   *   would need that POLICY rule met by the join's signers (else 0x0212
   *   SIGNER_THRESHOLD in the block, the fee taken), which the relay can't
   *   check: such a co-signer is refused. A join signed by more than half
   *   of the identity's senior wallets applies at once; one signed by fewer
   *   waits memberChangeDelayMs as a pending change, and is refused while
   *   entry 0 already proposed 2 pending changes or the identity has 32
   *   (0x2117 CHANGE_LIMIT).
   * - A policy in force: step 9 checks the POLICY rule; the relay only
   *   checks each co-signer is a wallet of the identity.
   * - No control rule: the relay holds a join of entry 0 and the joining
   *   wallet only, as before.
   *
   * Returns the words to show when the join will wait, or null. Throws a
   * refusal (400, with its code; WAIT_FOR_SENT_JOINS when only joins this
   * relay just sent would pass the limit), or 503 CHAIN_UNAVAILABLE when
   * the chain can't be read.
   */
  private async checkControl(held: HeldJoin): Promise<string | null> {
    const control = await this.controlOf(held.join.principal);
    return await this.checkOnControl(
      control,
      held,
      [],
      this.ownRulesOnce(held)
    );
  }

  /**
   * The identity's control at the chain's head, for a check: bounded, and
   * 503 CHAIN_UNAVAILABLE when it can't be read or no identity has that id.
   */
  private async controlOf(principal: string): Promise<ChainIdentityControl> {
    const control = await this.chainRead(
      'check the join',
      this.gateway.getIdentityControl(principal)
    );
    if (!control) {
      throw unavailable('check the join', 'its identity was not found');
    }
    return control;
  }

  /**
   * checkControl's checks, on this read of the identity's control, with
   * `sent` counted as joins it doesn't show. `rules` gives the signers'
   * own rules (ownRulesOf), read at most once for a check: a second pass of
   * the same check reuses the first's.
   */
  private async checkOnControl(
    control: ChainIdentityControl,
    held: HeldJoin,
    sent: readonly SentJoin[],
    rules: () => Promise<OwnRules>
  ): Promise<string | null> {
    const { join, cosigners } = held;
    if (!control.controlRule) {
      if (cosigners.length) {
        refuse(
          'COSIGNERS_NOT_TAKEN',
          "This relay doesn't take other wallets' signatures on a join yet. Draft it with your identity's wallet and the joining wallet only."
        );
      }
      return null;
    }
    // One read of the head's state: the identity's wallets, each with its
    // standing, whether or not a policy is in force.
    const standing = new Map(
      control.wallets.map((it) => [lower(it.wallet), it.standing])
    );
    for (const wallet of [join.signer, ...cosigners]) {
      if (!standing.has(wallet)) {
        refuse(
          'NOT_IDENTITY_WALLET',
          `${wallet} is not a wallet of your identity`
        );
      }
    }
    if (!control.decides) return null;
    if (standing.get(join.signer) !== 'senior') {
      refuse(
        'WALLET_TOO_NEW',
        `${join.signer} is too new to start a change to your identity's wallets. Start it from a long-standing wallet.`
      );
    }
    const ownRules = await rules();
    if (!ownRules.starter) {
      checkCosignersMayCount(cosigners, standing, ownRules);
    }
    // More than half of the seniors (atOnceSigners) apply it at once.
    const signers = countedSigners(ownRules.starter, cosigners);
    const atOnce = control.atOnceSigners ?? Number.POSITIVE_INFINITY;
    if (signers >= atOnce) return null;
    const delay = waitWords(control.memberChangeDelayMs);
    checkWaitingLimits(control, held, ownRules.starter, sent, delay);
    return ownRules.starter
      ? `${join.signer} has its own signing rules, so the 6529 Network counts its signature alone and holds this join for ${delay} after it takes it. Any long-standing wallet of your identity can cancel it until then.`
      : `This join has ${signers} of the ${control.atOnceSigners} signatures from long-standing wallets it needs to apply at once, so the 6529 Network holds it for ${delay} after it takes it. Any long-standing wallet of your identity can cancel it until then.`;
  }

  /**
   * ownRulesOf for a held join's signers, read the first time it is asked
   * and given again after that.
   */
  private ownRulesOnce(held: HeldJoin): () => Promise<OwnRules> {
    let read: Promise<OwnRules> | null = null;
    return () => {
      if (!read) read = this.ownRulesOf(held.join.signer, held.cosigners);
      return read;
    };
  }

  /**
   * Which of a join's signers have signing rules of their own (rule
   * version 9's wallet rules), read at the head in parallel, one bounded
   * read for all: entry 0 (`starter`) and the co-signers that have them.
   * A join without co-signers reads none: entry 0 counts as one signer
   * either way.
   */
  private async ownRulesOf(
    starter: string,
    cosigners: readonly string[]
  ): Promise<OwnRules> {
    if (!cosigners.length) return { starter: false, cosigners: [] };
    const rules = await this.chainRead(
      'check the join',
      Promise.all(
        [starter, ...cosigners].map((it) => this.gateway.getWalletRules(it))
      )
    );
    return {
      starter: rules[0] !== null,
      cosigners: cosigners.filter((_, i) => rules[i + 1] !== null)
    };
  }

  /**
   * A gateway read for a check, bounded: its answer, or 503
   * CHAIN_UNAVAILABLE when it fails or is slow, so nothing is held or sent
   * unchecked.
   */
  private async chainRead<T>(what: string, read: Promise<T>): Promise<T> {
    let answer: T | typeof TIMED_OUT;
    try {
      answer = await within(read, this.gatewayReadMs);
    } catch (error) {
      throw unavailable(what, `${(error as Error)?.message ?? error}`);
    }
    if (answer === TIMED_OUT) {
      throw unavailable(what, `no answer in ${this.gatewayReadMs} ms`);
    }
    return answer;
  }

  /**
   * What became of a join final in a block (JoinOutcome), from one read of
   * its identity's control at the head, or null when that read fails or
   * says neither.
   */
  private async joinOutcome(op: PendingOperation): Promise<JoinOutcome | null> {
    const joiner = op.signers.find((it) => it.role === signerSlot(ROLE_JOINER));
    if (!op.principal || !joiner) return null;
    let control: ChainIdentityControl | null;
    try {
      const read = await within(
        this.gateway.getIdentityControl(op.principal),
        this.chainCheckMs
      );
      if (read === TIMED_OUT) return null;
      control = read;
    } catch (error) {
      logger.warn(
        `[RELAY ${op.tx_id} CONTROL READ FAILED] ${(error as Error)?.message ?? error}`
      );
      return null;
    }
    // The pending change this join became, by its id: exact even when
    // another change waits to join the same wallet.
    const id = joinChangeId(op.tx_id);
    const change = (control?.pending ?? []).find(
      (it) => lower(it.changeId) === id
    );
    if (change) {
      return { state: 'waiting', changeId: id, dueMs: change.dueMs };
    }
    const bound = (control?.wallets ?? []).some(
      (it) => lower(it.wallet) === joiner.signer
    );
    return bound ? { state: 'applied' } : null;
  }

  /**
   * Holds an identity join until the joining wallet, and any co-signers it
   * lists (other wallets of the identity, role 2), sign it. Only the
   * identity's wallet (role 0) posts it, signed, and that wallet must
   * belong to the identity; a wallet may have created at most five pending
   * joins. The others sign through addSignature. Otherwise anyone could
   * make fresh wallets and fill an identity wallet's list with joins it
   * never asked for. Under the identity control rule it is held only if
   * the chain would take it as it stands (checkControl), and the answer
   * says when it will wait. Posting it again adds any signature it lacks
   * while it is pending, and answers its state once it has been sent.
   * Relays it once every signer has signed.
   */
  async createPending(
    input: PendingOperationInput,
    wallet: string,
    address?: string | null
  ): Promise<HeldOperation> {
    const plan = this.checkInput(input);
    const { join } = plan;
    await this.throttle.take(ChainRelayThrottle.callerBuckets(wallet, address));
    const txId = lower(input.txId);
    const me = lower(wallet);
    const signers = joinSigners(join, plan.cosigners);
    if (me !== join.signer) {
      throw new ForbiddenException(
        "Only the identity's wallet (role 0) holds a join; the joining wallet signs it after"
      );
    }
    // Each signature given, by the slot of the signer it is for.
    const given = new Map<number, string>();
    for (const signature of input.signatures) {
      const signer = this.signerOfGiven(txId, signers, signature);
      given.set(signer.role, lower(signature.sig));
    }
    if (!given.has(signerSlot(ROLE_SIGNER))) {
      badRequest('Sign the operation before sharing it');
    }
    // A join already held needs no checks again; one already sent is
    // answered as it stands.
    const held = await this.db.find(txId);
    if (held && isSent(held)) return await this.get(txId, wallet);
    let notice: string | null = null;
    if (!held) {
      await this.checkWindow(join);
      await this.checkMembership(join);
      notice = await this.checkControl(plan);
    }
    const now = this.now();
    // Read committed, so what is read after the wallet's lock sees a post
    // that committed while this one waited, and the locks take no gaps.
    const hold = () =>
      this.db.executeNativeQueriesInTransaction(
        async (conn) => {
          let existing = await this.db.find(txId, conn);
          if (!existing) {
            // One new join of a wallet at a time, so two posts at once can't
            // both pass the cap at four (see lockHeldBy for a wallet's first).
            await this.db.lockHeldBy(me, conn);
            // A post of this same join may have landed while this one
            // waited: then this one is a repeat, answered with its state,
            // not a sixth join.
            existing = await this.db.find(txId, conn);
          }
          if (!existing) {
            const open = await this.db.countOpenCreatedBy(me, now, conn);
            if (open >= MAX_OPEN_PER_CREATOR) {
              throw new CustomApiCompliantException(
                429,
                `This wallet already has ${MAX_OPEN_PER_CREATOR} joins waiting for a signature: cancel one, or let one expire`,
                'TOO_MANY_PENDING'
              );
            }
            await this.db.insert(
              {
                tx_id: txId,
                op_type: IDENTITY_JOIN,
                principal: join.principal,
                unsigned_hex: lower(input.unsigned),
                typed_data_json: JSON.stringify(input.typedData),
                created_by: me,
                expires_at: join.expiresAt,
                status: 'PENDING',
                result_json: null,
                last_error: null,
                created_at: now,
                updated_at: now,
                signers: signers.map((it) => ({
                  ...it,
                  sig: given.get(it.role) ?? null,
                  signed_at: given.has(it.role) ? now : null
                }))
              },
              conn
            );
            return 'held';
          }
          if (isSent(existing)) return 'sent';
          // A withdrawn or expired operation takes no more signatures. Its
          // entry 0 and joining wallet are the typed data's, as these are:
          // the same txId. Its co-signers aren't in the txId, so the post
          // must list the ones it holds.
          this.assertOpen(existing);
          if (!sameSigners(existing.signers, signers)) {
            badRequest(
              'This join is already held with other wallets listed to also sign: post it as it was held, or cancel it and draft it again'
            );
          }
          for (const [slot, sig] of Array.from(given.entries())) {
            const signer = existing.signers.find((it) => it.role === slot);
            if (signer && !signer.sig) {
              await this.db.setSignature(txId, slot, sig, now, conn);
            }
          }
          return 'held';
        },
        { isolationLevel: 'READ COMMITTED' }
      );
    let state: 'held' | 'sent';
    try {
      state = await hold();
    } catch (error) {
      // Two posts at once: one insert lost (a duplicate key, or a
      // deadlock). Once more, it finds the other's row and adds to it, or
      // counts it.
      if (!isInsertRace(error)) throw error;
      state = await hold();
    }
    if (state === 'sent') return await this.get(txId, wallet);
    const op = await this.submitIfComplete(txId);
    // Not on a join the check before sending has just failed.
    const open = op.status === 'PENDING' || op.status === 'SUBMITTED';
    return notice && open ? { ...op, notice } : op;
  }

  /**
   * Adds one wallet's signature; relays the operation once complete. Entry
   * 0's and the joining wallet's are found by their role; a co-signer's
   * (role 2) by the signed-in wallet, which must be one the join lists.
   */
  async addSignature(
    txId: string,
    signature: ChainSignature,
    wallet: string,
    address?: string | null
  ): Promise<PendingOperation> {
    await this.throttle.take(ChainRelayThrottle.callerBuckets(wallet, address));
    const id = lower(txId);
    const me = lower(wallet);
    // Checked and stored with the operation's row locked, so a signature
    // never lands on an operation a signer has just withdrawn.
    await this.db.executeNativeQueriesInTransaction(async (conn) => {
      const op = await this.lockedOrThrow(id, conn);
      this.assertOpen(op);
      let signer: PendingSigner | undefined;
      if (signature.role === ROLE_COSIGNER) {
        signer = op.signers.find(
          (it) => chainRoleOf(it.role) === ROLE_COSIGNER && it.signer === me
        );
        if (!signer) {
          throw new ForbiddenException(
            `${me} is not one of the wallets this join asks to also sign`
          );
        }
      } else {
        signer =
          signature.role === ROLE_SIGNER || signature.role === ROLE_JOINER
            ? op.signers.find((it) => it.role === signerSlot(signature.role))
            : undefined;
        if (!signer) badRequest(`No signer has role ${signature.role}`);
        if (signer.signer !== me) {
          throw new ForbiddenException(
            `Role ${signature.role} is ${signer.signer}'s to sign`
          );
        }
      }
      this.checkSignature(id, signer, signature);
      await this.db.setSignature(
        id,
        signer.role,
        lower(signature.sig),
        this.now(),
        conn
      );
    });
    return await this.submitIfComplete(id);
  }

  /**
   * Relays a complete operation again, after the node surely didn't take it
   * (the chain was unreachable). One whose outcome is unknown is SUBMITTED,
   * and is never sent again.
   */
  async retry(
    txId: string,
    wallet: string,
    address?: string | null
  ): Promise<PendingOperation> {
    await this.throttle.take(ChainRelayThrottle.callerBuckets(wallet, address));
    return await this.submitIfComplete(lower(txId), (op) => {
      this.assertParty(op, wallet);
      this.assertOpen(op);
    });
  }

  /**
   * Withdraws a pending operation: from then on it is never sent and takes
   * no signatures, and the signatures it held are dropped.
   */
  async cancel(txId: string, wallet: string): Promise<PendingOperation> {
    const id = lower(txId);
    const withdraw = () =>
      this.db.executeNativeQueriesInTransaction(async (conn) => {
        const op = await this.lockedOrThrow(id, conn);
        this.assertParty(op, wallet);
        this.assertOpen(op);
        const moved = await this.db.setStatus(
          id,
          { from: 'PENDING', to: 'CANCELLED' },
          {},
          this.now(),
          conn
        );
        if (!moved) badRequest('The operation is no longer pending');
        await this.db.clearSignatures(id, conn);
      });
    try {
      await withdraw();
    } catch (error) {
      // A post of this wallet waiting on its lock (lockHeldBy) holds this
      // join's role-0 signer row and waits on the join's row, which this
      // holds while it clears that signer row. MySQL breaks the deadlock by
      // rolling one back; if it is this one, once more, as the post has
      // moved on. The post retries its own.
      if (!isDeadlock(error)) throw error;
      await withdraw();
    }
    return await this.getOrThrow(id);
  }

  /**
   * An operation, to one of its parties (its creator or a signer). To any
   * other wallet it is not found, as one that doesn't exist, so its
   * existence isn't shown either. One sent whose outcome the chain has yet
   * to make final (unknown, or accepted but not final in a block) is asked
   * of the chain first, at most every 10 s, so the answer is final once the
   * chain can say.
   */
  async get(txId: string, wallet: string): Promise<PendingOperation> {
    const id = lower(txId);
    const op = await this.db.find(id);
    if (!op || !isParty(op, wallet)) {
      throw new NotFoundException(`No pending operation ${id}`);
    }
    const open = openResultOf(op);
    return open ? await this.settle(op, open) : op;
  }

  /**
   * Operations waiting for this wallet's signature, with their envelope
   * and typed data: the joining wallet builds what it signs from them.
   */
  async awaiting(wallet: string): Promise<PendingOperation[]> {
    return await this.db.awaiting(lower(wallet), this.now());
  }

  private async getOrThrow(txId: string): Promise<PendingOperation> {
    const op = await this.db.find(txId);
    if (!op) throw new NotFoundException(`No pending operation ${txId}`);
    return op;
  }

  private async lockedOrThrow(
    txId: string,
    conn: ConnectionWrapper<any>
  ): Promise<PendingOperation> {
    const op = await this.db.find(txId, conn);
    if (!op) throw new NotFoundException(`No pending operation ${txId}`);
    return op;
  }

  private assertParty(op: PendingOperation, wallet: string) {
    if (!isParty(op, wallet)) {
      throw new ForbiddenException('You are not a signer of this operation');
    }
  }

  private assertOpen(op: PendingOperation) {
    if (op.status !== 'PENDING') {
      badRequest(`The operation is ${op.status.toLowerCase()}`);
    }
    if (op.expires_at <= this.now()) {
      badRequest('The operation has expired: draft it again');
    }
  }

  /**
   * Asks the chain what became of a sent operation (and of the other txId
   * the node named, if any), each ask bounded.
   * - In a block that ran it and failed: FAILED, with the chain's result.
   * - In a block, or only in the pool: accepted, with the chain's `tx`;
   *   until it is final, later reads ask again (a pool can still drop it).
   * - Held nowhere, as of a chain time later than its expiry with time for
   *   the blocks before its expiry to arrive: it never landed and never
   *   will, FAILED. The chain's time, not this backend's clock, decides.
   * - Otherwise, or when the chain can't say, it stays as it is.
   * Each write applies only while the outcome is still the one read, so
   * a slower read never undoes a faster one, and records when it asked.
   */
  private async settle(
    op: PendingOperation,
    open: OpenResult
  ): Promise<PendingOperation> {
    const now = this.now();
    if (now - (open.checkedAt ?? 0) < CHECK_EVERY_MS) return op;
    const txId = op.tx_id;
    const ids = open.nodeTxId ? [txId, open.nodeTxId] : [txId];
    const places = await Promise.all(ids.map((id) => this.chainTx(id)));
    // A read's write applies only while the row is as it read it: the same
    // outcome, and the same last ask. A slower read never undoes a faster
    // one, such as a final result over the pool's answer it had.
    const guard = {
      from: 'SUBMITTED',
      ifOutcome: open.outcome,
      ifCheckedAt: open.checkedAt
    } as const;
    const heldAt = places.findIndex((it) => !!it && 'tx' in it);
    if (heldAt >= 0) {
      const { tx } = places[heldAt] as { tx: ChainTx };
      const named = heldAt > 0 ? { nodeTxId: open.nodeTxId } : {};
      if (tx.status === 'failed') {
        const name = tx.result?.name ?? 'failed';
        await this.db.setStatus(
          txId,
          { ...guard, to: 'FAILED' },
          {
            result_json: refusedResult(txId, name, { ...named, tx }),
            last_error: `The 6529 Network ran ${ids[heldAt]} and it failed: ${resultWords(tx)}`
          },
          now
        );
      } else {
        const { checkedAt: _checked, nodeTxId: _named, ...kept } = open.result;
        // Once final, what became of the join: waiting as a pending
        // control change, or applied. Read once: a final result is never
        // asked about again.
        const control =
          tx.status === 'final' ? await this.joinOutcome(op) : null;
        await this.db.setStatus(
          txId,
          { ...guard, to: 'SUBMITTED' },
          {
            result_json: JSON.stringify({
              ...kept,
              txId,
              outcome: 'accepted',
              ...named,
              tx,
              ...(control ? { control } : {}),
              // Also once final: every read's write moves checkedAt on.
              checkedAt: now
            })
          },
          now
        );
      }
    } else if (
      places.every(
        (it) =>
          !!it &&
          'notHeldAt' in it &&
          it.notHeldAt !== null &&
          it.notHeldAt > op.expires_at + SETTLE_GRACE_MS
      )
    ) {
      await this.db.setStatus(
        txId,
        { ...guard, to: 'FAILED' },
        {
          result_json: refusedResult(txId, 'expired'),
          last_error: `The 6529 Network never took ${txId}, and it has expired`
        },
        now
      );
    } else {
      await this.db.setStatus(
        txId,
        { ...guard, to: 'SUBMITTED' },
        {
          result_json: JSON.stringify({ ...open.result, checkedAt: now }),
          last_error: op.last_error
        },
        now
      );
    }
    return await this.getOrThrow(txId);
  }

  /** Where the chain has a transaction (see ChainPlace), asked bounded. */
  private async chainTx(txId: string): Promise<ChainPlace> {
    try {
      const tx = await within(this.gateway.getTx(txId), this.chainCheckMs);
      if (tx === TIMED_OUT) return null;
      return tx ? { tx } : { notHeldAt: null };
    } catch (error) {
      if (error instanceof ChainGatewayError && error.code === 'not_held') {
        const time = error.read?.time;
        return { notHeldAt: typeof time === 'number' ? time : null };
      }
      logger.warn(
        `[RELAY ${txId} CHAIN CHECK FAILED] ${(error as Error)?.message ?? error}`
      );
      return null;
    }
  }

  private get chainCheckMs(): number {
    return this.waits.chainCheckMs ?? CHAIN_CHECK_MS;
  }

  private get gatewayReadMs(): number {
    return this.waits.gatewayReadMs ?? GATEWAY_READ_MS;
  }

  /**
   * Sends an operation once every signer has signed, and at most once.
   *
   * A withdrawn join is never sent. The operation is read with its row
   * locked (select ... for update) and moved from PENDING to SUBMITTED in
   * that same transaction, before anything goes to the gateway; a cancel
   * takes the same lock and moves it only from PENDING. Whichever locks the
   * row first wins. A cancel first, and this finds it CANCELLED and sends
   * nothing. This first, and the cancel finds it SUBMITTED and is refused.
   * The same claim keeps two requests that complete it at once from both
   * sending it. While it is being sent it stays SUBMITTED with an unknown
   * outcome, so a process that dies mid-send never leaves it to be sent
   * again (a read settles it from the chain). Only an answer that the node
   * surely didn't take it moves it back to PENDING, for a retry.
   *
   * Before the claim, the join is checked on the chain as it is now
   * (checkBeforeSending), on a read without a lock, so no row stays locked
   * while the chain is read.
   *
   * `check` runs on the operation first, and again on the locked one, and
   * may refuse it.
   */
  private async submitIfComplete(
    txId: string,
    check: (op: PendingOperation) => void = () => undefined
  ): Promise<PendingOperation> {
    if (!(await this.checkBeforeSending(txId, check))) {
      return await this.getOrThrow(txId);
    }
    const claimed = await this.db.executeNativeQueriesInTransaction(
      async (conn) => {
        const op = await this.lockedOrThrow(txId, conn);
        check(op);
        if (!this.isComplete(op)) return null;
        const moved = await this.db.setStatus(
          txId,
          { from: 'PENDING', to: 'SUBMITTED' },
          { result_json: unknownResult(txId, null) },
          this.now(),
          conn
        );
        return moved ? op : null;
      }
    );
    if (!claimed) return await this.getOrThrow(txId);
    let result: ChainSubmitResult;
    try {
      result = await this.gateway.submit({
        unsigned: claimed.unsigned_hex,
        // The chain's order (step 8): entry 0, the joining wallet, then
        // the co-signers in ascending order of address, which is the
        // order of their slots. The node takes the list as given.
        signatures: [...claimed.signers]
          .sort((a, b) => a.role - b.role)
          .map((it: PendingSigner) => ({
            role: chainRoleOf(it.role),
            keyType: it.key_type,
            sig: it.sig!
          })),
        // Checked as the typed data's digest when the operation was held.
        txId
      });
    } catch (error) {
      await this.recordFailure(submitFailure(error, txId));
      return await this.getOrThrow(txId);
    }
    try {
      await this.db.setStatus(
        txId,
        { from: 'SUBMITTED', to: 'SUBMITTED', ifOutcome: 'unknown' },
        { result_json: acceptedResult(result) },
        this.now()
      );
    } catch (error) {
      // The node took it. The row still says the outcome is unknown, which
      // a read settles from the chain; the node's answer is kept here.
      logger.error(
        `[RELAY ${txId} ACCEPTED, NOT RECORDED] ${JSON.stringify(result)}: ${(error as Error)?.message ?? error}`
      );
    }
    return await this.getOrThrow(txId);
  }

  /** Pending, unexpired and signed by every signer: ready to send. */
  private isComplete(op: PendingOperation): boolean {
    return (
      op.status === 'PENDING' &&
      op.expires_at > this.now() &&
      op.signers.every((it) => !!it.sig)
    );
  }

  /**
   * Just before sending, the identity control rule's checks again on the
   * chain as it is now (checkControl): a change waiting, a wallet removed,
   * a wallet's own signing rules or a policy set since the join was held.
   * They count the joins this wallet sent for the identity that the read
   * doesn't show yet. Run on a read of the join without a lock, while it
   * is still PENDING: a refusal fails it from PENDING (its code and words
   * kept); a chain that can't be read, or sent joins the chain doesn't show
   * yet, leave it PENDING with the reason, for a retry. Nothing is sent
   * either way. Returns whether the join may be claimed and sent: false
   * also when it isn't complete, which leaves it as it is.
   */
  private async checkBeforeSending(
    txId: string,
    check: (op: PendingOperation) => void
  ): Promise<boolean> {
    const op = await this.getOrThrow(txId);
    check(op);
    if (!this.isComplete(op)) return false;
    try {
      // Sent joins stay listed until the grace after their expiry: a join
      // can land in a block up to its expiry, and a node behind that block
      // may not show it yet. The grace is as long as settle's, but it runs
      // on this server's clock, not the answering node's, so a node more
      // than the grace behind the chain isn't covered.
      const sent = await this.db.sentUnexpired(
        op.created_by,
        op.principal ?? '',
        txId,
        this.now() - SETTLE_GRACE_MS
      );
      await this.checkWithSent(
        op,
        sent.map((it) => ({ txId: it.tx_id, held: heldJoinOf(it), op: it }))
      );
      return true;
    } catch (error) {
      const failure = checkFailure(error, txId);
      logger.warn(
        `[RELAY ${txId} CHECK ${failure.outcome.toUpperCase()}] ${failure.message}`
      );
      const refused = failure.outcome === 'refused';
      await this.db.setStatus(
        txId,
        { from: 'PENDING', to: refused ? 'FAILED' : 'PENDING' },
        refused
          ? {
              result_json: refusedResult(txId, failure.code),
              last_error: failure.message
            }
          : { last_error: failure.message },
        this.now()
      );
      return false;
    }
  }

  /**
   * checkControl with the joins this wallet sent for the identity, until
   * the grace after their expiry, each counted while a read of the head
   * may not show it. One still open, or whose stored result can't be read,
   * counts. One the chain settled, before this check or during it, counts
   * until the read can show what it did (settledFloor): at once when
   * nothing landed, else once the read's height reaches its block's. A
   * node behind, whose head doesn't show the block yet, keeps it counted.
   * When only those it counted would keep the join pending, each of them
   * still open is asked of the chain first, as a read of it does (settle,
   * bounded). Then the check runs once more, on a second read of the head,
   * where a change one of them left waiting shows, with every floor known
   * by then. A second read older than the first, from a node further
   * behind, could miss a change the first read showed: then the join stays
   * pending. That second pass takes the signers' own rules as the first
   * pass read them: they don't depend on the sent joins.
   */
  private async checkWithSent(op: PendingOperation, sent: SentJoin[]) {
    const held = heldJoinOf(op);
    const rules = this.ownRulesOnce(held);
    const listed = listedFloors(sent);
    const control = await this.controlOf(held.join.principal);
    const counted = countedOn(control, sent, listed);
    try {
      await this.checkOnControl(control, held, counted, rules);
    } catch (error) {
      if (!(error instanceof WaitForSentJoins)) throw error;
      const floors = await this.settledSent(error.counted);
      if (!floors.size) throw error;
      const again = await this.controlOf(held.join.principal);
      if (!readShows(again, control.readHeight ?? 0)) throw error;
      const known = new Map([...Array.from(listed), ...Array.from(floors)]);
      await this.checkOnControl(
        again,
        held,
        countedOn(again, sent, known),
        rules
      );
    }
  }

  /**
   * Of these sent joins, the ones the chain has settled, each with the
   * height a read of the head must reach to show what it did
   * (settledFloor). One already settled when listed gets its floor without
   * asking the chain; one still open is asked of the chain, as a read of it
   * does (settle). One still open after that, one that can't be asked, and
   * one whose stored result can't be read still count: the last until the
   * grace after its expiry (SETTLE_GRACE_MS), when sentUnexpired no longer
   * gives it.
   */
  private async settledSent(
    sent: readonly SentJoin[]
  ): Promise<Map<string, number>> {
    const floors = await Promise.all(
      sent.map(async (it): Promise<[string, number | null]> => {
        const open = openResultOf(it.op);
        if (!open) return [it.txId, settledFloor(it.op)];
        try {
          const now = await this.settle(it.op, open);
          return [it.txId, openResultOf(now) ? null : settledFloor(now)];
        } catch (error) {
          logger.warn(
            `[RELAY ${it.txId} SETTLE FAILED] ${(error as Error)?.message ?? error}`
          );
          return [it.txId, null];
        }
      })
    );
    const settled = new Map<string, number>();
    for (const [txId, floor] of floors) {
      if (floor !== null) settled.set(txId, floor);
    }
    return settled;
  }

  /**
   * Records a failed send. It replaces only the claim's unknown outcome: a
   * read that settled it from the chain meanwhile stands.
   */
  private async recordFailure(failure: SubmitFailure) {
    const { txId } = failure;
    const guard = { from: 'SUBMITTED', ifOutcome: 'unknown' } as const;
    logger.warn(
      `[RELAY ${txId} ${failure.outcome.toUpperCase()}] ${failure.message}`
    );
    if (failure.outcome === 'unknown') {
      await this.db.setStatus(
        txId,
        { ...guard, to: 'SUBMITTED' },
        {
          result_json: unknownResult(txId, failure.nodeTxId),
          last_error: unknownMessage(failure)
        },
        this.now()
      );
    } else if (failure.outcome === 'refused') {
      await this.db.setStatus(
        txId,
        { ...guard, to: 'FAILED' },
        {
          result_json: refusedResult(txId, failure.code),
          last_error: failure.message
        },
        this.now()
      );
    } else {
      await this.db.setStatus(
        txId,
        { ...guard, to: 'PENDING' },
        { last_error: failure.message },
        this.now()
      );
    }
  }
}

/**
 * A held join's signer as stored: `role` is its slot (chain-signer-slots),
 * the chain role for entry 0 and the joining wallet, 100 + j for co-signer
 * j.
 */
interface HeldSigner {
  readonly role: number;
  readonly key_type: number;
  readonly signer: string;
}

/**
 * A join's signers, as held, in slot order: entry 0 (role 0), the joining
 * wallet (role 4), then each co-signer (role 2) in ascending order of
 * address, all wallets.
 */
function joinSigners(
  join: JoinTerms,
  cosigners: readonly string[]
): HeldSigner[] {
  return [
    {
      role: signerSlot(ROLE_SIGNER),
      key_type: WALLET_KEY_TYPE,
      signer: join.signer
    },
    {
      role: signerSlot(ROLE_JOINER),
      key_type: WALLET_KEY_TYPE,
      signer: join.joiner
    },
    ...cosigners.map((signer, j) => ({
      role: signerSlot(ROLE_COSIGNER, j),
      key_type: WALLET_KEY_TYPE,
      signer
    }))
  ];
}

/** A held join's parties, read back from its stored signers. */
function heldJoinOf(op: PendingOperation): HeldJoin {
  const at = (role: number) =>
    op.signers.find((it) => it.role === signerSlot(role))?.signer ?? '';
  return {
    join: {
      principal: lower(op.principal ?? ''),
      signer: at(ROLE_SIGNER),
      joiner: at(ROLE_JOINER),
      notBefore: 0,
      expiresAt: op.expires_at
    },
    cosigners: [...op.signers]
      .filter((it) => chainRoleOf(it.role) === ROLE_COSIGNER)
      .sort((a, b) => a.role - b.role)
      .map((it) => it.signer)
  };
}

/**
 * A check's failure just before sending: a refusal fails the join (its
 * code and words kept); a chain that couldn't be read, or sent joins the
 * chain doesn't show yet (WAIT_FOR_SENT_JOINS), leave it pending, as a
 * send the node surely didn't take.
 */
function checkFailure(error: unknown, txId: string): SubmitFailure {
  const message = (error as Error)?.message ?? String(error);
  const refused =
    error instanceof CustomApiCompliantException &&
    error.getStatusCode() < 500 &&
    error.code !== WAIT_FOR_SENT_JOINS;
  return {
    outcome: refused ? 'refused' : 'not_taken',
    txId,
    nodeTxId: null,
    code: refused ? (error.code ?? null) : null,
    message
  };
}

export const chainRelayService = new ChainRelayService();
