import { slh_dsa_shake_128s } from '@noble/post-quantum/slh-dsa.js';
import {
  concat,
  getAddress,
  getBytes,
  keccak256,
  TypedDataEncoder,
  verifyTypedData
} from 'ethers';
import { E2EE_ZERO_32, e2eeHash } from '@/e2ee/e2ee-digests';
import {
  E2eeContractWalletVerifier,
  E2eeGrantVerifiedVia,
  E2EE_GRANT_SALT
} from '@/e2ee/e2ee-grant';
import { isCanonicalE2eeSuiteSet } from '@/e2ee/e2ee-suite-policy';

// Post-quantum device approval (D258(b), contract v1.2). A wallet signs a
// PqEnrolment naming a root key (derived from the backup recovery code) and
// the enrolling device's approval key; from then on a device joins the
// profile's chats only with a KeyGrant signed by an approval key of an
// approved device or by the root key, both SLH-DSA-SHAKE-128s. This module is
// pure: digests, field checks and the section 3 validity algorithm (with the
// v1.2 rules of section 10). The server only verifies and stores what clients
// signed.

export const E2EE_PQ_DOMAIN = {
  name: '6529 Network',
  version: '1',
  salt: E2EE_GRANT_SALT
} as const;

/** SLH-DSA-SHAKE-128s (P67 section 5). */
export const E2EE_PQ_KEY_TYPE = 8;
export const E2EE_PQ_GRANT_VERSION = 3;
export const E2EE_PQ_STATEMENT =
  'Protect my 6529 encrypted chats with post-quantum keys. From now on a new ' +
  'device joins my chats only when one of my devices, or my recovery code, ' +
  'approves it.';

export const E2EE_PQ_PUBLIC_KEY_BYTES = 32;
export const E2EE_PQ_SIGNATURE_BYTES = 7856;
/** Standard base64 with padding of a 7,856-byte signature. */
export const E2EE_PQ_SIGNATURE_BASE64_LENGTH = 10476;

const DAY_SECONDS = 24 * 60 * 60;
/** Grants are issued for 180 days and may live at most 181. */
export const E2EE_PQ_GRANT_MAX_LIFETIME_SECONDS = 181 * DAY_SECONDS;
/** `issuedAt` may be at most this far ahead of the verifier's clock. */
export const E2EE_PQ_MAX_FUTURE_SKEW_SECONDS = 600;
/** An enrolment's `issuedAt` may be at most this old when it is posted. */
export const E2EE_PQ_ENROLMENT_MAX_AGE_SECONDS = DAY_SECONDS;
/** The confirmed device set of an enrolment holds 1 to 10 devices. */
export const E2EE_PQ_MAX_ENROLMENT_DEVICES = 10;

export const E2EE_PQ_DIGEST_NAMES = {
  approvalKey: '6529.PqApprovalKey.v1',
  deviceSet: '6529.PqDeviceSet.v1'
} as const;

export const E2EE_PQ_ENROLMENT_PRIMARY_TYPE = 'PqEnrolment';
export const E2EE_PQ_ENROLMENT_TYPES = {
  PqEnrolment: [
    { name: 'statement', type: 'string' },
    { name: 'wallet', type: 'address' },
    { name: 'profile', type: 'string' },
    { name: 'keyType', type: 'uint8' },
    { name: 'rootKeyHash', type: 'bytes32' },
    { name: 'controlKeyHash', type: 'bytes32' },
    { name: 'previousRootKeyHash', type: 'bytes32' },
    { name: 'deviceSet', type: 'bytes32' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'issuedAt', type: 'uint64' }
  ]
};

export const E2EE_PQ_GRANT_PRIMARY_TYPE = 'KeyGrant';
export const E2EE_PQ_GRANT_TYPES = {
  KeyGrant: [
    { name: 'version', type: 'uint8' },
    { name: 'profile', type: 'string' },
    { name: 'enrolment', type: 'bytes32' },
    { name: 'deviceKey', type: 'bytes32' },
    { name: 'approvalKeyHash', type: 'bytes32' },
    { name: 'ciphersuites', type: 'uint16[]' },
    { name: 'issuedAt', type: 'uint64' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'signerKeyHash', type: 'bytes32' }
  ]
};

