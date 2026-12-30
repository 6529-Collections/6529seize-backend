import { previewDomain } from './preview';
import { randomBytes } from 'node:crypto';
import type { DeviceGrantEntity } from '@/entities/IDeviceGrant';
import { canonicalHead } from './stage-receipt';
import { canonicalSiteHead } from './site-receipt';
import {
  checkRequest,
  hash,
  role,
  bind,
  type Direct,
  type Purpose,
  type Scope
} from './policy';
import {
  natural,
  word,
  terms,
  requireCheck,
  type Key,
  pilotPurpose
} from './terms';
import { optedRef } from './reference';

export type Membership = Readonly<{
  grantId: string;
  owner: Direct;
  device: string;
  reference: string;
  linked: number;
  expires: number;
  digest: string;
  publisher: string;
}>;
type Challenge = Readonly<{
  hash: string;
  owner: Direct;
  challenge: string;
  purpose: Purpose;
  generation: number;
  expires: number;
}>;
export type Ledger = {
  epochId: string;
  lastMs: number;
  generation: number;
  revision: number;
  members: Membership[];
  pending: Challenge[];
  spent: { nonce: string; until: number }[];
};
export function clock(state: Ledger, scope: Scope, n: number) {
  requireCheck(
    state.epochId === scope.epochId &&
      natural(state.generation) &&
      natural(state.revision) &&
      natural(n) &&
      n >= state.lastMs &&
      n < scope.endMs &&
      n >= scope.startMs,
    503
  );
  state.lastMs = n;
  state.pending = state.pending.filter((x) => x.expires > n);
  state.spent = state.spent.filter((x) => x.until > n);
}
function changed(state: Ledger) {
  state.generation += 1;
  requireCheck(natural(state.generation), 503);
  state.pending = [];
}
export function retire(state: Ledger, ids: Set<string>) {
  const next = state.members.filter((m) => !ids.has(m.grantId));
  if (next.length !== state.members.length) {
    state.members = next;
    changed(state);
  }
}
export function verifyGrant(
  scope: Scope,
  viewer: Direct,
  key: Key,
  row: DeviceGrantEntity,
  now: number
) {
  checkRequest(scope, viewer, key);
  const expected =
    viewer.client === 'desktop'
      ? '6529 Desktop'
      : scope.pair
        ? previewDomain()
        : '6529.io';
  requireCheck(
    row.domain === expected &&
      row.device_label === pilotPurpose &&
      row.registered_session_id === viewer.sessionId &&
      row.registered_client_type === viewer.client &&
      row.registered_binding === viewer.binding &&
      row.revoked_at === null
  );
  const proof = terms(row, key, viewer.client, scope.audience);
  requireCheck(
    proof.issued <= now && proof.created <= now && now < proof.expires
  );
  return proof;
}

export function link(
  scope: Scope,
  state: Ledger,
  viewer: Direct,
  key: Key,
  row: DeviceGrantEntity,
  opening: string,
  now: number,
  sessionEnd: number
) {
  const { route, principal } = checkRequest(scope, viewer, key);
  const { created, digest, expires } = verifyGrant(
    scope,
    viewer,
    key,
    row,
    now
  );
  const before = state.members.find((m) => m.grantId === key.grantId);
  const linked = before?.linked ?? now;
  requireCheck(created <= linked && linked <= now && word(opening), 409);
  const reference = optedRef(
    route,
    principal,
    key.wallet,
    key.grantId,
    row.device_key,
    row.wallet_signature,
    opening,
    created,
    linked
  );
  if (before) {
    requireCheck(
      before.reference === reference &&
        before.digest === digest &&
        before.owner.sessionId === viewer.sessionId,
      409
    );
    return before;
  }
  requireCheck(
    state.members.length < (scope.pair ? 2 : 128) &&
      state.members.every(
        (m) =>
          m.device !== row.device_key &&
          m.reference !== reference &&
          (m.owner.profileId !== viewer.profileId ||
            (!scope.pair && m.owner.client !== viewer.client))
      ),
    409
  );
  const publisher = hash(
    JSON.stringify([
      scope.pair
        ? 'stage.public-wave.publisher.1'
        : 'site.public-wave.publisher-binding.1',
      scope.epochId,
      scope.waveUuid,
      bind(scope, viewer).viewerCommitment,
      viewer.address,
      key.grantId,
      row.device_key,
      row.wallet_signature,
      reference
    ])
  );
  const entry = {
    publisher,
    owner: viewer,
    grantId: key.grantId,
    device: row.device_key,
    reference,
    linked,
    expires: Math.min(expires, sessionEnd),
    digest
  };
  state.members.push(entry);
  changed(state);
  return entry;
}

