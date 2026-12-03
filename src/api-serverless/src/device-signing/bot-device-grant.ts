import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  KeyObject,
  sign
} from 'node:crypto';
import { TypedDataEncoder } from 'ethers';
import {
  APP_DEVICE_GRANT_DOMAIN_V2,
  APP_DEVICE_GRANT_TYPES_V2,
  AppDeviceGrant,
  AppDeviceGrantTypedDataMessage
} from './app-device-grant';
import {
  computeGrantExpiresAtSeconds,
  DeviceGrantScope
} from './device-grant-message';

// Device keys of 6529.io's own bots. A bot signs its drop writes with an
// Ed25519 device key under an app device grant (EIP-712, signing only) that
// the bot's wallet signed with `6529 run waves:bot-device-grant`. Its drops
// then verify like any author's and reach the 6529 relays. In production the
// device key is held in AWS KMS in the bots' account (bot-device-kms-keys.ts)
// and the wallet is the bot's existing wallet, whose holder signs the grant
// in their own wallet app; the backend holds neither key. The legacy seed
// path below has the backend hold the device key (never the wallet key).

/**
 * The legacy setting that holds the bots' device seeds (env or the lambdas
 * secret), for local development. Valid KMS signer settings take precedence
 * and it is then ignored; incomplete or invalid role/path settings fall back
 * to it.
 */
export const BOT_DEVICE_KEYS_SETTING = 'WAVES_BOT_DEVICE_KEYS';

/**
 * Where a bot grant says it was signed. 6529.io signs the bots' drops (with
 * their device keys in KMS), and readers recognise this origin, so the bot's
 * drops show as signed.
 */
export const BOT_GRANT_ORIGIN = '6529.io';

/** What a bot grant allows by default: bots post and react, nothing more. */
export const BOT_DEFAULT_SCOPES: readonly DeviceGrantScope[] = [
  'post',
  'react'
];

/** One bot's entry in WAVES_BOT_DEVICE_KEYS, keyed by the bot's profile id. */
export interface BotDeviceKeyEntry {
  /** The Ed25519 private key's 32-byte seed: 0x and 64 lowercase hex digits. */
  readonly device_seed: string;
  /** The grant the wallet signed, as JSON text (as device_grants stores it). */
  readonly grant_message: string;
  /** The wallet's EIP-712 signature over the grant. */
  readonly grant_signature: string;
}

// PKCS#8 DER of an Ed25519 private key, up to its 32-byte seed.
const ED25519_PKCS8_PREFIX = Buffer.from(
  '302e020100300506032b657004220420',
  'hex'
);
const SEED_PATTERN = /^0x[0-9a-f]{64}$/;
const SEED_BYTES = 32;

export function ed25519PrivateKeyFromSeed(seed: string): KeyObject {
  if (!SEED_PATTERN.test(seed)) {
    throw new Error('A device seed is 0x and 64 lowercase hex digits');
  }
  return createPrivateKey({
    key: Buffer.concat([
      ED25519_PKCS8_PREFIX,
      Buffer.from(seed.slice(2), 'hex')
    ]),
    format: 'der',
    type: 'pkcs8'
  });
}

/** The raw public key as 0x and 64 lowercase hex digits. */
export function ed25519PublicKeyOf(privateKey: KeyObject): string {
  const spki = createPublicKey(privateKey).export({
    format: 'der',
    type: 'spki'
  });
  return `0x${spki.subarray(spki.length - SEED_BYTES).toString('hex')}`;
}

export function newEd25519Seed(): string {
  const pkcs8 = generateKeyPairSync('ed25519').privateKey.export({
    format: 'der',
    type: 'pkcs8'
  });
  return `0x${pkcs8.subarray(pkcs8.length - SEED_BYTES).toString('hex')}`;
}

/** The Ed25519 signature over an event id, as a signed write carries it. */
export function signEventId(privateKey: KeyObject, eventId: string): string {
  const signature = sign(
    null,
    Buffer.from(eventId.slice(2), 'hex'),
    privateKey
  );
  return `0x${signature.toString('hex')}`;
}

/** The grant a bot's wallet signs: drops only, for 180 days. */
export function buildBotDeviceGrant({
  wallet,
  deviceKey,
  issuedAt,
  scopes = BOT_DEFAULT_SCOPES,
  origin = BOT_GRANT_ORIGIN
}: {
  readonly wallet: string;
  readonly deviceKey: string;
  readonly issuedAt: Date;
  readonly scopes?: readonly DeviceGrantScope[];
  readonly origin?: string;
}): AppDeviceGrant {
  return {
    version: 2,
    wallet: wallet.toLowerCase(),
    device_key: deviceKey,
    scopes: [...scopes],
    mls_device_key: null,
    ciphersuite: null,
    ciphersuites: [],
    issued_at: Math.floor(issuedAt.getTime() / 1000),
    expires_at: computeGrantExpiresAtSeconds(issuedAt),
    origin
  };
}

/** The grant as typed data for any wallet (eth_signTypedData_v4). */
export function botDeviceGrantTypedData(
  message: AppDeviceGrantTypedDataMessage
): unknown {
  return TypedDataEncoder.getPayload(
    APP_DEVICE_GRANT_DOMAIN_V2,
    APP_DEVICE_GRANT_TYPES_V2,
    message
  );
}