const HEX32 = /^0x[0-9a-f]{64}$/;
const WALLET = /^0x[0-9a-f]{40}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The enrolment fields as sent over the API (the statement is fixed). */
export interface E2eePqEnrolmentFields {
  readonly wallet: string;
  readonly profile: string;
  readonly key_type: number;
  readonly root_key_hash: string;
  readonly control_key_hash: string;
  readonly previous_root_key_hash: string;
  readonly device_set: string;
  readonly nonce: string;
  readonly issued_at: number;
}

/** The KeyGrant fields as sent over the API. */
export interface E2eePqGrantFields {
  readonly version: number;
  readonly profile: string;
  readonly enrolment: string;
  readonly device_key: string;
  readonly approval_key_hash: string;
  readonly ciphersuites: readonly number[];
  readonly issued_at: number;
  readonly expires_at: number;
  readonly signer_key_hash: string;
}

/** keyHash(pk): keccak256 of the raw public key, lowercase. */
export function e2eePqKeyHash(publicKey: string): string {
  return keccak256(getBytes(publicKey)).toLowerCase();
}

export function isE2eePqPublicKey(value: unknown): value is string {
  return typeof value === 'string' && HEX32.test(value);
}

/** Device keys as the device set commits to them: lowercase, sorted. */
export function sortE2eePqDeviceKeys(deviceKeys: readonly string[]): string[] {
  return deviceKeys
    .map((key) => key.toLowerCase())
    .sort((a, b) => {
      if (a < b) return -1;
      return a > b ? 1 : 0;
    });
}

/**
 * deviceSet = H("6529.PqDeviceSet.v1", bytes32 keccak256(concat(sorted
 * device keys as 32 bytes each))).
 */
export function e2eePqDeviceSetDigest(deviceKeys: readonly string[]): string {
  const sorted = sortE2eePqDeviceKeys(deviceKeys);
  return e2eeHash(E2EE_PQ_DIGEST_NAMES.deviceSet, [
    [
      'bytes32',
      keccak256(
        sorted.length ? concat(sorted.map((key) => getBytes(key))) : '0x'
      )
    ]
  ]).toLowerCase();
}

/** The digest a device's Ed25519 key signs to announce its approval key. */
export function e2eePqAnnouncementDigest(input: {
  readonly deviceKey: string;
  readonly approvalKeyHash: string;
}): string {
  return e2eeHash(E2EE_PQ_DIGEST_NAMES.approvalKey, [
    ['bytes32', input.deviceKey],
    ['bytes32', input.approvalKeyHash]
  ]).toLowerCase();
}

export function buildE2eePqEnrolmentTypedData(fields: E2eePqEnrolmentFields) {
  return {
    domain: E2EE_PQ_DOMAIN,
    types: E2EE_PQ_ENROLMENT_TYPES,
    primaryType: E2EE_PQ_ENROLMENT_PRIMARY_TYPE,
    message: {
      statement: E2EE_PQ_STATEMENT,
      wallet: getAddress(fields.wallet),
      profile: fields.profile,
      keyType: fields.key_type,
      rootKeyHash: fields.root_key_hash,
      controlKeyHash: fields.control_key_hash,
      previousRootKeyHash: fields.previous_root_key_hash,
      deviceSet: fields.device_set,
      nonce: fields.nonce,
      issuedAt: fields.issued_at
    }
  };
}

/** Enrolment id: the EIP-712 digest of the enrolment, lowercase. */
export function computeE2eePqEnrolmentId(
  fields: E2eePqEnrolmentFields
): string {
  const typed = buildE2eePqEnrolmentTypedData(fields);
  return TypedDataEncoder.hash(
    typed.domain,
    typed.types,
    typed.message
  ).toLowerCase();
}

