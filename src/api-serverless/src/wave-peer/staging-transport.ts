import type { Request } from 'express';
import { createPublicKey, verify } from 'node:crypto';
import { dbSupplier } from '@/sql-executor';
import { getJwtSecret } from '@/api/auth/auth';
import { getVerifiedAccessTokenWalletOrNull } from '@/api/auth/access-token-wallet';
import { DbPoolName } from '@/db-query.options';
import { matchesPreview } from './preview-gate';
import type { Preview } from './preview';
import { hash } from './policy';
import { word, natural, requireCheck } from './terms';

type Allow = {
  epochId: string;
  serviceSpki: string;
  desktop: string;
  web: string;
  handle: string;
  waveUuid: string | null;
  untilMs: number;
};

const prefix = '/api/wave-peer/public-associations/';
const clientRoutes = new Set(
  ['link', 'lookup', 'withdraw', 'checkpoint'].map((path) => prefix + path)
);

export function allowedStageOperation(
  gate: Allow,
  method: string,
  path: string,
  body: Record<string, unknown>,
  verified: string | null,
  origin: string
) {
  const desk = verified === gate.desktop;
  const peer = desk;
  if (method === 'GET') {
    if (
      path ===
      '/api/auth/session-nonce?signer_address=' +
        gate.desktop +
        '&client_type=desktop&chain_id=1'
    )
      return !verified && origin === 'http://localhost:6529';
    if (!peer) return false;
    if (
      path === '/api/identities/' + gate.desktop ||
      path === '/api/identities/' + gate.handle
    )
      return desk;
    return (
      !!gate.waveUuid &&
      (path === '/api/waves/' + gate.waveUuid || path === '/api/device-grants')
    );
  }
  if (method !== 'POST') return false;
  if (path === '/api/auth/session-login')
    return (
      !verified &&
      body.client_type === 'desktop' &&
      body.client_address === gate.desktop
    );
  if (path === '/api/profiles')
    return (
      desk &&
      !!gate.waveUuid &&
      Object.keys(body).length === 4 &&
      body.handle === gate.handle &&
      body.classification === 'BOT' &&
      body.pfp_url === null &&
      body.sub_classification === null
    );
  if (path === '/api/auth/session-logout')
    return (
      body.client_type === 'desktop' &&
      body.client_address === gate.desktop &&
      typeof body.native_refresh_token === 'string' &&
      (body.all_sessions === undefined || body.all_sessions === false)
    );
  if (!gate.waveUuid) return false;
  if (path === prefix + 'checkpoint' && !verified)
    return (
      Object.keys(body).length === 2 &&
      typeof body.payload === 'string' &&
      typeof body.signature === 'string'
    );
  if (!peer) return false;
  if (clientRoutes.has(path)) return true;
  if (path === '/api/device-grants') {
    const g = body.grant as Record<string, unknown> | undefined;
    return (
      g?.wallet === verified &&
      body.device_label === '6529 public peer Posts' &&
      g.version === 2 &&
      JSON.stringify(g.scopes) === '["post"]' &&
      g.origin === '6529 Desktop' &&
      !g.mls_device_key &&
      !g.ciphersuite &&
      Array.isArray(g.ciphersuites) &&
      !g.ciphersuites.length
    );
  }
  if (/^\/api\/device-grants\/0x[0-9a-f]{64}\/revoke$/.test(path))
    return !Object.keys(body).length;

  return false;
}

