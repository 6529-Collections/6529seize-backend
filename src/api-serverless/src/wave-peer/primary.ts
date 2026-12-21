import {
  ADDRESS_CONSOLIDATION_KEY,
  IDENTITIES_TABLE,
  DEVICE_GRANTS_TABLE,
  WALLET_AUTH_SESSIONS_TABLE,
  WAVES_TABLE
} from '@/constants';
import { readPeerAuthority } from '@/wave-peer/current';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import { dbSupplier } from '@/sql-executor';
import { DbPoolName, type DbQueryOptions } from '@/db-query.options';
import { identityReadsFromChain } from '@/identity-chain-mirror/chain-identity-reads';
import type { DeviceGrantEntity } from '@/entities/IDeviceGrant';
import { checkScope, hash, role, type Direct, type Scope } from './policy';
import { clock, retire, type Ledger } from './model';
import { ChainProofUnavailable, natural, requireCheck, word } from './terms';

type Tx = NonNullable<DbQueryOptions['wrappedConnection']>;
type Row = { contents: string };
type SessionEnd = { end_ms: number | string };
type Live = {
  id: string;
  address: string;
  profile_id: string;
  device_key: string;
  session_id: string;
  end_ms: number | string;
  expires_at: string | number;
};
export class Primary {
  private readonly db = dbSupplier();
  private readonly options;
  constructor(tx: Tx) {
    this.options = { wrappedConnection: tx, forcePool: DbPoolName.WRITE };
  }
  async now() {
    const row = await this.db.oneOrNull<{ ms: string | number }>(
      'select floor(unix_timestamp(current_timestamp(3))*1000) as ms',
      {},
      this.options
    );
    const ms = Number(row?.ms);
    requireCheck(natural(ms), 503);
    return ms;
  }