export function buildE2eePqGrantTypedData(fields: E2eePqGrantFields) {
  return {
    domain: E2EE_PQ_DOMAIN,
    types: E2EE_PQ_GRANT_TYPES,
    primaryType: E2EE_PQ_GRANT_PRIMARY_TYPE,
    message: {
      version: fields.version,
      profile: fields.profile,
      enrolment: fields.enrolment,
      deviceKey: fields.device_key,
      approvalKeyHash: fields.approval_key_hash,
      ciphersuites: [...fields.ciphersuites],
      issuedAt: fields.issued_at,
      expiresAt: fields.expires_at,
      signerKeyHash: fields.signer_key_hash
    }
  };
}

/** Grant id: the EIP-712 digest of the KeyGrant, lowercase. */
export function computeE2eePqGrantId(fields: E2eePqGrantFields): string {
  const typed = buildE2eePqGrantTypedData(fields);
  return TypedDataEncoder.hash(
    typed.domain,
    typed.types,
    typed.message
  ).toLowerCase();
}

/** A 7,856-byte signature from its padded standard base64, else null. */
export function decodeE2eePqSignature(base64: string): Uint8Array | null {
  if (
    typeof base64 !== 'string' ||
    base64.length !== E2EE_PQ_SIGNATURE_BASE64_LENGTH ||
    !BASE64.test(base64)
  ) {
    return null;
  }
  const bytes = Buffer.from(base64, 'base64');
  if (
    bytes.length !== E2EE_PQ_SIGNATURE_BYTES ||
    bytes.toString('base64') !== base64
  ) {
    return null;
  }
  return new Uint8Array(bytes);
}

/** SLH-DSA verification as the validity algorithm uses it (injectable). */
export type E2eePqSignatureVerifier = (
  publicKey: string,
  digest: string,
  signatureBase64: string
) => boolean;

/**
 * FIPS 205 pure SLH-DSA-SHAKE-128s with an empty context over the 32-byte
 * digest. Malformed inputs verify as false.
 */
export const verifyE2eePqSignature: E2eePqSignatureVerifier = (
  publicKey,
  digest,
  signatureBase64
) => {
  const signature = decodeE2eePqSignature(signatureBase64);
  if (!signature || !isE2eePqPublicKey(publicKey) || !HEX32.test(digest)) {
    return false;
  }
  try {
    return slh_dsa_shake_128s.verify(
      signature,
      getBytes(digest),
      getBytes(publicKey)
    );
  } catch {
    return false;
  }
};

// ----------------------------------------------------------------- enrolment

// The validation producers and the documented refusal catalog share one
// vocabulary. Adding a reason also requires a matching documentation entry.
export const PQ_ENROLMENT_INVALID_REASONS = [
  'action',
  'contract_wallet_unavailable',
  'control_key_not_listed',
  'device_keys',
  'device_not_active',
  'device_set',
  'first_enrolment_request',
  'hash_format',
  'issued_in_future',
  'issued_too_long_ago',
  'key_type',
  'nonce',
  'nonce_reused',
  'previous_root_key_hash',
  'profile',
  'same_keys',
  'signature_format',
  'signer_mismatch',
  'time_format',
  'wallet_format',
  'wallet_not_in_profile',
  'zero_key_hash'
] as const;
export type PqEnrolmentInvalidReason =
  (typeof PQ_ENROLMENT_INVALID_REASONS)[number];

function isNonZeroHash(value: string): boolean {
  return HEX32.test(value) && value !== E2EE_ZERO_32;
}

/** Format problems of the enrolment fields, before any time or key rule. */
function findEnrolmentFormatProblem(
  fields: E2eePqEnrolmentFields
): PqEnrolmentInvalidReason | null {
  if (!WALLET.test(fields.wallet)) return 'wallet_format';
  if (!fields.profile) return 'profile';
  if (fields.key_type !== E2EE_PQ_KEY_TYPE) return 'key_type';
  const hashes = [
    fields.root_key_hash,
    fields.control_key_hash,
    fields.previous_root_key_hash,
    fields.device_set,
    fields.nonce
  ];
  if (!hashes.every((value) => HEX32.test(value))) return 'hash_format';
  if (!Number.isSafeInteger(fields.issued_at) || fields.issued_at <= 0) {
    return 'time_format';
  }
  return null;
}

