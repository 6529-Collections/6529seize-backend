import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  ChainGatewayClient,
  ChainGatewayError,
  identityReadsGatewayConfigFromEnv
} from '@/chain-gateway/chain-gateway.client';
import type {
  ChainIdentity,
  ChainReadStamp,
  ChainStatus
} from '@/chain-gateway/chain-gateway.types';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';
import { Logger } from '@/logging';
import { captureMessageAtMostEvery } from '@/sentry.context';

type Actor = Readonly<{
  wallet: string;
  profileId: string;
  principalId: string;
}>;
export type PeerChainInput = Readonly<{
  waveUuid: string;
  waveChainId: string;
  creatorPrincipalId: string;
  actors: readonly Actor[];
}>;
type Wave = {
  waveId: string;
  origin: string;
  legacyId: string;
  controller: string;
  type: string;
  status: string;
  membersOnly: boolean;
  readGroup: Group;
  postGroup: Group;
  adminGroup: Group;
  policyVersion: number;
  policyHash: string;
  metadataCid: string;
};
type Group = { groupId: string; version: number };
type Pair = { head: ChainReadStamp; finalized: ChainReadStamp; rule: number };

/**
 * Why a proof attempt failed. The retryable ones describe the gateway or the
 * chain moving or stalling while the proof read it: a later request can pass.
 * The first three can clear within one request, so they are asked again at
 * once. The rest are the chain's own answer, or this API's setup, and repeat.
 */
const ASK_AGAIN_NOW = [
  'gateway', // a read timed out or failed, got a 429 or 5xx, or met a lagging node
  'not_ready', // the answering node is behind or its driver stalled
  'moved' // a block landed between reads, or two nodes answered differently
] as const;
const RETRYABLE_FAILURES = [
  ...ASK_AGAIN_NOW,
  'stale', // the head is a minute old or more
  'unsettled', // head and finalized governance differ: a change is finalizing
  'slow', // the attempt ran past its budget
  'deadline' // the overall deadline released the caller
] as const;
export type PeerChainFailure =
  | (typeof RETRYABLE_FAILURES)[number]
  | 'config' // no network expected, or it changed during the proof
  | 'input' // the caller's Wave or actors are malformed
  | 'status' // the node's status or read stamp is malformed or not live
  | 'rule' // a production rule this code does not know
  | 'missing' // the gateway has no such record
  | 'identity' // an actor is not an active person principal with this wallet
  | 'policy' // the Wave is not an open public chat of this controller
  | 'error'; // anything else thrown
const retryable: ReadonlySet<PeerChainFailure> = new Set(RETRYABLE_FAILURES);
const askAgainNow: ReadonlySet<PeerChainFailure> = new Set(ASK_AGAIN_NOW);

/** What one proof found, after at most ATTEMPTS attempts. */
export type PeerChainProof = Readonly<{
  /** The governance commitment, or null when no attempt proved it. */
  proof: string | null;
  /** Why each failed attempt failed, in order. */
  failures: readonly PeerChainFailure[];
  /** No proof, and the last failure can pass when asked again. */
  retryable: boolean;
}>;

const ZERO = '0x' + '0'.repeat(64);
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const BATCH = 36; // Leave room in the gateway's 2 KiB query for network and height.
const MAX_MS = 1750;
// One retry for a failure that can clear at once, inside the same deadline.
const ATTEMPTS = 2;
// Retryable failures answer with a designed 503 that Sentry does not record.
// When they run on in this container with no proof in between, for at least
// this many proofs over at least this long, Sentry gets one warning per
// interval: a halted chain or a gateway outage, not a passing block.
const OUTAGE_PROOFS = 3;
const OUTAGE_MS = 60_000;
const OUTAGE_SIGNAL_EVERY_MS = 10 * 60_000;
// A longer gap between two retryable failures starts a new count: blips an
// hour apart are not one outage.
const OUTAGE_GAP_MS = 2 * OUTAGE_MS;
// Per container: a Lambda container serves one request at a time, so this
// needs no locking. Across containers, the API's 5xx response hook
// (operationalResponse) already reports each of these 503s to monitoring.
let outage: { since: number; last: number; proofs: number } | null = null;
const logger = Logger.get('WAVE_PEER_CHAIN_PROOF');
const client = new ChainGatewayClient(() => {
  const config = identityReadsGatewayConfigFromEnv();
  return {
    ...config,
    timeoutMs: Math.min(550, config.timeoutMs),
    retries: 0,
    cacheEntries: 8
  };
});

