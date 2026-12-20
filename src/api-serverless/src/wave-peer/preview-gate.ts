import type { Request, RequestHandler } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { DbPoolName } from '@/db-query.options';
import { dbSupplier } from '@/sql-executor';
import { getJwtSecret } from '../auth/auth';
import { getVerifiedAccessTokenWalletOrNull } from '../auth/access-token-wallet';
import { withinPreview, activePreview, type Preview } from './preview';

export const previewContext: RequestHandler = async (req, res, next) => {
  if (
    !req.get('x-6529-peer-service') ||
    !req.get('origin')?.startsWith('https://')
  )
    return next();
  try {
    if (
      req.get('x-6529-peer-service') &&
      req.get('host') === 'api.staging.6529.io' &&
      process.env.AWS_REGION === 'eu-west-1'
    ) {
      const rows = await dbSupplier().execute<{ contents: string }>(
        "select contents from wave_peer_gate where kind='preview' and entry_id='active' and expires_ms>:now",
        { now: Date.now() },
        { forcePool: DbPoolName.WRITE }
      );
      if (rows.length === 1 && rows[0]) {
        const preview: Preview = JSON.parse(rows[0].contents);
        if (
          req.get('origin') === preview.origin &&
          Date.now() < preview.untilMs &&
          /^p2pw[a-z0-9]{8}$/.test(preview.handle) &&
          /^0x[0-9a-f]{40}$/.test(preview.web)
        )
          return withinPreview(preview, next);
      }
    }
  } catch {
    /* No unassigned preview access. */
  }
  res.set('Cache-Control', 'private, no-store').sendStatus(403);
};

function expectedWave() {
  const scope = () => ({ group_id: null });
  const name = 'P2P test';
  return {
    name,
    picture: null,
    description_drop: {
      parts: [{ content: name, media: [] }],
      mentioned_users: [],
      metadata: []
    },
    visibility: { scope: scope() },
    chat: { scope: scope(), enabled: true },
    participation: {
      scope: scope(),
      required_metadata: [],
      signature_required: false,
      no_of_applications_allowed_per_participant: null,
      required_media: [],
      terms: null
    },
    voting: {
      scope: scope(),
      credit_type: 'TDH',
      credit_category: null,
      creditor_id: null,
      signature_required: false,
      forbid_negative_votes: false
    },
    wave: {
      type: 'CHAT',
      time_lock_ms: null,
      winning_threshold: null,
      max_winners: null,
      admin_group: null,
      decisions_strategy: null,
      admin_drop_deletion_enabled: false
    },
    outcomes: []
  };
}
const same = (v: unknown, expected: string) =>
  typeof v === 'string' && v.toLowerCase() === expected;
export function matchesPreview(
  c: Preview,
  method: string,
  url: string,
  body: Record<string, unknown>,
  direct: string | null
) {
  if (direct && direct !== c.web) return false;
  if (method === 'GET') {
    const p = new URL(url, 'https://api.staging.6529.io');
    if (
      p.pathname === '/api/auth/session-nonce' &&
      url.startsWith(p.pathname + '?')
    ) {
      return (
        p.searchParams.size === 3 &&
        same(p.searchParams.get('signer_address'), c.web) &&
        p.searchParams.get('client_type') === 'web' &&
        p.searchParams.get('chain_id') === '1'
      );
    }
    if (
      url === '/api/identities/' + c.web ||
      url === '/api/identities/' + c.handle ||
      (c.waveUuid && url === '/api/waves/' + c.waveUuid)
    )
      return !direct || direct === c.web;
    if (url.startsWith('/api/v2/waves?')) {
      const q = p.searchParams;
      return (
        (!direct || direct === c.web) &&
        q.get('view') === 'SEARCH' &&
        q.get('name') === 'P2P test' &&
        q.get('page') === '1' &&
        q.get('page_size') === '50' &&
        (q.size === 4 ||
          (q.size === 5 && /^[0-9a-f-]{36}$/.test(q.get('author') ?? '')))
      );
    }
    return direct === c.web && url === '/api/device-grants';
  }
  if (method !== 'POST') return false;
  if (url === '/api/auth/session-login' || url === '/api/auth/session-logout')
    return (
      body.client_type === 'web' &&
      same(body.client_address, c.web) &&
      body.all_sessions !== true
    );
  if (direct !== c.web) return false;
  if (url === '/api/profiles')
    return (
      !c.waveUuid &&
      isDeepStrictEqual(body, {
        handle: c.handle,
        classification: 'BOT',
        pfp_url: null,
        sub_classification: null
      })
    );
  if (url === '/api/waves')
    return !c.waveUuid && isDeepStrictEqual(body, expectedWave());
  if (!c.waveUuid) return false;
  if (url === '/api/device-grants') {
    const grant = body.grant as Record<string, unknown> | undefined;
    return (
      body.device_label === '6529 public peer Posts' &&
      grant?.version === 2 &&
      grant.origin === new URL(c.origin).host &&
      same(grant.wallet, c.web) &&
      isDeepStrictEqual(grant.scopes, ['post']) &&
      !grant.mls_device_key &&
      !grant.ciphersuite &&
      isDeepStrictEqual(grant.ciphersuites, [])
    );
  }
  return (
    /^\/api\/wave-peer\/public-associations\/(link|lookup|withdraw|checkpoint)$/.test(
      url
    ) || /^\/api\/device-grants\/0x[0-9a-f]{64}\/revoke$/.test(url)
  );
}
export async function previewAllowed(req: Request) {
  if (
    !req.get('x-6529-peer-service') ||
    !req.get('origin')?.startsWith('https://')
  )
    return true;
  try {
    const c = activePreview();
    const user =
      getVerifiedAccessTokenWalletOrNull(
        req.headers.authorization,
        getJwtSecret
      )?.toLowerCase() ?? null;
    if (
      !c ||
      !matchesPreview(c, req.method, req.originalUrl, req.body ?? {}, user)
    )
      return false;
    if (
      req.method === 'POST' &&
      ['/api/waves', '/api/profiles'].includes(req.originalUrl)
    ) {
      const id = c.epochId;
      const kind =
        req.originalUrl === '/api/waves' ? 'create-wave' : 'create-profile';
      await dbSupplier().execute(
        "insert into wave_peer_gate(kind,entry_id,contents,expires_ms) values(:kind,:id,'1',:untilMs)",
        { kind, id, untilMs: c.untilMs },
        { forcePool: DbPoolName.WRITE }
      );
    }
    return true;
  } catch {
    return false;
  }
}
