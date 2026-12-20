import { disclosure } from './reference';
import { createHash } from 'node:crypto';
import { recoverAddress } from 'ethers';
import { ApiCompliantException, DesignedRetryResponse } from '@/exceptions';
import type { ApiWavePeerAssociation } from '@/api/generated/models/ApiWavePeerAssociation';
import type { DeviceGrantEntity } from '@/entities/IDeviceGrant';
import {
  buildAppDeviceGrantMessage,
  computeAppDeviceGrantId,
  serializeAppDeviceGrantMessage
} from '../device-signing/app-device-grant';
import { evaluateGrantOrigin } from '../device-signing/grant-origins';
const fields = [
  'networkId',
  'legacyId',
  'waveId',
  'policyHash',
  'profileId',
  'wallet',
  'grantId'
] as const;
export type Key = Readonly<Record<(typeof fields)[number], string>>;
const wireFields = [
  'network_id',
  'legacy_id',
  'wave_id',
  'policy_hash',
  'profile_id',
  'wallet',
  'grant_id'
] as const;
export function encode(k: Key): ApiWavePeerAssociation {
  return {
    network_id: k.networkId,
    legacy_id: k.legacyId,
    wave_id: k.waveId,
    policy_hash: k.policyHash,
    profile_id: k.profileId,
    wallet: k.wallet,
    grant_id: k.grantId
  };
}
export const varyPeerAuthorization: import('express').RequestHandler = (
  _req,
  res,
  next
) => {
  res.vary('Authorization');
  next();
};
export class Denied extends ApiCompliantException {
  getStatusCode() {
    return this.status;
  }
  constructor(readonly status: number) {
    super('Association unavailable');
  }
}
/**
 * The Wave's chain proof could not finish: the gateway was slow, or the chain
 * moved while the proof read it (see provePeerChain). The same 503 and body
 * as Denied, sent by design, so the API logs it as a designed retry instead
 * of reporting it to Sentry. A proof that finishes and disagrees with the
 * pinned authority stays a plain Denied.
 */
export class ChainProofUnavailable
  extends Denied
  implements DesignedRetryResponse
{
  readonly designedRetryLabel = 'WAVE_PEER_CHAIN_PROOF_UNAVAILABLE';
  constructor() {
    super(503);
  }
}
export function requireCheck(value: unknown, status = 404): asserts value {
  if (!value) throw new Denied(status);
}
export const word = (s: string) =>
  /^0x[a-f0-9]{64}$/.test(s) && s !== '0x' + '0'.repeat(64);
export const uuid = (s: string) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s) &&
  !/^0[-0]+$/.test(s);
export const natural = (n: number) => Number.isSafeInteger(n) && n > 0;
export type Disclosure = typeof disclosure;
export function body(raw: Buffer | undefined, version: Disclosure | null) {
  // Deliberately narrow JSON object of ASCII ids and optional disclosure. No duplicate or escaped identifiers.
  requireCheck(
    Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= 2048,
    400
  );
  const text = raw.toString('utf8');
  requireCheck(/^[\t\n\r 0-9a-zA-Z_{}":,-]+$/.test(text), 400);
  const members = text.match(/"[a-zA-Z_]+"\s*:/g);
  requireCheck(members?.length === (version ? 9 : 7), 400);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Denied(400);
  }
  requireCheck(
    data &&
      Object.keys(data).length === (version ? 9 : 7) &&
      wireFields.every(
        (f) =>
          Object.prototype.hasOwnProperty.call(data, f) &&
          typeof data[f] === 'string'
      ),
    400
  );
  if (version)
    requireCheck(
      data.disclosure_version === version &&
        typeof data.opening === 'string' &&
        word(data.opening),
      400
    );
  const key: Key = Object.freeze({
    networkId: data.network_id,
    legacyId: data.legacy_id,
    waveId: data.wave_id,
    policyHash: data.policy_hash,
    profileId: data.profile_id,
    wallet: data.wallet,
    grantId: data.grant_id
  });
  requireCheck(
    [key.networkId, key.waveId, key.policyHash, key.grantId].every(word) &&
      (key.legacyId === key.waveId || uuid(key.legacyId)) &&
      (word(key.profileId) || uuid(key.profileId)) &&
      /^0x[0-9a-f]{40}$/.test(key.wallet) &&
      key.wallet !== '0x' + '0'.repeat(40),
    400
  );
  return { key, opening: version ? String(data.opening) : null };
}
// Mutable display text is not signed. Preserve the original purpose in the stored digest.
export const pilotPurpose = '6529 public peer Posts';
export function terms(
  row: DeviceGrantEntity,
  key: Key,
  client: string,
  host: string | undefined
) {
  requireCheck(
    row.id === key.grantId &&
      row.wallet === key.wallet &&
      row.chain_id === 1 &&
      row.key_type === 'ed25519' &&
      word(row.device_key) &&
      row.scopes === 'post'
  );
  const origin = evaluateGrantOrigin(row.domain, host);
  requireCheck(
    origin.recognized &&
      origin.reason === (client === 'web' ? 'web_origin' : 'app_origin')
  );
  const issued = Number(row.issued_at),
    expires = Number(row.expires_at),
    created = Number(row.created_at);
  requireCheck(
    natural(created) &&
      natural(issued) &&
      issued % 1000 === 0 &&
      expires === Math.floor(issued / 60000) * 60000 + 86400000 &&
      created < expires
  );
  const msg = buildAppDeviceGrantMessage({
    wallet: key.wallet,
    device_key: row.device_key,
    scopes: ['post'],
    mls_device_key: null,
    ciphersuite: null,
    ciphersuites: [],
    version: 2,
    issued_at: issued / 1000,
    expires_at: expires / 1000,
    origin: row.domain
  });
  requireCheck(
    serializeAppDeviceGrantMessage(msg) === row.message &&
      computeAppDeviceGrantId(msg) === key.grantId
  );
  try {
    requireCheck(
      recoverAddress(key.grantId, row.wallet_signature).toLowerCase() ===
        key.wallet
    );
  } catch {
    throw new Denied(404);
  }
  const digest = createHash('sha256')
    .update(
      JSON.stringify([row.message, row.wallet_signature, created, pilotPurpose])
    )
    .digest('hex');
  return { created, issued, expires, digest };
}