/**
 * Section 2.1 field rules: key type 8, the root and control key hashes
 * nonzero and different, no previous root (v1), a nonzero nonce, and
 * `issuedAt` within [now - 24 h, now + 600 s]. The wallet, profile, device
 * set and nonce reuse are checked by the caller.
 */
export function findE2eePqEnrolmentProblem(
  fields: E2eePqEnrolmentFields,
  nowSeconds: number
): PqEnrolmentInvalidReason | null {
  const format = findEnrolmentFormatProblem(fields);
  if (format) return format;
  if (
    !isNonZeroHash(fields.root_key_hash) ||
    !isNonZeroHash(fields.control_key_hash)
  ) {
    return 'zero_key_hash';
  }
  if (fields.root_key_hash === fields.control_key_hash) return 'same_keys';
  if (fields.previous_root_key_hash !== E2EE_ZERO_32) {
    return 'previous_root_key_hash';
  }
  if (!isNonZeroHash(fields.nonce)) return 'nonce';
  if (fields.issued_at > nowSeconds + E2EE_PQ_MAX_FUTURE_SKEW_SECONDS) {
    return 'issued_in_future';
  }
  if (fields.issued_at < nowSeconds - E2EE_PQ_ENROLMENT_MAX_AGE_SECONDS) {
    return 'issued_too_long_ago';
  }
  return null;
}

/** The device set: 1 to 10 distinct device keys hashing to `device_set`. */
export function findE2eePqDeviceSetProblem(
  fields: Pick<E2eePqEnrolmentFields, 'device_set'>,
  deviceKeys: readonly string[]
): PqEnrolmentInvalidReason | null {
  if (
    deviceKeys.length < 1 ||
    deviceKeys.length > E2EE_PQ_MAX_ENROLMENT_DEVICES ||
    !deviceKeys.every((key) => HEX32.test(key))
  ) {
    return 'device_keys';
  }
  if (new Set(deviceKeys).size !== deviceKeys.length) return 'device_keys';
  return e2eePqDeviceSetDigest(deviceKeys) === fields.device_set
    ? null
    : 'device_set';
}

export type E2eePqEnrolmentVerification =
  | {
      readonly ok: true;
      readonly enrolmentId: string;
      readonly verifiedVia: E2eeGrantVerifiedVia;
    }
  | { readonly ok: false; readonly reason: PqEnrolmentInvalidReason };

