import { createHash, createPublicKey, verify } from 'node:crypto';
import { requireCheck, natural, word, uuid, type Key } from './terms';
import {
  pairCommitmentPayload,
  viewerCommitmentPayload,
  type PublicSeat
} from './stage-receipt';
import {
  siteViewerPayload,
  siteWavePayload,
  sitePublisherPayload
} from './site-receipt';

export type Direct = PublicSeat & {
  readonly sessionId: string;
  readonly client: 'web' | 'desktop';
  readonly binding: 'structured' | 'siwe' | 'share';
};
export type Scope = Readonly<{
  audience: 'api.staging.6529.io' | 'api.6529.io';
  waveUuid: string;
  creator: string;
  authority?: string;
  name: string;
  policyHash: string;
  epochId: string;
  startMs: number;
  endMs: number;
  spki: string;
  pair: readonly [PublicSeat, PublicSeat] | null;
}>;
export type Purpose = 'publish' | 'read';
export const hash = (text: string) =>
  '0x' + createHash('sha256').update(text, 'utf8').digest('hex');
const wallet = (v: string) =>
  /^0x[0-9a-f]{40}$/.test(v) && v !== '0x' + '0'.repeat(40);
const validSeat = (s: PublicSeat) => uuid(s.profileId) && wallet(s.address);
export function checkScope(
  s: Scope,
  host: string | undefined,
  region: string | undefined,
  now: number
) {
  requireCheck(
    host === s.audience &&
      word(s.policyHash) &&
      word(s.epochId) &&
      uuid(s.waveUuid) &&
      uuid(s.creator) &&
      s.name &&
      natural(s.startMs) &&
      natural(s.endMs) &&
      s.startMs <= now &&
      now < s.endMs &&
      /^0x[0-9a-f]{182}$/.test(s.spki),
    503
  );
  if (host === 'api.staging.6529.io') {
    const a = s.pair;
    requireCheck(
      region === 'eu-west-1' &&
        a &&
        a.length === 2 &&
        a.every(validSeat) &&
        a[0].profileId !== a[1].profileId &&
        a[0].address !== a[1].address &&
        a[0].profileId === s.creator &&
        s.name === 'P2P test',
      503
    );
  } else
    requireCheck(
      host === 'api.6529.io' && region === 'us-east-1' && s.pair === null,
      503
    );
}
export function role(s: Scope, v: Direct) {
  requireCheck(
    validSeat(v) &&
      uuid(v.sessionId) &&
      ((v.client === 'web' && v.binding === 'siwe') ||
        (v.client === 'desktop' &&
          (v.binding === 'structured' || v.binding === 'share'))),
    403
  );
  const i = v.client === 'web' ? 0 : 1;
  if (s.pair)
    requireCheck(
      s.pair[i].address === v.address && s.pair[i].profileId === v.profileId,
      403
    );
  return i;
}
export function bind(s: Scope, v: Direct) {
  const { waveUuid, epochId } = s;
  const viewerIndex = role(s, v);
  const viewerCommitment = hash(
    s.pair
      ? viewerCommitmentPayload(epochId, waveUuid, viewerIndex, v)
      : siteViewerPayload(epochId, waveUuid, v)
  );
  const waveId = hash(
    s.pair
      ? JSON.stringify(['stage.public-wave.id.1', epochId, waveUuid])
      : siteWavePayload(epochId, waveUuid)
  );
  const principal = s.pair
    ? viewerCommitment
    : hash(sitePublisherPayload(epochId, waveUuid, v.address));
  return {
    viewerIndex: viewerIndex as 0 | 1,
    viewerCommitment,
    principal,
    route: {
      network: s.pair ? 'staging.6529.io' : '6529.io',
      networkId: epochId,
      legacyId: waveUuid,
      waveId,
      policyHash: s.policyHash
    },
    pairCommitment: s.pair
      ? hash(pairCommitmentPayload(epochId, waveUuid, ...s.pair))
      : null
  };
}
export function checkRequest(s: Scope, v: Direct, key: Key) {
  const scope = bind(s, v);
  const r = scope.route;
  requireCheck(
    key.wallet === v.address &&
      key.profileId === v.profileId &&
      key.networkId === r.networkId &&
      key.legacyId === r.legacyId &&
      key.waveId === r.waveId &&
      key.policyHash === r.policyHash,
    403
  );
  return scope;
}
function purpose(p: unknown): asserts p is Purpose {
  requireCheck(p === 'read' || p === 'publish', 400);
}
export function readChallenge(b: Record<string, unknown>) {
  purpose(b.purpose);
  requireCheck(
    Object.keys(b).length === 2 &&
      typeof b.challenge === 'string' &&
      word(b.challenge),
    400
  );
  return { challenge: b.challenge, purpose: b.purpose };
}
export function authenticate(
  s: Scope,
  request: Record<string, unknown>,
  now: number
) {
  const { payload, signature } = request;
  requireCheck(
    Object.keys(request).length === 2 &&
      typeof payload === 'string' &&
      payload.length <= 512 &&
      typeof signature === 'string' &&
      /^0x[a-f0-9]{128}$/.test(signature),
    403
  );
  const key = createPublicKey({
    key: Buffer.from(s.spki.slice(2), 'hex'),
    format: 'der',
    type: 'spki'
  });
  requireCheck(
    key.asymmetricKeyType === 'ec' &&
      key.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
      verify(
        'sha256',
        Buffer.from(payload),
        { key, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature.slice(2), 'hex')
      ),
    403
  );
  const parts: unknown = JSON.parse(payload);
  requireCheck(
    Array.isArray(parts) &&
      parts.length === 7 &&
      JSON.stringify(parts) === payload,
    400
  );
  const [domain, audience, epoch, issued, nonce, ticket, action]: unknown[] =
    parts;
  requireCheck(
    action === 'veto' || action === 'read' || action === 'publish',
    400
  );
  requireCheck(
    domain === (s.pair ? 'stage' : 'site') + '.public-wave.request.1' &&
      audience === s.audience &&
      epoch === s.epochId &&
      typeof issued === 'number' &&
      natural(issued) &&
      now - issued < 10000 &&
      issued - now <= 1000 &&
      typeof nonce === 'string' &&
      word(nonce) &&
      (action === 'veto'
        ? typeof ticket === 'number' && natural(ticket)
        : typeof ticket === 'string' && word(ticket)),
    403
  );
  if (action === 'veto')
    return { nonce, generation: Number(ticket), purpose: 'veto' as const };
  requireCheck(typeof ticket === 'string', 403);
  purpose(action);
  return { nonce, ticket, purpose: action } as const;
}
