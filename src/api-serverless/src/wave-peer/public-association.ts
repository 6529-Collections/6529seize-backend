import type {
  LinkWavePeerDeviceRequest,
  LookupWavePeerDeviceRequest,
  WithdrawWavePeerDeviceRequest,
  ReadWavePeerCheckpointRequest
} from '@/api/generated/routes/operations';
import { ApiWavePeerConsentReceiptDisclosureVersionEnum } from '@/api/generated/models/ApiWavePeerConsentReceipt';
import { getAuthenticationContext } from '@/api/auth/auth';
import { Timer } from '@/time';
import { dbSupplier } from '@/sql-executor';
import { toApiDeviceGrant } from '../device-signing/device-signing.mappers';
import { Primary } from './primary';
import {
  clock,
  issue,
  link,
  redeem,
  retire,
  ticketOwner,
  type Membership
} from './model';
import { Denied, body, requireCheck, encode } from './terms';
import { disclosure } from './reference';
import {
  checkRequest,
  authenticate,
  readChallenge,
  type Direct
} from './policy';
export { varyPeerAuthorization } from './terms';

type AssociationRequest =
  | LinkWavePeerDeviceRequest
  | LookupWavePeerDeviceRequest
  | WithdrawWavePeerDeviceRequest;
type PeerRequest = AssociationRequest | ReadWavePeerCheckpointRequest;
function raw(req: PeerRequest) {
  requireCheck(
    req.method === 'POST' &&
      req.is('application/json') &&
      !Object.keys(req.query).length &&
      !req.get('content-encoding'),
    400
  );
  const data = (req as PeerRequest & { rawBody?: Buffer }).rawBody;
  requireCheck(
    Buffer.isBuffer(data) && data.length > 0 && data.length <= 2048,
    400
  );
  return data;
}
async function direct(req: PeerRequest): Promise<Direct> {
  requireCheck(/^Bearer [^\s]+$/i.test(req.headers.authorization ?? ''), 401);
  const auth = await getAuthenticationContext(req, Timer.getFromRequest(req));
  const session = auth.accessTokenSession;
  const address = auth.authenticatedWallet;
  const profileId = auth.authenticatedProfileId;
  requireCheck(
    session &&
      profileId &&
      address &&
      !auth.isAuthenticatedAsProxy() &&
      auth.getActingAsId() === profileId &&
      session.sessionId,
    401
  );
  const client = session.clientType;
  const binding = session.binding;
  requireCheck(
    (client === 'web' && binding === 'siwe') ||
      (client === 'desktop' &&
        (binding === 'structured' || binding === 'share')),
    403
  );
  return { address, profileId, sessionId: session.sessionId, client, binding };
}
type Snapshot = Awaited<ReturnType<Primary['locked']>>;
async function run<T>(
  req: PeerRequest,
  fn: (db: Primary, transaction: Snapshot) => Promise<T>,
  beforeLock?: (scope: Snapshot['scope'], now: number) => void
) {
  try {
    const result = await dbSupplier().executeNativeQueriesInTransaction(
      async (tx) => {
        const db = new Primary(tx);
        const transaction = await db.locked(
          req.get('host'),
          await db.now(),
          beforeLock
        );
        const { scope, state } = transaction;
        clock(state, scope, await db.now());
        const reply = await fn(db, transaction);
        requireCheck(!req.aborted && req.res && !req.res.destroyed, 503);
        clock(state, scope, await db.now());
        await db.save(state);
        return reply;
      }
    );
    return result;
  } catch (e) {
    throw e instanceof Denied ? e : new Denied(503);
  }
}
function receipt(
  key: Parameters<typeof encode>[0],
  m: Membership,
  created: number
) {
  return {
    ...encode(key),
    disclosure_version:
      ApiWavePeerConsentReceiptDisclosureVersionEnum.ScopedPostV1 as const,
    created_at_ms: created,
    not_before_ms: m.linked,
    ref: m.reference
  };
}
async function association(
  req: AssociationRequest,
  action: 'link' | 'lookup' | 'withdraw'
) {
  const { key, opening } = body(
    raw(req),
    action === 'link' ? disclosure : null
  );
  const owner = await direct(req);
  return run(req, async (db, { scope, state }) => {
    checkRequest(scope, owner, key);
    const sessionEnd = await db.session(scope, owner);
    const row = await db.grant(key.grantId, key.wallet);
    const identity = encode(key);
    if (action === 'withdraw') {
      await db.tombstone(scope, key.grantId);
      retire(state, new Set([key.grantId]));
      return { identity, link: null, status: null };
    }
    await db.refresh(scope, state);
    await db.validWave(scope, state, owner);
    const now = await db.now();
    clock(state, scope, now);
    requireCheck(now < sessionEnd, 401);
    if (action === 'link') {
      requireCheck(opening && !(await db.tombstoned(scope, key.grantId)), 409);
      const member = link(
        scope,
        state,
        owner,
        key,
        row,
        opening,
        now,
        sessionEnd
      );
      return {
        identity,
        link: receipt(key, member, Number(row.created_at)),
        status: null
      };
    }
    const current = state.members.find(
      (m) =>
        m.grantId === key.grantId &&
        m.owner.sessionId === owner.sessionId &&
        m.owner.profileId === owner.profileId &&
        m.expires > now
    );
    const fields = current
      ? receipt(key, current, Number(row.created_at))
      : {
          ...identity,
          disclosure_version: null,
          created_at_ms: null,
          not_before_ms: null,
          ref: null
        };
    return {
      identity,
      link: null,
      status: { ...fields, active: !!current, grant: toApiDeviceGrant(row) }
    };
  });
}
export async function linkWavePeerDevice(req: LinkWavePeerDeviceRequest) {
  const result = await association(req, 'link');
  requireCheck(result.link, 503);
  return result.link;
}
export async function lookupWavePeerDevice(req: LookupWavePeerDeviceRequest) {
  const result = await association(req, 'lookup');
  requireCheck(result.status, 503);
  return result.status;
}
export async function withdrawWavePeerDevice(
  req: WithdrawWavePeerDeviceRequest
) {
  return (await association(req, 'withdraw')).identity;
}
function checkEnvelope(req: ReadWavePeerCheckpointRequest) {
  const data = raw(req);
  const v = req.body;
  requireCheck(v && typeof v === 'object' && Object.keys(v).length === 2, 400);
  const wire = data.toString('utf8');
  requireCheck(wire === JSON.stringify(v), 400);
  return { ...v };
}
export async function readWavePeerCheckpoint(
  req: ReadWavePeerCheckpointRequest
) {
  const b = checkEnvelope(req);
  const isService = 'payload' in b;
  const owner = isService ? null : await direct(req);
  if (isService)
    requireCheck(
      !req.headers.authorization && !req.get('origin') && !req.get('cookie'),
      403
    );
  return run(
    req,
    async (db, { scope, state }) => {
      const service = owner ? null : authenticate(scope, b, await db.now());
      await db.refresh(scope, state);
      if (service?.purpose === 'veto') {
        await db.validWave(scope, state);
        const now = await db.now();
        authenticate(scope, b, now);
        clock(state, scope, now);
        requireCheck(
          state.spent.length < 2048 &&
            !state.spent.some((s) => s.nonce === service.nonce),
          409
        );
        state.spent.push({ nonce: service.nonce, until: now + 12000 });
        return { generation: state.generation };
      }
      const viewer = owner ?? ticketOwner(state, service!.ticket);
      const sessionEnd = await db.session(scope, viewer);
      await db.validWave(scope, state, viewer);
      const now = await db.now();
      clock(state, scope, now);
      requireCheck(now < sessionEnd, 401);
      if (service) {
        authenticate(scope, b, now);
        return redeem(scope, state, service, now, sessionEnd);
      }
      const request = readChallenge(b);
      return issue(
        scope,
        state,
        viewer,
        request.challenge,
        request.purpose,
        now
      );
    },
    isService
      ? (scope, now) => {
          authenticate(scope, b, now);
        }
      : undefined
  );
}