// Only staging's dedicated QA ingress may present this additional transport
// credential. Application JWT, registration and service signatures still apply.
export async function approvedTransport(req: Request): Promise<boolean> {
  const header = req.get('x-6529-peer-service');
  if (
    !header ||
    header.length > 2500 ||
    !/^[A-Za-z0-9_-]+$/.test(header) ||
    req.get('host') !== 'api.staging.6529.io' ||
    process.env.AWS_REGION !== 'eu-west-1' ||
    req.get('x-6529-auth') ||
    req.get('content-encoding')
  )
    return false;
  try {
    const digest = (req as Request & { peerDigest?: string }).peerDigest;
    const isGet = req.method === 'GET';
    const empty = isGet || (req.originalUrl.endsWith('/revoke') && !digest);
    if (
      empty
        ? req.get('transfer-encoding') ||
          Number(req.get('content-length') || 0) !== 0
        : !req.is('application/json') || !digest
    )
      return false;
    const wire = Buffer.from(header, 'base64url');
    const { payload, signature } = JSON.parse(wire.toString('utf8'));
    requireCheck(
      wire.toString('base64url') === header &&
        JSON.stringify({ payload, signature }) === wire.toString('utf8') &&
        typeof payload === 'string' &&
        typeof signature === 'string' &&
        /^0x[a-f0-9]{128}$/.test(signature)
    );
    const values = JSON.parse(payload);
    const path = req.originalUrl;
    const probe = isGet && path === '/api/';
    const origin = req.get('origin') ?? '';
    const cookie = req.get('cookie') ?? '';
    const web = probe || origin.startsWith('https://');
    if (
      (cookie && (!web || !path.startsWith('/api/auth/'))) ||
      (probe && (origin || req.headers.authorization))
    )
      return false;
    requireCheck(Array.isArray(values) && values.length === (web ? 11 : 10));
    const issued = values[3],
      nonce = values[4];
    requireCheck(natural(issued) && typeof nonce === 'string' && word(nonce));
    const auth = req.headers.authorization ?? '';
    const verified = auth
      ? (getVerifiedAccessTokenWalletOrNull(
          auth,
          getJwtSecret
        )?.toLowerCase() ?? null)
      : null;
    if (auth && !verified) return false;
    const db = dbSupplier();
    return await db.executeNativeQueriesInTransaction(
      async (wrappedConnection) => {
        const options = { wrappedConnection, forcePool: DbPoolName.WRITE };
        const entry = await db.oneOrNull<{ contents: string }>(
          "select contents from wave_peer_gate where kind=:kind and entry_id='active' for update",
          { kind: web ? 'preview' : 'ingress' },
          options
        );
        if (!entry) return false;
        const gate: Allow & Preview & { webServiceSpki: string } = JSON.parse(
          entry.contents
        );
        const now = Date.now();
        const spki = web ? gate.webServiceSpki : gate.serviceSpki;
        requireCheck(
          now < gate.untilMs &&
            now - issued < 10000 &&
            issued - now <= 1000 &&
            word(gate.epochId) &&
            /^0x[a-f0-9]{182}$/.test(spki)
        );
        if (web) {
          if (!probe)
            requireCheck(
              origin === gate.origin &&
                /^p2pw[a-z0-9]{8}$/.test(gate.handle) &&
                /^0x[a-f0-9]{40}$/.test(gate.web) &&
                (!verified || verified === gate.web) &&
                matchesPreview(gate, req.method, path, req.body ?? {}, verified)
            );
        } else {
          requireCheck(
            /^0x[a-f0-9]{40}$/.test(gate.desktop) &&
              /^0x[a-f0-9]{40}$/.test(gate.web) &&
              gate.web !== gate.desktop &&
              /^p2pd[a-z0-9]{8}$/.test(gate.handle) &&
              (!verified || verified === gate.desktop) &&
              allowedStageOperation(
                gate,
                req.method,
                path,
                req.body ?? {},
                verified,
                origin
              )
          );
        }
        const canonical = JSON.stringify([
          web
            ? 'stage.public-wave.web-service.1'
            : 'stage.public-wave.service.1',
          'api.staging.6529.io',
          gate.epochId,
          issued,
          nonce,
          req.method,
          path,
          empty ? hash('') : digest,
          hash(auth),
          origin,
          ...(web ? [hash(cookie)] : [])
        ]);
        const key = createPublicKey({
          key: Buffer.from(spki.slice(2), 'hex'),
          format: 'der',
          type: 'spki'
        });
        requireCheck(
          payload === canonical &&
            key.asymmetricKeyType === 'ec' &&
            key.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
            verify(
              'sha256',
              Buffer.from(payload),
              { key, dsaEncoding: 'ieee-p1363' },
              Buffer.from(signature.slice(2), 'hex')
            )
        );
        await db.execute(
          "delete from wave_peer_gate where kind='transport' and expires_ms<=:now limit 32",
          { now },
          options
        );
        await db.execute(
          "insert into wave_peer_gate(kind,entry_id,contents,expires_ms) values('transport',:id,'1',:expiry)",
          { id: hash(gate.epochId + nonce), expiry: now + 12000 },
          options
        );
        if (!web && path === '/api/profiles') {
          await db.execute(
            "insert into wave_peer_gate(kind,entry_id,contents,expires_ms) values('setup',:id,'1',:expiry)",
            { id: gate.epochId, expiry: gate.untilMs },
            options
          );
        }
        return true;
      }
    );
  } catch {
    return false;
  }
}