function recoverEnrolmentSigner(
  fields: E2eePqEnrolmentFields,
  signature: string
): string | null {
  try {
    const typed = buildE2eePqEnrolmentTypedData(fields);
    return verifyTypedData(
      typed.domain,
      typed.types,
      typed.message,
      signature
    ).toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Verifies the wallet's signature over an enrolment: EOA recovery, else
 * EIP-1271 on mainnet, exactly as device grants (e2ee-grant.ts). The field
 * rules come first. That the wallet belongs to the caller is the caller's
 * check.
 */
export async function verifyE2eePqEnrolment({
  fields,
  signature,
  nowSeconds,
  contractWalletVerifier
}: {
  readonly fields: E2eePqEnrolmentFields;
  readonly signature: string;
  readonly nowSeconds: number;
  readonly contractWalletVerifier: E2eeContractWalletVerifier;
}): Promise<E2eePqEnrolmentVerification> {
  const problem = findE2eePqEnrolmentProblem(fields, nowSeconds);
  if (problem) return { ok: false, reason: problem };
  if (!/^0x([0-9a-f]{2})*$/.test(signature)) {
    return { ok: false, reason: 'signature_format' };
  }
  const enrolmentId = computeE2eePqEnrolmentId(fields);
  if (recoverEnrolmentSigner(fields, signature) === fields.wallet) {
    return { ok: true, enrolmentId, verifiedVia: 'eoa' };
  }
  try {
    if (
      (await contractWalletVerifier.hasCode(fields.wallet)) &&
      (await contractWalletVerifier.isValidSignature(
        fields.wallet,
        enrolmentId,
        signature
      ))
    ) {
      return { ok: true, enrolmentId, verifiedVia: 'eip1271' };
    }
  } catch {
    return { ok: false, reason: 'contract_wallet_unavailable' };
  }
  return { ok: false, reason: 'signer_mismatch' };
}

// --------------------------------------------------------------------- grants

function findGrantFormatProblem(fields: E2eePqGrantFields): string | null {
  if (fields.version !== E2EE_PQ_GRANT_VERSION) return 'version';
  const hashes = [
    fields.enrolment,
    fields.device_key,
    fields.approval_key_hash,
    fields.signer_key_hash
  ];
  if (!hashes.every((value) => HEX32.test(value))) return 'hash_format';
  if (!isCanonicalE2eeSuiteSet(fields.ciphersuites)) return 'ciphersuites';
  if (
    !Number.isSafeInteger(fields.issued_at) ||
    !Number.isSafeInteger(fields.expires_at)
  ) {
    return 'time_format';
  }
  return null;
}

/**
 * The field rules of sections 0 and 2.2 at `atSeconds` (a grant's
 * created_at): version 3, well-formed hashes, a canonical suite set,
 * `expiresAt` minute-aligned and after `issuedAt`, a lifetime of at most
 * 181 days, and `issuedAt` at most 600 s ahead. Equality of the suites with
 * the device's registration is checked only for a grant being posted
 * (`E2eePqGrantInput.registered_suites`, v1.2 10.2).
 */
export function findE2eePqGrantFieldProblem(
  fields: E2eePqGrantFields,
  atSeconds: number
): string | null {
  const format = findGrantFormatProblem(fields);
  if (format) return format;
  const { issued_at: issuedAt, expires_at: expiresAt } = fields;
  if (issuedAt <= 0 || expiresAt <= issuedAt) return 'time_order';
  if (expiresAt % 60 !== 0) return 'expiry_alignment';
  if (expiresAt - issuedAt > E2EE_PQ_GRANT_MAX_LIFETIME_SECONDS) {
    return 'lifetime';
  }
  if (issuedAt > atSeconds + E2EE_PQ_MAX_FUTURE_SKEW_SECONDS) {
    return 'issued_in_future';
  }
  return null;
}

/** The enrolment a profile's grants chain to (section 3, E). */
export interface E2eePqEnrolmentFacts {
  readonly id: string;
  readonly profile_id: string;
  readonly root_key_hash: string;
  readonly control_key_hash: string;
}

/** What the validity algorithm needs to know about one device of P. */
export interface E2eePqDeviceFacts {
  readonly device_key: string;
  /** Unix ms; null while unrevoked. */
  readonly revoked_at: number | null;
  /** The announced approval public key, or null. */
  readonly approval_public_key: string | null;
}

/** One stored or new KeyGrant, in server order. */
export interface E2eePqGrantInput {
  readonly seq: number;
  readonly fields: E2eePqGrantFields;
  readonly signer_public_key: string;
  /** Base64; may be omitted for a grant already verified. */
  readonly signature?: string;
  /** Unix ms, the server's time of storing the grant. */
  readonly created_at: number;
  /**
   * The grant passed the signature and write-time field checks when it was
   * stored: they are not repeated (no SLH-DSA verification on reads).
   */
  readonly verified?: boolean;
  /**
   * Only for a grant being posted: the suites its device's wallet grant
   * registered, which the grant's suites must equal (section 2.2). Replays
   * leave it out, so a stored grant's suites are never compared with the
   * device's current registration (v1.2 10.2).
   */
  readonly registered_suites?: readonly number[] | null;
}

export interface E2eePqGrantVerdict {
  readonly seq: number;
  readonly id: string;
  readonly valid: boolean;
  /** Why the grant is invalid; null when valid. */
  readonly reason: string | null;
}

export interface E2eePqApproval {
  readonly device_key: string;
  /** The device's latest valid grant (by seq). */
  readonly grant: E2eePqGrantInput;
  readonly grant_id: string;
  /** Latest valid grant unexpired and the device not revoked. */
  readonly approved: boolean;
}

export interface E2eePqEvaluation {
  readonly grants: readonly E2eePqGrantVerdict[];
  /** Per device that has a valid grant: its latest valid grant. */
  readonly approvals: ReadonlyMap<string, E2eePqApproval>;
  /** K: key hash to the device it is bound to (null: root or unbound). */
  readonly keys: ReadonlyMap<string, string | null>;
}

interface KeyEntry {
  device: string | null;
  readonly root: boolean;
}

function sameSuites(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((suite, index) => suite === b[index]);
}

/** active(entry, t): the root, an unbound key, or a device unrevoked at t. */
function isKeyActive(
  entry: KeyEntry,
  devices: ReadonlyMap<string, E2eePqDeviceFacts>,
  atMs: number
): boolean {
  if (entry.device === null) return true;
  const device = devices.get(entry.device);
  // A bound device the caller no longer knows is treated as revoked.
  if (!device) return false;
  return device.revoked_at === null || Number(device.revoked_at) > atMs;
}

interface EvaluationContext {
  readonly profileId: string;
  readonly enrolment: E2eePqEnrolmentFacts;
  readonly devices: ReadonlyMap<string, E2eePqDeviceFacts>;
  readonly keys: Map<string, KeyEntry>;
  readonly verify: E2eePqSignatureVerifier;
}

/** The write-time checks a stored (verified) grant does not repeat. */
function findUnverifiedGrantProblem(
  context: EvaluationContext,
  grant: E2eePqGrantInput,
  grantId: string
): string | null {
  const { fields } = grant;
  const fieldProblem = findE2eePqGrantFieldProblem(
    fields,
    Math.floor(grant.created_at / 1000)
  );
  if (fieldProblem) return fieldProblem;
  const suites = grant.registered_suites;
  if (suites && !sameSuites(suites, fields.ciphersuites)) {
    return 'ciphersuites_mismatch';
  }
  if (
    grant.signature === undefined ||
    !context.verify(grant.signer_public_key, grantId, grant.signature)
  ) {
    return 'signature';
  }
  return null;
}

/** The section 3 conditions for one grant, given K so far. */
function findGrantProblem(
  context: EvaluationContext,
  grant: E2eePqGrantInput,
  grantId: string
): string | null {
  const { fields } = grant;
  if (fields.version !== E2EE_PQ_GRANT_VERSION) return 'version';
  if (fields.profile !== context.profileId) return 'profile';
  if (fields.enrolment !== context.enrolment.id) return 'enrolment';
  if (
    !isE2eePqPublicKey(grant.signer_public_key) ||
    e2eePqKeyHash(grant.signer_public_key) !== fields.signer_key_hash
  ) {
    return 'signer_key_hash';
  }
  const signer = context.keys.get(fields.signer_key_hash);
  if (!signer) return 'signer_unknown';
  if (!isKeyActive(signer, context.devices, grant.created_at)) {
    return 'signer_revoked';
  }
  // v1.2 10.1: while the control key is unbound it signs only the grant that
  // binds it (approvalKeyHash == controlKeyHash; the announcement is checked
  // below), so it cannot approve anything before a device holds it.
  if (
    !signer.root &&
    signer.device === null &&
    fields.approval_key_hash !== context.enrolment.control_key_hash
  ) {
    return 'control_key_unbound';
  }
  if (!grant.verified) {
    const problem = findUnverifiedGrantProblem(context, grant, grantId);
    if (problem) return problem;
  }
  if (fields.approval_key_hash === E2EE_ZERO_32) return null;
  const announced = context.devices.get(fields.device_key)?.approval_public_key;
  if (!announced || e2eePqKeyHash(announced) !== fields.approval_key_hash) {
    return 'approval_key_not_announced';
  }
  const bound = context.keys.get(fields.approval_key_hash);
  // The root key is never bound to a device: binding it would let one
  // device's revocation retire the recovery code.
  if (bound?.root) return 'approval_key_is_root';
  if (bound && bound.device !== null && bound.device !== fields.device_key) {
    return 'approval_key_bound';
  }
  return null;
}

/** Whether an approval is in force now: unexpired and the device unrevoked. */
export function isE2eePqApprovedNow(
  grant: { readonly expires_at: number },
  device: { readonly revoked_at: number | null } | undefined,
  nowMs: number
): boolean {
  return (
    !!device &&
    device.revoked_at === null &&
    Number(grant.expires_at) > Math.floor(nowMs / 1000)
  );
}

/**
 * Section 3 over profile P: its current enrolment, its grants under it in
 * server order (seq ascending), and its devices. Returns each grant's
 * validity, each device's latest valid grant with the approval verdict at
 * `nowMs`, and the key set K. Grants marked `verified` skip the signature
 * and write-time field checks; everything that depends on K or on device
 * facts is always evaluated. The suite rule applies only to a grant that
 * carries `registered_suites` (one being posted).
 */
export function evaluateE2eePqGrants(input: {
  readonly profileId: string;
  readonly enrolment: E2eePqEnrolmentFacts;
  readonly grants: readonly E2eePqGrantInput[];
  readonly devices: readonly E2eePqDeviceFacts[];
  readonly nowMs: number;
  readonly verify?: E2eePqSignatureVerifier;
}): E2eePqEvaluation {
  const keys = new Map<string, KeyEntry>([
    [input.enrolment.root_key_hash, { device: null, root: true }],
    [input.enrolment.control_key_hash, { device: null, root: false }]
  ]);
  const devices = new Map(
    input.devices.map((device) => [device.device_key, device])
  );
  const context: EvaluationContext = {
    profileId: input.profileId,
    enrolment: input.enrolment,
    devices,
    keys,
    verify: input.verify ?? verifyE2eePqSignature
  };
  const ordered = [...input.grants].sort((a, b) => a.seq - b.seq);
  const verdicts: E2eePqGrantVerdict[] = [];
  const latest = new Map<string, { grant: E2eePqGrantInput; id: string }>();
  for (const grant of ordered) {
    const id = computeE2eePqGrantId(grant.fields);
    const reason = findGrantProblem(context, grant, id);
    verdicts.push({ seq: grant.seq, id, valid: reason === null, reason });
    if (reason !== null) continue;
    const { approval_key_hash: approvalKeyHash, device_key: deviceKey } =
      grant.fields;
    if (approvalKeyHash !== E2EE_ZERO_32) {
      keys.set(approvalKeyHash, { device: deviceKey, root: false });
    }
    latest.set(deviceKey, { grant, id });
  }
  const approvals = new Map<string, E2eePqApproval>();
  latest.forEach(({ grant, id }, deviceKey) => {
    approvals.set(deviceKey, {
      device_key: deviceKey,
      grant,
      grant_id: id,
      approved: isE2eePqApprovedNow(
        grant.fields,
        devices.get(deviceKey),
        input.nowMs
      )
    });
  });
  const boundKeys = new Map<string, string | null>();
  keys.forEach((entry, keyHash) => boundKeys.set(keyHash, entry.device));
  return { grants: verdicts, approvals, keys: boundKeys };
}

// --------------------------------------------------------------------- claims

/** What decides whether a claim returns one device (section 6). */
export interface E2eePqClaimFacts {
  /** The device's profile's current enrolment, or null. */
  readonly enrolment: { readonly legacy_compatible: boolean } | null;
  /** Approved now under that enrolment (section 3). */
  readonly approved: boolean;
  /** Unix ms, the device's registration. */
  readonly created_at: number;
}

/** Whether the cutoff is set and has passed at `nowMs`. */
export function isAfterE2eePqCutoff(
  cutoffMs: number | null,
  nowMs: number
): boolean {
  return cutoffMs !== null && nowMs >= cutoffMs;
}

/**
 * Enrolment opts the profile in immediately. The cutoff extends the
 * requirement to the remaining profiles. A historical change of root still
 * needs a client capable of checking the proof.
 */
export function isE2eePqClaimable(
  facts: E2eePqClaimFacts,
  options: {
    readonly pqAware: boolean;
    readonly cutoffMs: number | null;
    readonly nowMs: number;
  }
): boolean {
  if (!facts.enrolment) {
    return !isAfterE2eePqCutoff(options.cutoffMs, options.nowMs);
  }
  return (
    facts.approved &&
    (options.pqAware || facts.enrolment.legacy_compatible === true)
  );
}
