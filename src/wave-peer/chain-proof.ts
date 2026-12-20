import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  ChainGatewayClient,
  identityReadsGatewayConfigFromEnv
} from '@/chain-gateway/chain-gateway.client';
import type {
  ChainIdentity,
  ChainReadStamp,
  ChainStatus
} from '@/chain-gateway/chain-gateway.types';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';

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

const ZERO = '0x' + '0'.repeat(64);
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const BATCH = 36; // Leave room in the gateway's 2 KiB query for network and height.
const MAX_MS = 1750;
const client = new ChainGatewayClient(() => {
  const config = identityReadsGatewayConfigFromEnv();
  return {
    ...config,
    timeoutMs: Math.min(550, config.timeoutMs),
    retries: 0,
    cacheEntries: 8
  };
});

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Peer chain proof unavailable');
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
  check(typeof waveUuid === 'string' && UUID.test(waveUuid));
  check(word(waveChainId) && word(creatorPrincipalId));
  check(Array.isArray(actors) && actors.length <= 129);
  const owners = new Map<string, Actor>();
  const profiles = new Map<string, string>();
  const principals = new Map<string, string>();
  for (const a of actors) {
    const { wallet: address, profileId, principalId }: Actor = a;
    check(wallet(address) && word(principalId));
    check(typeof profileId === 'string' && UUID.test(profileId));
    const old = owners.get(address);
    check(
      !old || (old.profileId === profileId && old.principalId === principalId)
    );
    check((profiles.get(profileId) ?? principalId) === principalId);
    check((principals.get(principalId) ?? profileId) === profileId);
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
  check(s.api === '1' && s.ready === true && s.notReady == null);
  check(!('frozen' in s) && !('snapshot' in s));
  check(typeof s.node === 'string' && s.node.length > 0);
  // /v1/status reports the active rule for the head's next slot.
  check((rule === 18 || rule === 19) && h && f);
  check(h.at === 'head' && f.at === 'finalized' && h.height >= f.height);
  for (const r of [h, f]) {
    check(r.network === network && word(r.root) && nat(r.slot));
    check(nat(r.height) && r.height > 0 && nat(r.time) && r.time > 0);
    check(r.headHeight === h.height && r.finalizedHeight === f.height);
  }
  check(
    h.height === f.height
      ? h.root === f.root && h.slot === f.slot && h.time === f.time
      : h.slot > f.slot && h.time > f.time
  );
  const age = Date.now() - h.time;
  check(age >= 0 && age < 60_000);
  if (floor) {
    check(f.network === floor.network && f.height >= floor.height);
    check(
      f.height === floor.height
        ? matches(f, floor)
        : f.slot > floor.slot && f.time > floor.time
    );
  }
  return { head: h, finalized: f, rule };
}

async function current(network: string, signal: AbortSignal): Promise<Pair> {
  const [status, pin] = await Promise.all([
    client.getStatus(),
    client.getHead(true)
  ]);
  check(!signal.aborted);
  const p = paired(status, network);
  check(
    pin.ready &&
      pin.network === network &&
      pin.headHeight === p.head.height &&
      pin.nodeFinalizedHeight === p.finalized.height &&
      pin.finalizedHeight === p.finalized.height &&
      pin.finalizedTime === p.finalized.time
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
  check(result && result.next === null && stamped(result.read, stamp));
  return result.data;
}

// The public case of api_mode/waves.rs rights: only active PERSON principals,
// open chat, and both non-admin GroupRefs absent. No admin privilege is used.
async function identities(at: ChainReadStamp, actors: readonly Actor[]) {
  type Rows = Record<string, ChainIdentity | null>;
  const wallets = actors.map((a) => a.wallet).join(',');
  const rows = await read<Rows>(at, '/v1/identities/by-wallets', { wallets });
  check(
    rows && !Array.isArray(rows) && Object.keys(rows).length === actors.length
  );
  for (const a of actors) {
    check(Object.prototype.hasOwnProperty.call(rows, a.wallet));
    const r = rows[a.wallet];
    check(r && r.principalId === a.principalId && r.kind === 'person');
    check(r.status === 'active' && r.mergedInto === null);
    // Native identities have no legacy UUID. Both kinds require the caller's
    // unique current SQL mapping from site profile to this exact principal.
    check(r.legacyId === null || r.legacyId === a.profileId);
    check(
      Array.isArray(r.wallets) &&
        r.wallets.every(wallet) &&
        r.wallets.indexOf(a.wallet) >= 0
    );
    check(new Set(r.wallets).size === r.wallets.length);
  }
}

async function policy(at: ChainReadStamp, input: PeerChainInput) {
  const p = await read<Wave>(at, '/v1/waves/' + input.waveChainId, {});
  check(
    p.waveId === input.waveChainId && p.controller === input.creatorPrincipalId
  );
  check(
    p.origin === 'legacy' && p.legacyId === input.waveUuid && p.type === 'chat'
  );
  check(p.status === 'open' && p.membersOnly === false);
  for (const g of [p.readGroup, p.postGroup]) {
    check(g.groupId === ZERO && g.version === 0);
  }
  check(
    (word(p.adminGroup.groupId) || p.adminGroup.groupId === ZERO) &&
      nat(p.adminGroup.version)
  );
  check(p.adminGroup.groupId !== ZERO || p.adminGroup.version === 0);
  check(nat(p.policyVersion) && p.policyVersion > 0 && word(p.policyHash));
  check(
    typeof p.metadataCid === 'string' &&
      /^0x(?:[a-f0-9]{2})*$/.test(p.metadataCid)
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
  // The gateway bounds each fetch. A network change can trigger an extra
  // status read even without retries. Bound the whole proof as well, so the
  // caller can roll back without waiting for that fetch to finish.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, MAX_MS);
  });
  try {
    return await Promise.race([prove(input, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function prove(
  input: PeerChainInput,
  signal: AbortSignal
): Promise<string | null> {
  try {
    const wall = Date.now();
    const start = performance.now();
    const network = expectedChainNetwork();
    check(word(network));
    const chosen = selected(input);
    const p = await current(network, signal);
    const [finalized, head] = await Promise.all([
      snapshot(p.finalized, chosen),
      snapshot(p.head, chosen)
    ]);
    check(!signal.aborted && finalized === head);
    const end = await current(network, signal);
    check(
      end.rule === p.rule &&
        matches(end.finalized, p.finalized) &&
        matches(end.head, p.head)
    );
    check(
      expectedChainNetwork() === network &&
        floor &&
        matches(end.finalized, floor)
    );
    const now = Date.now();
    check(now >= end.head.time && now - end.head.time < 60_000);
    const age = now - wall;
    const elapsed = performance.now() - start;
    check(age >= 0 && age < MAX_MS && elapsed >= 0 && elapsed < MAX_MS);
    const payload = JSON.stringify([
      'site.public-wave.chain.1',
      network,
      p.rule,
      finalized
    ]);
    return '0x' + createHash('sha256').update(payload).digest('hex');
  } catch {
    return null;
  }
}