class ProofFailure extends Error {
  constructor(readonly reason: PeerChainFailure) {
    super('Peer chain proof unavailable: ' + reason);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'ProofFailure';
  }
}
function check(ok: unknown, reason: PeerChainFailure): asserts ok {
  if (!ok) throw new ProofFailure(reason);
}
function transientGatewayError(error: ChainGatewayError): boolean {
  return (
    error.code === 'timeout' ||
    error.code === 'network' ||
    // The pinned height was answered by a node that has not finalized it.
    error.code === 'height_gone' ||
    error.status === 429 ||
    (error.status !== null && error.status >= 500)
  );
}
function failureOf(error: unknown): PeerChainFailure {
  if (error instanceof ProofFailure) return error.reason;
  if (error instanceof ChainGatewayError && transientGatewayError(error))
    return 'gateway';
  return 'error';
}
function word(id: unknown): id is string {
  return typeof id === 'string' && /^0x[0-9a-f]{64}$/.test(id) && id !== ZERO;
}
function wallet(id: unknown): id is string {
  return (
    typeof id === 'string' && /^0x[0-9a-f]{40}$/.test(id) && !/^0x0+$/.test(id)
  );
}
function nat(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

function selected(input: PeerChainInput): PeerChainInput {
  const { waveUuid, waveChainId, creatorPrincipalId, actors } = input;
  check(typeof waveUuid === 'string' && UUID.test(waveUuid), 'input');
  check(word(waveChainId) && word(creatorPrincipalId), 'input');
  check(Array.isArray(actors) && actors.length <= 129, 'input');
  const owners = new Map<string, Actor>();
  const profiles = new Map<string, string>();
  const principals = new Map<string, string>();
  for (const a of actors) {
    const { wallet: address, profileId, principalId }: Actor = a;
    check(wallet(address) && word(principalId), 'input');
    check(typeof profileId === 'string' && UUID.test(profileId), 'input');
    const old = owners.get(address);
    check(
      !old || (old.profileId === profileId && old.principalId === principalId),
      'input'
    );
    check((profiles.get(profileId) ?? principalId) === principalId, 'input');
    check((principals.get(principalId) ?? profileId) === profileId, 'input');
    profiles.set(profileId, principalId);
    principals.set(principalId, profileId);
    owners.set(address, { wallet: address, profileId, principalId });
  }
  return {
    waveUuid,
    waveChainId,
    creatorPrincipalId,
    actors: Array.from(owners.values())
  };
}

function matches(a: ChainReadStamp, b: ChainReadStamp) {
  return (
    a.at === b.at &&
    a.network === b.network &&
    a.height === b.height &&
    a.slot === b.slot &&
    a.time === b.time &&
    a.root === b.root
  );
}

// A cached answer pinned to F may carry an earlier head height. The pinned
// block itself must coincide exactly. Head answers are never served from F.
function stamped(a: ChainReadStamp, b: ChainReadStamp) {
  return (
    matches(a, b) &&
    a.finalizedHeight === b.finalizedHeight &&
    nat(a.headHeight) &&
    a.headHeight >= a.finalizedHeight &&
    (a.at === 'head'
      ? a.headHeight === b.headHeight
      : a.headHeight <= b.headHeight)
  );
}

let floor: ChainReadStamp | undefined;
function paired(s: ChainStatus, network: string): Pair {
  const { head: h, finalized: f, ruleVersion: rule } = s;
  check(s.api === '1', 'status');
  check(s.ready === true && s.notReady == null, 'not_ready');
  check(!('frozen' in s) && !('snapshot' in s), 'status');
  check(typeof s.node === 'string' && s.node.length > 0, 'status');
  // /v1/status reports the active rule for the head's next slot.
  check(rule === 18 || rule === 19, 'rule');
  check(h && f, 'status');
  check(
    h.at === 'head' && f.at === 'finalized' && h.height >= f.height,
    'status'
  );
  for (const r of [h, f]) {
    check(r.network === network && word(r.root) && nat(r.slot), 'status');
    check(nat(r.height) && r.height > 0 && nat(r.time) && r.time > 0, 'status');
    check(
      r.headHeight === h.height && r.finalizedHeight === f.height,
      'status'
    );
  }
  check(
    h.height === f.height
      ? h.root === f.root && h.slot === f.slot && h.time === f.time
      : h.slot > f.slot && h.time > f.time,
    'status'
  );
  const age = Date.now() - h.time;
  check(age >= 0 && age < 60_000, 'stale');
  if (floor) {
    check(f.network === floor.network && f.height >= floor.height, 'moved');
    check(
      f.height === floor.height
        ? matches(f, floor)
        : f.slot > floor.slot && f.time > floor.time,
      'moved'
    );
  }
  return { head: h, finalized: f, rule };
}

async function current(network: string, signal: AbortSignal): Promise<Pair> {
  const [status, pin] = await Promise.all([
    client.getStatus(),
    client.getHead(true)
  ]);
  check(!signal.aborted, 'deadline');
  const p = paired(status, network);
  check(pin.ready, 'not_ready');
  check(
    pin.network === network &&
      pin.headHeight === p.head.height &&
      pin.nodeFinalizedHeight === p.finalized.height &&
      pin.finalizedHeight === p.finalized.height &&
      pin.finalizedTime === p.finalized.time,
    'moved'
  );
  floor = { ...p.finalized };
  return p;
}

async function read<T>(
  stamp: ChainReadStamp,
  path: string,
  query: Record<string, string>
) {
  const network = stamp.network;
  const result = await client.read<T>(
    path,
    query,
    stamp.at === 'head'
      ? { at: 'head', network }
      : { height: stamp.height, network }
  );
  check(result, 'missing');
  check(result.next === null, 'status');
  check(stamped(result.read, stamp), 'moved');
  return result.data;
}

// The public case of api_mode/waves.rs rights: only active PERSON principals,
// open chat, and both non-admin GroupRefs absent. No admin privilege is used.
async function identities(at: ChainReadStamp, actors: readonly Actor[]) {
  type Rows = Record<string, ChainIdentity | null>;
  const wallets = actors.map((a) => a.wallet).join(',');
  const rows = await read<Rows>(at, '/v1/identities/by-wallets', { wallets });
  check(
    rows && !Array.isArray(rows) && Object.keys(rows).length === actors.length,
    'identity'
  );
  for (const a of actors) {
    check(Object.prototype.hasOwnProperty.call(rows, a.wallet), 'identity');
    const r = rows[a.wallet];
    check(
      r && r.principalId === a.principalId && r.kind === 'person',
      'identity'
    );
    check(r.status === 'active' && r.mergedInto === null, 'identity');
    // Native identities have no legacy UUID. Both kinds require the caller's
    // unique current SQL mapping from site profile to this exact principal.
    check(r.legacyId === null || r.legacyId === a.profileId, 'identity');
    check(
      Array.isArray(r.wallets) &&
        r.wallets.every(wallet) &&
        r.wallets.indexOf(a.wallet) >= 0,
      'identity'
    );
    check(new Set(r.wallets).size === r.wallets.length, 'identity');
  }
}

async function policy(at: ChainReadStamp, input: PeerChainInput) {
  const p = await read<Wave>(at, '/v1/waves/' + input.waveChainId, {});
  check(
    p.waveId === input.waveChainId && p.controller === input.creatorPrincipalId,
    'policy'
  );
  check(
    p.origin === 'legacy' && p.legacyId === input.waveUuid && p.type === 'chat',
    'policy'
  );
  check(p.status === 'open' && p.membersOnly === false, 'policy');
  for (const g of [p.readGroup, p.postGroup]) {
    check(g.groupId === ZERO && g.version === 0, 'policy');
  }
  check(
    (word(p.adminGroup.groupId) || p.adminGroup.groupId === ZERO) &&
      nat(p.adminGroup.version),
    'policy'
  );
  check(p.adminGroup.groupId !== ZERO || p.adminGroup.version === 0, 'policy');
  check(
    nat(p.policyVersion) && p.policyVersion > 0 && word(p.policyHash),
    'policy'
  );
  check(
    typeof p.metadataCid === 'string' &&
      /^0x(?:[a-f0-9]{2})*$/.test(p.metadataCid),
    'policy'
  );
  return JSON.stringify([
    p.waveId,
    p.legacyId,
    p.controller,
    p.origin,
    p.type,
    p.status,
    p.readGroup.groupId,
    p.readGroup.version,
    p.postGroup.groupId,
    p.postGroup.version,
    p.adminGroup.groupId,
    p.adminGroup.version,
    p.policyVersion,
    p.policyHash,
    p.metadataCid
  ]);
}

async function snapshot(at: ChainReadStamp, input: PeerChainInput) {
  const batches: Promise<void>[] = [];
  for (let i = 0; i < input.actors.length; i += BATCH) {
    batches.push(identities(at, input.actors.slice(i, i + BATCH)));
  }
  const [binding] = await Promise.all([
    policy(at, input),
    Promise.all(batches)
  ]);
  return binding;
}

// Only a governance commitment leaves this module. Each call independently
// verifies every actor. The transaction owner retains the original commitment
// and checks opt-in, moderation, session, assignment and device separately.
export async function verifyPeerChain(
  input: PeerChainInput
): Promise<string | null> {
  return (await provePeerChain(input)).proof;
}

// The same proof, with why it failed. A retryable failure is asked once more:
// a fresh attempt reads everything again, so it proves exactly what one
// attempt proves. Both attempts share one deadline.
export async function provePeerChain(
  input: PeerChainInput
): Promise<PeerChainProof> {
  // The gateway bounds each fetch. A network change can trigger an extra
  // status read even without retries. Bound the whole proof as well, so the
  // caller can roll back without waiting for that fetch to finish.
  const start = performance.now();
  const failures: PeerChainFailure[] = [];
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<PeerChainProof>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        proof: null,
        failures: [...failures, 'deadline'],
        retryable: true
      });
    }, MAX_MS);
  });
  try {
    const result = await Promise.race([
      attempts(input, controller.signal, failures),
      deadline
    ]);
    report(result, performance.now() - start);
    track(result, Date.now());
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function attempts(
  input: PeerChainInput,
  signal: AbortSignal,
  failures: PeerChainFailure[]
): Promise<PeerChainProof> {
  for (let attempt = 1; ; attempt++) {
    try {
      const proof = await prove(input, signal);
      return { proof, failures: [...failures], retryable: false };
    } catch (error) {
      const failure = failureOf(error);
      failures.push(failure);
      if (!askAgainNow.has(failure) || attempt >= ATTEMPTS || signal.aborted) {
        const later = retryable.has(failure);
        return { proof: null, failures: [...failures], retryable: later };
      }
    }
  }
}

// One line per proof that needed a retry or failed: which checks failed, so
// the next 503 names its cause. A proof that passed at once logs nothing.
function report(result: PeerChainProof, elapsedMs: number) {
  if (!result.failures.length) return;
  const line = `[PEER_CHAIN_PROOF] ${JSON.stringify({
    proved: result.proof !== null,
    failures: result.failures,
    retryable: result.retryable,
    ms: Math.round(elapsedMs)
  })}`;
  if (result.proof === null) logger.warn(line);
  else logger.info(line);
}

// Only a proof ends an outage. A refusal, for this Wave or another, neither
// starts nor ends one.
function track(result: PeerChainProof, now: number) {
  if (result.proof !== null) {
    outage = null;
    return;
  }
  if (!result.retryable) return;
  outage =
    outage && now - outage.last <= OUTAGE_GAP_MS
      ? { since: outage.since, last: now, proofs: outage.proofs + 1 }
      : { since: now, last: now, proofs: 1 };
  if (outage.proofs < OUTAGE_PROOFS || now - outage.since < OUTAGE_MS) return;
  captureMessageAtMostEvery(
    'wave-peer-chain-proof-outage',
    OUTAGE_SIGNAL_EVERY_MS,
    'Wave peer chain proof unavailable for over a minute',
    {
      failure: result.failures[result.failures.length - 1] ?? 'unknown',
      proofs: String(outage.proofs)
    },
    now
  );
}

async function prove(
  input: PeerChainInput,
  signal: AbortSignal
): Promise<string> {
  const wall = Date.now();
  const start = performance.now();
  const network = expectedChainNetwork();
  check(word(network), 'config');
  const chosen = selected(input);
  const p = await current(network, signal);
  const [finalized, head] = await Promise.all([
    snapshot(p.finalized, chosen),
    snapshot(p.head, chosen)
  ]);
  check(!signal.aborted, 'deadline');
  check(finalized === head, 'unsettled');
  const end = await current(network, signal);
  check(
    end.rule === p.rule &&
      matches(end.finalized, p.finalized) &&
      matches(end.head, p.head),
    'moved'
  );
  check(expectedChainNetwork() === network, 'config');
  check(floor && matches(end.finalized, floor), 'moved');
  const now = Date.now();
  check(now >= end.head.time && now - end.head.time < 60_000, 'stale');
  const age = now - wall;
  const elapsed = performance.now() - start;
  check(age >= 0 && age < MAX_MS && elapsed >= 0 && elapsed < MAX_MS, 'slow');
  const payload = JSON.stringify([
    'site.public-wave.chain.1',
    network,
    p.rule,
    finalized
  ]);
  return '0x' + createHash('sha256').update(payload).digest('hex');
}