export function issue(
  scope: Scope,
  state: Ledger,
  owner: Direct,
  challenge: string,
  purpose: Purpose,
  now: number
) {
  role(scope, owner);
  if (purpose === 'publish') {
    requireCheck(
      state.members.some(
        (m) =>
          m.owner.sessionId === owner.sessionId &&
          m.owner.profileId === owner.profileId &&
          m.expires > now
      ),
      403
    );
  }
  requireCheck(
    state.pending.length < 1024 &&
      state.pending.filter((x) => x.owner.profileId === owner.profileId)
        .length < 8,
    409
  );
  const ticket = '0x' + randomBytes(32).toString('hex');
  state.pending.push({
    hash: hash(ticket),
    owner,
    challenge,
    purpose,
    generation: state.generation,
    expires: now + 10000
  });
  return { ticket };
}

export function ticketOwner(state: Ledger, ticket: string) {
  const pending = state.pending.find((x) => x.hash === hash(ticket));
  requireCheck(pending, 409);
  return pending.owner;
}

export function redeem(
  scope: Scope,
  state: Ledger,
  request: { ticket: string; nonce: string; purpose: Purpose },
  now: number,
  sessionEnd: number
) {
  const t = state.pending.find((x) => x.hash === hash(request.ticket));
  requireCheck(
    t &&
      t.expires > now &&
      t.purpose === request.purpose &&
      t.generation === state.generation,
    409
  );
  requireCheck(
    state.spent.length < 2048 &&
      !state.spent.some((s) => s.nonce === request.nonce),
    409
  );
  state.pending = state.pending.filter((p) => p !== t);
  state.spent.push({ nonce: request.nonce, until: now + 12000 });
  const { viewerIndex, viewerCommitment, pairCommitment } = bind(
    scope,
    t.owner
  );
  const own = state.members.filter(
    (m) => m.owner.sessionId === t.owner.sessionId
  );
  if (t.purpose === 'publish')
    requireCheck(
      own.length === 1 && (!scope.pair || state.members.length === 2),
      403
    );
  const expiresAtMs = Math.min(
    scope.endMs,
    sessionEnd,
    now + 60000,
    ...state.members.map((m) => m.expires)
  );
  requireCheck(expiresAtMs > now && natural(expiresAtMs), 409);
  state.revision += 1;
  const data = {
    epochId: scope.epochId,
    waveUuid: scope.waveUuid,
    policyHash: scope.policyHash,
    generation: state.generation,
    revision: state.revision,
    issuedAtMs: now,
    expiresAtMs,
    viewerCommitment,
    challenge: t.challenge
  };
  const binding =
    t.purpose === 'publish' ? { publisher: own[0]!.publisher } : {};
  if (pairCommitment) {
    const ref = (i: 0 | 1) =>
      state.members.find((m) => role(scope, m.owner) === i)?.reference ?? null;
    return {
      ...binding,
      head: canonicalHead({
        ...data,
        viewerIndex,
        pairCommitment,
        webRef: ref(0),
        desktopRef: ref(1)
      })
    };
  }
  return {
    ...binding,
    head: canonicalSiteHead({
      ...data,
      refs: state.members
        .map((m) => m.reference)
        .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))
    }),
    own_ref: own[0]?.reference ?? null
  };
}
