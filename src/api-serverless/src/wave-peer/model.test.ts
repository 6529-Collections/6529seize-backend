import { Wallet } from 'ethers';
import { link } from './model';
import { withinPreview } from './preview';
import type { DeviceGrantEntity } from '@/entities/IDeviceGrant';
import {
  buildAppDeviceGrantMessage,
  computeAppDeviceGrantId,
  serializeAppDeviceGrantMessage
} from '../device-signing/app-device-grant';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  checkScope,
  authenticate,
  bind,
  role,
  type Direct,
  type Scope
} from './policy';
import {
  clock,
  issue,
  redeem,
  retire,
  type Ledger,
  type Membership
} from './model';
import { allowedStageOperation } from './staging-transport';

const hex = (v: string, n = 64) => '0x' + v.repeat(n);
const id = (v: string) =>
  v.repeat(8) +
  '-' +
  v.repeat(4) +
  '-4' +
  v.repeat(3) +
  '-8' +
  v.repeat(3) +
  '-' +
  v.repeat(12);
const now = 1901000000000;
const web: Direct = {
  sessionId: id('a'),
  client: 'web',
  binding: 'siwe',
  profileId: id('1'),
  address: hex('1', 40)
};
const desktop: Direct = {
  sessionId: id('b'),
  client: 'desktop',
  binding: 'structured',
  profileId: id('2'),
  address: hex('2', 40)
};
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const s: Scope = {
  audience: 'api.staging.6529.io',
  creator: web.profileId,
  pair: [web, desktop],
  name: 'P2P test',
  startMs: now - 10000,
  endMs: now + 80000,
  spki:
    '0x' +
    keys.publicKey.export({ format: 'der', type: 'spki' }).toString('hex'),
  policyHash: hex('3'),
  epochId: hex('4'),
  waveUuid: id('c')
};
const production: Scope = {
  ...s,
  audience: 'api.6529.io',
  pair: null,
  epochId: hex('8')
};
const make = (owner: Direct, k: string): Membership => ({
  owner,
  publisher: hex(k),
  device: hex(k),
  digest: k.repeat(64),
  linked: now - 1000,
  expires: now + 35000,
  reference: hex(k),
  grantId: hex(k)
});
function ledger(scope = s): Ledger {
  return {
    lastMs: now,
    epochId: scope.epochId,
    generation: 1,
    revision: 1,
    members: [make(web, 'a'), make(desktop, 'b')],
    pending: [],
    spent: []
  };
}
function request(ticket: string, issued = now) {
  const payload = JSON.stringify([
    'stage.public-wave.request.1',
    s.audience,
    s.epochId,
    issued,
    hex('a'),
    ticket,
    'publish'
  ]);
  const signature =
    '0x' +
    sign('sha256', Buffer.from(payload), {
      key: keys.privateKey,
      dsaEncoding: 'ieee-p1363'
    }).toString('hex');
  return { payload, signature };
}
it('requires exact API, region, authorized pair, and P-256 statement', () => {
  checkScope(s, s.audience, 'eu-west-1', now);
  checkScope(production, production.audience, 'us-east-1', now);
  expect(() => checkScope(s, production.audience, 'eu-west-1', now)).toThrow();
  expect(() => checkScope(s, s.audience, 'us-east-1', now)).toThrow();
  expect(() =>
    checkScope({ ...s, pair: [desktop, desktop] }, s.audience, 'eu-west-1', now)
  ).toThrow();
  expect(() => role(s, { ...web, address: desktop.address })).toThrow();
  expect(bind(s, desktop).principal).not.toEqual(
    bind(production, desktop).principal
  );
  const envelope = request(hex('5'));
  const valid = authenticate(s, envelope, now);
  expect(valid.purpose).toBe('publish');
  expect(() => authenticate(production, envelope, now)).toThrow();
  expect(() =>
    authenticate(s, { ...envelope, payload: envelope.payload + ' ' }, now)
  ).toThrow();
  expect(() => authenticate(s, envelope, now + 10000)).toThrow();
  expect(() => authenticate(s, envelope, now - 1001)).toThrow();
});
it('rejects consumed tickets, nonces, and stale operations even after rejoin', () => {
  const state = ledger();
  const { ticket } = issue(s, state, desktop, hex('5'), 'publish', now);
  const publish = { ticket, nonce: hex('f'), purpose: 'publish' as const };
  const response = redeem(s, state, publish, now, now + 70000);
  expect(response.publisher).toEqual(hex('b'));
  const decoded = JSON.parse(response.head);
  expect(decoded.slice(-2)).toEqual([hex('a'), hex('b')]);
  expect(decoded[8]).toBe(now);
  expect(decoded[9]).toBe(now + 35000);
  expect(decoded[12]).toBe(hex('5'));
  expect(response.head).not.toContain(web.address);
  expect(response.head).not.toContain(desktop.address);
  expect(() => redeem(s, state, publish, now, now + 70000)).toThrow();
  const second = issue(s, state, desktop, hex('2'), 'publish', now);
  expect(() =>
    redeem(s, state, { ...publish, ...second }, now, now + 70000)
  ).toThrow();
  retire(state, new Set([hex('a')]));
  expect(state.generation).toBe(2);
  state.members.unshift(make(web, 'a'));
  expect(() =>
    redeem(
      s,
      state,
      { ...second, nonce: hex('e'), purpose: 'publish' },
      now,
      now + 70000
    )
  ).toThrow();
  clock(state, s, now + 100);
  expect(() => clock(state, s, now + 99)).toThrow();
});
it('admits a current production member only and keeps inactive reads private', () => {
  const state = ledger(production);
  retire(state, new Set([hex('b')]));
  const get = (owner: Direct, purpose: 'publish' | 'read', nonce: string) => {
    const { ticket } = issue(production, state, owner, hex('4'), purpose, now);
    return redeem(
      production,
      state,
      { ticket, purpose, nonce: hex(nonce) },
      now,
      now + 4000
    );
  };
  expect(get(web, 'publish', '1')).toHaveProperty('own_ref', hex('a'));
  expect(get(desktop, 'read', '2')).toHaveProperty('own_ref', null);
  expect(() => get(desktop, 'publish', '3')).toThrow();
});
it('restricts the staging transport identity to selected paths and caller', () => {
  const ingress = {
    web: web.address,
    desktop: desktop.address,
    waveUuid: s.waveUuid,
    epochId: s.epochId,
    serviceSpki: s.spki,
    handle: 'p2pd12345678',
    untilMs: now + 1000
  };
  const profile = {
    handle: ingress.handle,
    classification: 'BOT',
    pfp_url: null,
    sub_classification: null
  };
  expect(
    allowedStageOperation(
      ingress,
      'POST',
      '/api/profiles',
      profile,
      desktop.address,
      ''
    )
  ).toBe(true);
  expect(
    allowedStageOperation(
      ingress,
      'POST',
      '/api/profiles',
      profile,
      web.address,
      ''
    )
  ).toBe(false);
  expect(
    allowedStageOperation(
      ingress,
      'POST',
      '/api/profiles',
      { ...profile, website: 'x' },
      desktop.address,
      ''
    )
  ).toBe(false);
  expect(
    allowedStageOperation(
      ingress,
      'POST',
      '/api/drops',
      {},
      desktop.address,
      ''
    )
  ).toBe(false);
  expect(
    allowedStageOperation(
      ingress,
      'GET',
      '/api/waves/' + s.waveUuid,
      {},
      desktop.address,
      ''
    )
  ).toBe(true);
  expect(
    allowedStageOperation(
      ingress,
      'GET',
      '/api/waves/' + id('d'),
      {},
      desktop.address,
      ''
    )
  ).toBe(false);
});

