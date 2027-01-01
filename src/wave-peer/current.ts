import { createHash } from 'node:crypto';
import {
  CHAIN_WAVES_TABLE,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  WAVES_TABLE
} from '@/constants';
import { identityMirrorReadySql } from '@/chain-ids/chain-id.gates';
import type { DbQueryOptions } from '@/db-query.options';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import { dbSupplier } from '@/sql-executor';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import {
  expectedChainNetwork,
  CHAIN_INDEX_STATE_ROW,
  CHAIN_INDEX_STATE_TABLE_NAME,
  IMPORTED_ORIGIN
} from '@/waves-chain-index/waves-chain-mapping';
import { chainIdOf } from '@/waves-chain-mirror/waves-chain-mirror.ids';
import { provePeerChain } from './chain-proof';

type Target = Readonly<{ waveUuid: string; creator: string; name: string }>;
type Account = Readonly<{ address: string; profileId: string }>;
export type PeerAuthority = Readonly<{
  /** The authority for this Wave and its actors, or null when unproved. */
  authority: string | null;
  /**
   * No authority, only because the chain proof could not finish: the gateway
   * was slow or the chain moved while it read. Asking again can pass. False
   * when local records or the chain refuse it.
   */
  retryable: boolean;
}>;
const refused: PeerAuthority = { authority: null, retryable: false };

export function peerAuthorityStatus() {
  return {
    identityOnChain: isIdentityOnChain(),
    wavesSwitchedOn: isWavesSwitchedOn(),
    networkConfigured: !!expectedChainNetwork(),
    gatewayConfigured: !!process.env.CHAIN_GATEWAY_URL?.trim()
  };
}

function uniquePrincipals(
  rows: readonly { profile_id: string; principal_id: string }[],
  expected: ReadonlySet<string>
) {
  const map = new Map<string, string>();
  const principals = new Set<string>();
  for (const row of rows) {
    const id = chainIdOf(row.principal_id);
    if (
      !id ||
      !expected.has(row.profile_id) ||
      map.has(row.profile_id) ||
      principals.has(id)
    )
      return null;
    map.set(row.profile_id, id);
    principals.add(id);
  }
  return map.size === expected.size ? map : null;
}

// Called with the writer transaction that serializes consent. SQL locates
// the imported records. Only matching live and finalized reads prove access.
export async function peerAuthority(
  target: Target,
  accounts: readonly Account[],
  options: DbQueryOptions
): Promise<string | null> {
  return (await readPeerAuthority(target, accounts, options)).authority;
}

// peerAuthority, with whether a missing authority is worth asking again for.
export async function readPeerAuthority(
  target: Target,
  accounts: readonly Account[],
  options: DbQueryOptions
): Promise<PeerAuthority> {
  const network = expectedChainNetwork();
  if (
    !network ||
    !isIdentityOnChain() ||
    !isWavesSwitchedOn() ||
    accounts.length > 129
  )
    return refused;
  const db = dbSupplier();
  const waves = await db.execute<{ wave_id: string }>(
    `select c.wave_id from ${CHAIN_WAVES_TABLE} c
    join ${legacyGetView(WAVES_TABLE)} w on w.id=:waveUuid
    join ${CHAIN_INDEX_STATE_TABLE_NAME} x on x.name=:stateName
    where c.legacy_id=:waveUuid and c.origin=:origin
     and lower(trim(x.network))=:network and x.last_full_at is not null
     and w.created_by=:creator and binary w.name=:name and w.type='CHAT'
     and w.parent_wave_id is null and w.visibility_group_id is null
     and w.chat_group_id is null and w.participation_group_id is null
     and w.chat_enabled=1 and w.chat_links_disabled=0
     and coalesce(w.chat_slow_mode_cooldown_ms,0)=0 and coalesce(w.is_direct_message,0)=0
    limit 2 for share`,
    {
      waveUuid: target.waveUuid,
      creator: target.creator,
      name: target.name,
      stateName: CHAIN_INDEX_STATE_ROW,
      origin: IMPORTED_ORIGIN,
      network
    },
    options
  );
  const waveChainId = waves.length === 1 ? chainIdOf(waves[0]?.wave_id) : null;
  if (!waveChainId) return refused;
  const profiles = new Set([
    target.creator,
    ...accounts.map((a) => a.profileId)
  ]);
  const rows = await db.execute<{ profile_id: string; principal_id: string }>(
    `select profile_id,principal_id from ${IDENTITY_CHAIN_PRINCIPALS_TABLE}
     where profile_id in (:ids) and ${identityMirrorReadySql()} for share`,
    { ids: Array.from(profiles), identityNetwork: network },
    options
  );
  const ids = uniquePrincipals(rows, profiles);
  const creatorPrincipalId = ids?.get(target.creator);
  if (!ids || !creatorPrincipalId) return refused;
  const byWallet = new Map<string, string>();
  for (const a of accounts) {
    const seen = byWallet.get(a.address);
    if (seen && seen !== a.profileId) return refused;
    byWallet.set(a.address, a.profileId);
  }
  const actors = Array.from(byWallet, ([wallet, profileId]) => ({
    wallet,
    profileId,
    principalId: ids.get(profileId)!
  }));
  const { proof, retryable } = await provePeerChain({
    waveUuid: target.waveUuid,
    waveChainId,
    creatorPrincipalId,
    actors
  });
  if (!proof) return { authority: null, retryable };
  if (!/^0x[0-9a-f]{64}$/.test(proof)) return refused;
  // A change to the controller, policy, network or identity source requires
  // retirement and a new assignment. Viewer changes do not rotate this pin.
  return {
    authority:
      '0x' +
      createHash('sha256')
        .update(
          JSON.stringify([network, waveChainId, creatorPrincipalId, proof])
        )
        .digest('hex'),
    retryable: false
  };
}
