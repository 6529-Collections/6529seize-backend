import { KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import type { DeviceGrantEntity } from '@/entities/IDeviceGrant';
import { Logger } from '@/logging';
import {
  AppDeviceGrant,
  AppDeviceGrantTypedDataMessage,
  computeAppDeviceGrantId,
  findAppDeviceGrantProblem,
  parseAppDeviceGrantMessage,
  recoversToAppGrantWallet,
  serializeAppDeviceGrantMessage
} from './app-device-grant';
import {
  BOT_DEFAULT_SCOPES,
  BOT_DEVICE_KEYS_SETTING,
  BOT_GRANT_ORIGIN,
  ed25519PrivateKeyFromSeed,
  ed25519PublicKeyOf,
  signEventId
} from './bot-device-grant';
import {
  DEVICE_GRANT_KEY_TYPE,
  serializeDeviceGrantScopes
} from './device-grant-message';

// The bots' device keys and where they come from: the legacy
// WAVES_BOT_DEVICE_KEYS setting (seeds held by the backend, SeedKeySource)
// or keys held in AWS KMS (bot-device-kms-keys.ts). Either way a key is used
// only with a grant that checks out: a signing-only app grant for exactly
// that key, signed by the grant wallet's own key.

const BOT_DEVICE_LABEL = '6529.io bot';
// App grants are checked on Ethereum mainnet (device-grants.service.ts).
const APP_GRANT_CHAIN_ID = 1;
const WALLET_SIGNATURE_PATTERN = /^0x([0-9a-f]{2})+$/;

/** Signs a device event id: the Ed25519 signature as 0x and 128 hex. */
export type EventIdSigner = (eventId: string) => Promise<string>;

/**
 * A bot's usable device key. The private key (or the KMS client) stays
 * inside `sign`: it is no field of this object, so logging or serializing
 * the object never shows it.
 */
export class BotDeviceKey {
  readonly sign: EventIdSigner;

  constructor(
    readonly profileId: string,
    /** The grant as device_grants stores it. */
    readonly grant: DeviceGrantEntity,
    /** A seed's private key, or a signer (a key held in KMS). */
    signer: KeyObject | EventIdSigner
  ) {
    this.sign =
      typeof signer === 'function'
        ? signer
        : async (eventId) => signEventId(signer, eventId);
  }
}

/** Where the signer finds the bots' keys. */
export interface BotDeviceKeySource {
  /** Names the source in log lines (never key material). */
  readonly label: string;
  /** The usable keys by bot profile id. Never throws: problems are logged. */
  keys(): Promise<ReadonlyMap<string, BotDeviceKey>>;
  /**
   * Whether this profile may have a key, known without loading anything
   * remote: when false, the profile writes unsigned and keys() is not read.
   */
  mayHaveKey(profileId: string): boolean;
  /** Whether any bot may have a key, known without loading anything remote. */
  mayHaveKeys(): boolean;
  /**
   * Whether this profile is one of the bots configured to sign with KMS keys
   * (WAVES_BOT_SIGNER_PROFILE_IDS): its unsigned drops are a problem to alarm
   * on. False on the legacy seed path.
   */
  listed(profileId: string): boolean;
  /** Whether any bot is configured to sign with KMS keys. */
  listsBots(): boolean;
}

export interface ParsedBotDeviceKeys {
  readonly keys: ReadonlyMap<string, BotDeviceKey>;
  /** Why entries were left out, without key material. */
  readonly problems: readonly string[];
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A wallet-signed grant that checked out, before its device key is. */
export interface SignedBotGrant {
  readonly grant: AppDeviceGrant;
  readonly message: AppDeviceGrantTypedDataMessage;
  readonly signature: string;
}

/**
 * Checks a grant and its wallet signature: an app device grant, valid in
 * itself, signing only (no encrypted-messages key), signed by the grant
 * wallet's own key. Expiry is checked on every write, not here. Returns why
 * not, without key material.
 */
export function readSignedBotGrant(
  grantMessage: string,
  grantSignature: string
): SignedBotGrant | string {
  const parsed = parseAppDeviceGrantMessage(grantMessage);
  if (!parsed) {
    return 'grant_message is not an app device grant';
  }
  const { grant, message } = parsed;
  const problem = findAppDeviceGrantProblem(grant, 0);
  if (problem) {
    return `grant_message: ${problem}`;
  }
  if (grant.mls_device_key !== null) {
    return 'the grant also grants an encrypted-messages key';
  }
  const signature = grantSignature.toLowerCase();
  if (
    !WALLET_SIGNATURE_PATTERN.test(signature) ||
    !recoversToAppGrantWallet(message, signature)
  ) {
    return "grant_signature is not the grant wallet's own signature";
  }
  return { grant, message, signature };
}

/**
 * What the 6529 relays take from a bot's KMS grant, beyond any valid app
 * grant (whose checks already require a minute-aligned expiresAt at most
 * 181 days after issuedAt): a v2 grant ("6529 Device Grant" version 2) from
 * origin 6529.io, scopes exactly post,react, no encrypted-messages key and
 * no ciphersuites. Null when it passes, else why not.
 */
export function findBotRelayGrantProblem(grant: AppDeviceGrant): string | null {
  if (grant.version !== 2) {
    return 'the grant is not a v2 app grant';
  }
  if (grant.origin !== BOT_GRANT_ORIGIN) {
    return `the grant's origin is not ${BOT_GRANT_ORIGIN}`;
  }
  if (grant.scopes.join(',') !== BOT_DEFAULT_SCOPES.join(',')) {
    return `the grant's scopes are not exactly ${BOT_DEFAULT_SCOPES.join(',')}`;
  }
  if (grant.mls_device_key !== null || (grant.ciphersuites ?? []).length) {
    return 'the grant also grants encrypted messages';
  }
  return null;
}

/** The grant of a usable key as device_grants stores it. */
export function botGrantEntity(
  { grant, message, signature }: SignedBotGrant,
  nowMs: number
): DeviceGrantEntity {
  return {
    id: computeAppDeviceGrantId(message),
    wallet: grant.wallet,
    key_type: DEVICE_GRANT_KEY_TYPE,
    device_key: grant.device_key,
    scopes: serializeDeviceGrantScopes(grant.scopes),
    device_label: BOT_DEVICE_LABEL,
    domain: grant.origin,
    message: serializeAppDeviceGrantMessage(message),
    wallet_signature: signature,
    chain_id: APP_GRANT_CHAIN_ID,
    issued_at: grant.issued_at * 1000,
    expires_at: grant.expires_at * 1000,
    created_at: nowMs,
    revoked_at: null,
    last_used_at: null
  };
}

/**
 * The setting as an object: JSON text (also JSON text inside a JSON string,
 * as a secret may hold it) or an object already.
 */
function readSettingObject(
  raw: unknown
): Record<string, unknown> | null | string {
  if (isRecord(raw)) {
    return raw;
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  if (raw.trim() === '[object Object]') {
    // A secret that holds an object, not a string, reaches the process so.
    return `${BOT_DEVICE_KEYS_SETTING} reached the process as "[object Object]": store it in the secret as one JSON string`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    if (typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
    }
  } catch {
    return `${BOT_DEVICE_KEYS_SETTING} is not JSON`;
  }
  return isRecord(parsed)
    ? parsed
    : `${BOT_DEVICE_KEYS_SETTING} is not an object of profile ids`;
}

/**
 * Reads WAVES_BOT_DEVICE_KEYS (legacy: the backend holds the seeds): a JSON
 * object from bot profile id to BotDeviceKeyEntry. An entry is used only
 * when its grant is a signing-only app grant for exactly its device key,
 * signed by the grant wallet's own key.
 */
export function parseBotDeviceKeys(
  raw: unknown,
  nowMs: number
): ParsedBotDeviceKeys {
  const keys = new Map<string, BotDeviceKey>();
  const parsed = readSettingObject(raw);
  if (parsed === null) {
    return { keys, problems: [] };
  }
  if (typeof parsed === 'string') {
    return { keys, problems: [parsed] };
  }
  const problems: string[] = [];
  for (const [profileId, entry] of Object.entries(parsed)) {
    const read = readSeedEntry(profileId, entry, nowMs);
    if (typeof read === 'string') {
      problems.push(`[PROFILE ${profileId}] ${read}`);
    } else {
      keys.set(profileId, read);
    }
  }
  return { keys, problems };
}

function readSeedEntry(
  profileId: string,
  entry: unknown,
  nowMs: number
): BotDeviceKey | string {
  if (
    !isRecord(entry) ||
    typeof entry.device_seed !== 'string' ||
    typeof entry.grant_message !== 'string' ||
    typeof entry.grant_signature !== 'string'
  ) {
    return 'needs device_seed, grant_message and grant_signature';
  }
  let privateKey: KeyObject;
  try {
    privateKey = ed25519PrivateKeyFromSeed(entry.device_seed);
  } catch {
    return 'device_seed is not 0x and 64 lowercase hex digits';
  }
  const signed = readSignedBotGrant(entry.grant_message, entry.grant_signature);
  if (typeof signed === 'string') {
    return signed;
  }
  if (ed25519PublicKeyOf(privateKey) !== signed.grant.device_key) {
    return "device_seed is not the grant's device key";
  }
  return new BotDeviceKey(profileId, botGrantEntity(signed, nowMs), privateKey);
}

// The setting each source last read. It holds the seeds, so it is kept off
// the source's own fields: logging or serializing a source never shows it.
const settingsRead = new WeakMap<SeedKeySource, unknown>();

/**
 * The legacy source: WAVES_BOT_DEVICE_KEYS, read again whenever the
 * setting's value changes. A refused entry is logged once per value.
 */
export class SeedKeySource implements BotDeviceKeySource {
  readonly label = BOT_DEVICE_KEYS_SETTING;
  private readonly logger = Logger.get('BotDeviceSigner');
  private parsedKeys: ReadonlyMap<string, BotDeviceKey> | null = null;

  constructor(
    /** WAVES_BOT_DEVICE_KEYS: JSON text, or an object. */
    private readonly setting: () => unknown = () =>
      process.env[BOT_DEVICE_KEYS_SETTING],
    private readonly now: () => number = () => Date.now()
  ) {}

  async keys(): Promise<ReadonlyMap<string, BotDeviceKey>> {
    return this.parsed();
  }

  mayHaveKey(_profileId: string): boolean {
    return true;
  }

  mayHaveKeys(): boolean {
    return this.parsed().size > 0;
  }

  listed(_profileId: string): boolean {
    return false;
  }

  listsBots(): boolean {
    return false;
  }

  private parsed(): ReadonlyMap<string, BotDeviceKey> {
    const raw = this.setting();
    if (!this.parsedKeys || settingsRead.get(this) !== raw) {
      const { keys, problems } = parseBotDeviceKeys(raw, this.now());
      for (const problem of problems) {
        this.logger.error(`[BOT DEVICE KEY LEFT OUT] ${problem}`);
      }
      settingsRead.set(this, raw);
      this.parsedKeys = keys;
    }
    return this.parsedKeys;
  }

  toJSON(): string {
    return 'SeedKeySource';
  }

  [inspect.custom](): string {
    return 'SeedKeySource';
  }
}