it('links both direct devices in either order and preserves the first consent instant', () => {
  const w = Wallet.createRandom(),
    d = Wallet.createRandom();
  const a = { ...web, address: w.address.toLowerCase() };
  const b = { ...desktop, address: d.address.toLowerCase() };
  const scope: Scope = { ...s, creator: a.profileId, pair: [a, b] };
  const setup = (
    v: Direct,
    wallet: typeof w,
    deviceKey: string,
    domain: string
  ) => {
    const issued = now - 10000;
    const expires = Math.floor(issued / 60000) * 60000 + 86400000;
    const message = buildAppDeviceGrantMessage({
      wallet: v.address,
      device_key: deviceKey,
      scopes: ['post'],
      version: 2,
      mls_device_key: null,
      ciphersuite: null,
      ciphersuites: [],
      issued_at: issued / 1000,
      expires_at: expires / 1000,
      origin: domain
    });
    const grantId = computeAppDeviceGrantId(message);
    const row: DeviceGrantEntity = {
      id: grantId,
      wallet: v.address,
      key_type: 'ed25519',
      device_key: deviceKey,
      chain_id: 1,
      scopes: 'post',
      domain,
      device_label: '6529 public peer Posts',
      message: serializeAppDeviceGrantMessage(message),
      wallet_signature: wallet.signingKey.sign(grantId).serialized,
      issued_at: issued,
      created_at: issued + 50,
      expires_at: expires,
      last_used_at: null,
      revoked_at: null,
      registered_client_type: v.client,
      registered_binding: v.binding,
      registered_session_id: v.sessionId
    };
    const key = {
      ...bind(scope, v).route,
      profileId: v.profileId,
      wallet: v.address,
      grantId
    };
    return { row, key, v };
  };
  const one = setup(a, w, hex('5'), 'test-client.staging.6529.io');
  const two = setup(b, d, hex('6'), '6529 Desktop');
  withinPreview(
    {
      origin: 'https://test-client.staging.6529.io',
      web: a.address,
      handle: 'p2pw12345678',
      untilMs: Date.now() + 60000,
      epochId: s.epochId,
      waveUuid: s.waveUuid
    },
    () => {
      for (const order of [
        [one, two],
        [two, one]
      ]) {
        const state = ledger(scope);
        state.members = [];
        for (const { row, key, v } of order) {
          const start = (r: DeviceGrantEntity, n: number) =>
            link(scope, state, v, key, r, hex('8'), n, now + 50000).linked;
          expect(start(row, now)).toBe(now);
          expect(start(row, now + 1000)).toBe(now);
          expect(() =>
            start({ ...row, revoked_at: now }, now + 1000)
          ).toThrow();
          expect(() =>
            start({ ...row, registered_session_id: id('9') }, now + 1000)
          ).toThrow();
          expect(() =>
            start({ ...row, wallet_signature: '0x' }, now + 1000)
          ).toThrow();
        }
        expect(state.generation).toBe(3);
        expect(new Set(state.members.map((m) => m.reference)).size).toBe(2);
        const toPost = issue(scope, state, a, hex('e'), 'publish', now);
        retire(state, new Set([two.row.id]));
        expect(() =>
          redeem(
            scope,
            state,
            { ...toPost, purpose: 'publish', nonce: hex('c') },
            now,
            now + 2000
          )
        ).toThrow();
      }
    }
  );
});

it('shares a read quota across all sessions of one profile', () => {
  const state = ledger(production);
  for (let i = 0; i < 8; i++) {
    const owner = { ...web, sessionId: id(String(i + 1)) };
    issue(production, state, owner, hex('7'), 'read', now);
  }
  expect(() => issue(production, state, web, hex('8'), 'read', now)).toThrow();
  clock(state, production, now + 10001);
  expect(state.pending).toHaveLength(0);
});