  async locked(
    host: string | undefined,
    now: number,
    beforeLock?: (scope: Scope, now: number) => void
  ) {
    const config = await this.db.oneOrNull<Row>(
      "select contents from wave_peer_gate where kind='scope' and entry_id='active' for share",
      {},
      this.options
    );
    requireCheck(config);
    const scope: Scope = JSON.parse(config.contents);
    checkScope(scope, host, process.env.AWS_REGION, now);
    beforeLock?.(scope, now);
    const row = await this.db.oneOrNull<Row>(
      "select contents from wave_peer_gate where kind='ledger' and entry_id=:epochId for update",
      { epochId: scope.epochId },
      this.options
    );
    requireCheck(row);
    const state: Ledger = JSON.parse(row.contents);
    return { scope, state };
  }
  async save(state: Ledger) {
    const contents = JSON.stringify(state);
    requireCheck(contents.length < 1024 * 1024, 503);
    await this.db.execute(
      "update wave_peer_gate set contents=:contents where kind='ledger' and entry_id=:epochId",
      { contents, epochId: state.epochId },
      this.options
    );
  }
  async validWave(s: Scope, state: Ledger, viewer?: Direct) {
    if (!s.pair) {
      requireCheck(s.authority && word(s.authority), 503);
      const actors = state.members.map((m) => m.owner);
      if (viewer) actors.push(viewer);
      const { authority, retryable } = await readPeerAuthority(
        s,
        actors,
        this.options
      );
      if (authority === null && retryable) throw new ChainProofUnavailable();
      requireCheck(authority === s.authority, 503);
      const now = await this.now();
      clock(state, s, now);
      requireCheck(
        state.members.every((m) => m.expires > now),
        409
      );
      return;
    }
    requireCheck(!identityReadsFromChain(), 503);
    const row = await this.db.oneOrNull<{ id: string }>(
      `select id from ${legacyGetView(WAVES_TABLE)} where id=:id and created_by=:creator and binary name=:name
      and type='CHAT' and parent_wave_id is null and visibility_group_id is null
      and chat_group_id is null and participation_group_id is null and chat_enabled=1
      and coalesce(is_direct_message,0)=0 for share`,
      { id: s.waveUuid, name: s.name, creator: s.creator },
      this.options
    );
    requireCheck(row?.id === s.waveUuid);
    if (s.pair) for (const actor of s.pair) await this.profile(actor);
  }
  async profile(v: Pick<Direct, 'profileId' | 'address'>) {
    const rows = await this.db.execute<{ profile_id: string }>(
      `select i.profile_id from ${IDENTITIES_TABLE} i
     join ${ADDRESS_CONSOLIDATION_KEY} a on a.consolidation_key=i.consolidation_key
     where a.address=:address limit 2 for share`,
      { address: v.address },
      this.options
    );
    requireCheck(rows.length === 1 && rows[0]?.profile_id === v.profileId, 403);
  }
  async session(scope: Scope, v: Direct) {
    role(scope, v);
    const row = await this.db.oneOrNull<SessionEnd>(
      `select timestampdiff(microsecond,'1970-01-01',expires_at) div 1000 as end_ms from ${WALLET_AUTH_SESSIONS_TABLE}
      where id=:sessionId and address=:address and client_type=:client and signature_format=:binding
      and (role is null or role=:profileId) and revoked_at is null and expires_at>utc_timestamp(3)
      and (:client='web' or refresh_token_hash is not null) for share`,
      { ...v },
      this.options
    );
    requireCheck(row && natural(Number(row.end_ms)), 401);
    requireCheck((await this.now()) < Number(row.end_ms), 401);
    await this.profile(v);
    return Number(row.end_ms);
  }
  async grant(id: string, wallet: string) {
    const row = await this.db.oneOrNull<DeviceGrantEntity>(
      `select * from ${DEVICE_GRANTS_TABLE} where id=:id and wallet=:wallet for share`,
      { id, wallet },
      this.options
    );
    requireCheck(row && row.id === id && row.wallet === wallet);
    return row;
  }
  async tombstoned(scope: Scope, grant: string) {
    const result = await this.db.oneOrNull<{ found: number }>(
      "select 1 as found from wave_peer_gate where kind='withdrawn' and entry_id=:id for update",
      { id: hash(scope.epochId + grant) },
      this.options
    );
    return !!result;
  }
  async tombstone(scope: Scope, grant: string) {
    if (!(await this.tombstoned(scope, grant))) {
      await this.db.execute(
        "insert into wave_peer_gate(kind,entry_id,contents,expires_ms) values('withdrawn',:id,'1',:expiry)",
        { id: hash(scope.epochId + grant), expiry: scope.endMs },
        this.options
      );
    }
  }
  async refresh(scope: Scope, state: Ledger) {
    if (!state.members.length) return;
    requireCheck(state.members.length <= (scope.pair ? 2 : 128), 503);
    const ids: Record<string, string> = {};
    const params = state.members.map((m, i) => {
      requireCheck(word(m.grantId), 503);
      ids['g' + i] = m.grantId;
      return ':g' + i;
    });
    const rows = await this.db.execute<Live>(
      `select d.id,d.wallet as address,i.profile_id,d.device_key,
       s.id as session_id,timestampdiff(microsecond,'1970-01-01',s.expires_at) div 1000 as end_ms,d.expires_at
      from ${DEVICE_GRANTS_TABLE} d
      join ${WALLET_AUTH_SESSIONS_TABLE} s on d.registered_session_id=s.id and d.wallet=s.address
      join ${ADDRESS_CONSOLIDATION_KEY} a on a.address=d.wallet
      join ${IDENTITIES_TABLE} i on a.consolidation_key=i.consolidation_key
      where d.id in (${params.join(',')}) and d.scopes='post' and d.key_type='ed25519'
        and d.revoked_at is null and s.revoked_at is null and s.expires_at>utc_timestamp(3)
        and (s.role is null or s.role=i.profile_id) and s.client_type=d.registered_client_type
        and s.signature_format=d.registered_binding and (s.client_type='web' or s.refresh_token_hash is not null)
      for share`,
      ids,
      this.options
    );
    const lost = new Set<string>();
    const now = await this.now();
    clock(state, scope, now);
    for (const m of state.members) {
      const matches = rows.filter((r) => r.id === m.grantId);
      const r = matches[0];
      if (
        !r ||
        matches.length !== 1 ||
        r.address !== m.owner.address ||
        r.profile_id !== m.owner.profileId ||
        r.device_key !== m.device ||
        r.session_id !== m.owner.sessionId ||
        now >= m.expires ||
        Number(r.end_ms) < m.expires ||
        Number(r.expires_at) < m.expires
      ) {
        lost.add(m.grantId);
      }
    }
    // Keep the locked section bounded even if every session expires at once.
    // The ledger serializes writers. A live grant cannot already be withdrawn.
    if (lost.size) {
      const entries: Record<string, string> = {};
      const values = Array.from(lost, (id, i) => {
        entries['id' + i] = hash(scope.epochId + id);
        return "('withdrawn',:id" + i + ",'1',:expiry)";
      });
      await this.db.execute(
        `insert into wave_peer_gate(kind,entry_id,contents,expires_ms)
         values ${values.join(',')}`,
        { ...entries, expiry: scope.endMs },
        this.options
      );
    }
    retire(state, lost);
  }
}
