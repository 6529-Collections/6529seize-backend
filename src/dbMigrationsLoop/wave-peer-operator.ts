import { peerAuthority, peerAuthorityStatus } from '@/wave-peer/current';
import { createPublicKey } from 'node:crypto';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import { dbSupplier } from '@/sql-executor';
import { DbPoolName } from '@/db-query.options';
import {
  WAVES_TABLE,
  IDENTITIES_TABLE,
  ADDRESS_CONSOLIDATION_KEY
} from '@/constants';
import { isIdentityFrozen } from '@/identity-freeze/identity-freeze';
import { isWavesFrozen } from '@/waves-freeze/waves-freeze';
import { identityReadsFromChain } from '@/identity-chain-mirror/chain-identity-reads';

export const WAVE_PEER_SCHEMA = 'wave-peer-pilot-schema';
const ddl = `CREATE TABLE IF NOT EXISTS wave_peer_gate (
  kind varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  entry_id varchar(66) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  contents mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  expires_ms bigint unsigned NOT NULL,
  PRIMARY KEY (kind,entry_id),
  KEY idx_wave_peer_expiry (kind,expires_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`;
const table = 'wave_peer_gate';
const primary = { forcePool: DbPoolName.WRITE };
type Data = Record<string, unknown>;
function check(value: unknown): asserts value {
  if (!value) throw Error('Invalid Wave peer assignment or schema');
}
function exact(v: unknown, keys: string[]): asserts v is Data {
  check(
    !!v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.keys(v)
        .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))
        .join(',') ===
        [...keys].sort((a, b) => (a === b ? 0 : a < b ? -1 : 1)).join(',')
  );
}
function hex(v: unknown, len = 64): asserts v is string {
  check(
    typeof v === 'string' &&
      /^0x[a-f0-9]+$/.test(v) &&
      v.length === len + 2 &&
      !/^0x0+$/.test(v)
  );
}
function uuid(v: unknown): asserts v is string {
  check(
    typeof v === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        v
      )
  );
}
function publicKey(v: unknown) {
  hex(v, 182);
  const key = createPublicKey({
    key: Buffer.from(v.slice(2), 'hex'),
    format: 'der',
    type: 'spki'
  });
  check(
    key.asymmetricKeyType === 'ec' &&
      key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
  );
}
async function checkedSchema(create: boolean) {
  const db = dbSupplier();
  if (create) {
    const present = await db.oneOrNull<{ present: number }>(
      `select 1 as present from information_schema.tables
       where table_schema=database() and table_name=:table`,
      { table },
      primary
    );
    // Existing installations only run the read-only shape checks below.
    if (!present) await db.execute(ddl, {}, primary);
  }
  const columns = await db.execute<{ n: string; t: string; c: string | null }>(
    `select column_name n,column_type t,collation_name c from information_schema.columns
     where table_schema=database() and table_name=:table and is_nullable='NO'
     order by ordinal_position`,
    { table },
    primary
  );
  const actual = columns
    .map((r) => r.n + ':' + r.t + ':' + (r.c ?? ''))
    .join('|');
  check(
    actual ===
      'kind:varchar(16):ascii_bin|entry_id:varchar(66):ascii_bin|contents:mediumtext:utf8mb4_bin|expires_ms:bigint unsigned:'
  );
  const result = await db.oneOrNull<{
    engine: string;
    field_count: number | string;
    pk: string;
    expiry: string;
  }>(
    `select ENGINE AS engine,
    (select count(*) from information_schema.columns where table_schema=database() and table_name=:table) field_count,
    (select group_concat(column_name order by seq_in_index) from information_schema.statistics
      where table_schema=database() and table_name=:table and index_name='PRIMARY') pk,
    (select group_concat(column_name order by seq_in_index) from information_schema.statistics
      where table_schema=database() and table_name=:table and index_name='idx_wave_peer_expiry') expiry
    from information_schema.tables where table_schema=database() and table_name=:table and table_type='BASE TABLE'`,
    { table },
    primary
  );
  if (result?.engine !== 'InnoDB') throw Error('Wave peer engine mismatch');
  if (Number(result.field_count) !== 4) throw Error('Wave peer field count');
  if (result.pk !== 'kind,entry_id') throw Error('Wave peer primary index');
  if (result.expiry !== 'kind,expires_ms')
    throw Error('Wave peer expiry index');
}

export async function wavePeerOperator(event: Data) {
  const region = process.env.AWS_REGION;
  const stage = region === 'eu-west-1';
  check(
    (stage || region === 'us-east-1') && event.schema_scope === WAVE_PEER_SCHEMA
  );
  const schema_scope = WAVE_PEER_SCHEMA;
  if (event.operation === undefined) {
    exact(event, ['schema_scope']);
    await checkedSchema(true);
    return { schema_scope };
  }
  const { operation, assignment } = event;
  await checkedSchema(false);
  const db = dbSupplier();
  if (operation === 'status') {
    exact(event, ['schema_scope', 'operation']);
    const installed = !!(await db.oneOrNull(
      "select 1 from wave_peer_gate where kind='scope' and entry_id='active'",
      {},
      primary
    ));
    const previewActive = !!(await db.oneOrNull(
      "select 1 from wave_peer_gate where kind='preview' and entry_id='active' and expires_ms>:now",
      { now: Date.now() },
      primary
    ));
    return {
      schema_scope,
      installed,
      stage,
      previewActive,
      identityFrozen: isIdentityFrozen(),
      wavesFrozen: isWavesFrozen(),
      identityFromChain: identityReadsFromChain(),
      ...peerAuthorityStatus()
    };
  }
  exact(event, ['schema_scope', 'operation', 'assignment']);
  check(
    operation === 'inspect' ||
      operation === 'probe' ||
      operation === 'preview' ||
      operation === 'ingress' ||
      operation === 'enable' ||
      operation === 'retire'
  );
  const now = Date.now();
  return db.executeNativeQueriesInTransaction(async (wrappedConnection) => {
    const opts = { ...primary, wrappedConnection };
    const read = async (kind: string) => {
      const row = await db.oneOrNull<{ contents: string }>(
        "select contents from wave_peer_gate where kind=:kind and entry_id='active' for update",
        { kind },
        opts
      );
      return row ? (JSON.parse(row.contents) as Data) : null;
    };
    const insert = async (
      kind: string,
      record: Data,
      expires: number,
      id = 'active'
    ) => {
      await db.execute(
        'insert into wave_peer_gate(kind,entry_id,contents,expires_ms) values(:kind,:id,:contents,:expires)',
        { kind, id, contents: JSON.stringify(record), expires },
        opts
      );
    };
    const preview = await read('preview');
    const ingress = await read('ingress');
    const current = await read('scope');
    if (operation === 'retire') {
      exact(assignment, ['epochId']);
      hex(assignment.epochId);
      check(
        (current || ingress || preview) &&
          (!preview || preview.epochId === assignment.epochId) &&
          (!current || current.epochId === assignment.epochId) &&
          (!ingress || ingress.epochId === assignment.epochId)
      );
      await db.execute(
        "delete from wave_peer_gate where kind in ('scope','ingress','preview') and entry_id='active'",
        {},
        opts
      );
      await db.execute(
        "delete from wave_peer_gate where kind='ledger' and entry_id=:id",
        { id: assignment.epochId },
        opts
      );
      await insert(
        'retired',
        { retired: true },
        Number.MAX_SAFE_INTEGER,
        assignment.epochId
      );
      return { schema_scope, retired: true };
    }
    check(!current);
    if (stage) {
      check(
        !identityReadsFromChain() && !isIdentityFrozen() && !isWavesFrozen()
      );
    } else {
      // Production only admits already migrated chat. No identity, Wave,
      // or other application records are created or changed here.
      check(
        !preview &&
          !ingress &&
          (operation === 'enable' || operation === 'inspect')
      );
    }
    if (operation === 'inspect') {
      check(!stage);
      exact(assignment, ['waveUuid', 'creator', 'name']);
      const { waveUuid, creator, name } = assignment;
      uuid(waveUuid);
      uuid(creator);
      check(typeof name === 'string' && name.length > 0 && name.length <= 255);
      const authorized = await peerAuthority(
        { waveUuid, creator, name },
        [],
        opts
      );
      return { schema_scope, eligible: !!authorized };
    }
    if (operation === 'probe') {
      exact(assignment, ['epochId', 'webServiceSpki', 'untilMs', 'origin']);
      const { epochId, webServiceSpki, untilMs, origin } = assignment;
      check(
        typeof origin === 'string' &&
          /^https:\/\/[a-z0-9][a-z0-9-]{0,60}[a-z0-9]\.staging\.6529\.io$/.test(
            origin
          ) &&
          origin !== 'https://api.staging.6529.io'
      );
      check(stage && !preview && !ingress);
      hex(epochId);
      publicKey(webServiceSpki);
      check(
        typeof untilMs === 'number' &&
          Number.isSafeInteger(untilMs) &&
          now < untilMs &&
          untilMs - now <= 86400000
      );
      check(
        !(await db.oneOrNull(
          "select 1 from wave_peer_gate where kind='retired' and entry_id=:epochId for update",
          { epochId },
          opts
        ))
      );
      await insert(
        'preview',
        { epochId, webServiceSpki, untilMs, origin, waveUuid: null },
        untilMs
      );
      return { schema_scope, probe: true };
    }
    if (operation === 'preview') {
      exact(assignment, ['web', 'handle', 'epochId']);
      const { web, handle, epochId } = assignment;
      hex(web, 40);
      hex(epochId);
      check(
        stage &&
          !ingress &&
          preview &&
          preview.epochId === epochId &&
          preview.web === undefined &&
          Number(preview.untilMs) > now &&
          typeof handle === 'string' &&
          /^p2pw[a-z0-9]{8}$/.test(handle)
      );
      await db.execute(
        "update wave_peer_gate set contents=:contents where kind='preview' and entry_id='active'",
        { contents: JSON.stringify({ ...preview, web, handle }) },
        opts
      );
      return { schema_scope, preview: true };
    }
    exact(
      assignment,
      operation === 'ingress'
        ? [
            'epochId',
            'desktop',
            'web',
            'handle',
            'serviceSpki',
            'waveUuid',
            'untilMs'
          ]
        : [
            'audience',
            'waveUuid',
            'creator',
            'name',
            'policyHash',
            'epochId',
            'startMs',
            'endMs',
            'spki',
            'pair'
          ]
    );
    const { epochId, waveUuid } = assignment;
    hex(epochId);
    uuid(waveUuid);
    check(
      !(await db.oneOrNull(
        "select 1 from wave_peer_gate where kind='retired' and entry_id=:epochId for update",
        { epochId },
        opts
      ))
    );
    const wave = await db.oneOrNull<{
      id: string;
      name: string;
      created_by: string;
    }>(
      `select id,name,created_by from ${legacyGetView(WAVES_TABLE)} where id=:waveUuid and type='CHAT'
      and parent_wave_id is null and visibility_group_id is null and chat_group_id is null
      and participation_group_id is null and chat_enabled=1 and coalesce(is_direct_message,0)=0 for share`,
      { waveUuid },
      opts
    );
    check(wave && wave.id === waveUuid && (!stage || wave.name === 'P2P test'));
    const checkOwner = async (address: string, profile: string) => {
      const rows = await db.execute<{ profile_id: string }>(
        `select i.profile_id from ${IDENTITIES_TABLE} i join ${ADDRESS_CONSOLIDATION_KEY} a
         on a.consolidation_key=i.consolidation_key where a.address=:address limit 2 for share`,
        { address },
        opts
      );
      check(rows.length === 1 && rows[0]?.profile_id === profile);
    };
    if (operation === 'ingress') {
      check(stage && !ingress);
      const { web, desktop, handle, untilMs } = assignment;
      hex(web, 40);
      hex(desktop, 40);
      publicKey(assignment.serviceSpki);
      check(
        web !== desktop &&
          typeof handle === 'string' &&
          /^p2pd[a-z0-9]{8}$/.test(handle)
      );
      check(
        typeof untilMs === 'number' &&
          Number.isSafeInteger(untilMs) &&
          untilMs > now &&
          untilMs - now <= 86400000
      );
      await checkOwner(web, wave.created_by);
      check(
        preview &&
          preview.webServiceSpki !== assignment.serviceSpki &&
          preview.web === web &&
          preview.epochId === epochId &&
          Number(preview.untilMs) >= untilMs &&
          preview.waveUuid === null
      );
      await db.execute(
        "update wave_peer_gate set contents=:contents where kind='preview' and entry_id='active'",
        { contents: JSON.stringify({ ...preview, waveUuid }) },
        opts
      );
      await insert('ingress', assignment, untilMs);
      return { schema_scope, ingress: true };
    }
    let installedScope = assignment;
    const { pair, startMs, endMs } = assignment;
    check(
      assignment.audience === (stage ? 'api.staging.6529.io' : 'api.6529.io') &&
        wave.created_by === assignment.creator &&
        wave.name === assignment.name
    );
    uuid(assignment.creator);
    hex(assignment.policyHash);
    publicKey(assignment.spki);
    check(
      typeof startMs === 'number' &&
        typeof endMs === 'number' &&
        Number.isSafeInteger(startMs) &&
        Number.isSafeInteger(endMs) &&
        startMs <= now &&
        startMs > 0 &&
        endMs > now &&
        endMs - startMs <= 30 * 86400000
    );
    if (stage) {
      check(
        preview &&
          preview.webServiceSpki !== assignment.spki &&
          ingress &&
          ingress.epochId === epochId &&
          ingress.waveUuid === waveUuid &&
          ingress.serviceSpki !== assignment.spki &&
          typeof ingress.untilMs === 'number' &&
          endMs <= ingress.untilMs &&
          Array.isArray(pair) &&
          pair.length === 2
      );
      for (let i = 0; i < pair.length; i++) {
        const seat: unknown = pair[i];
        exact(seat, ['address', 'profileId']);
        hex(seat.address, 40);
        uuid(seat.profileId);
        check(seat.address === (i ? ingress.desktop : ingress.web));
        await checkOwner(seat.address, seat.profileId);
      }
      check(
        pair[0].profileId === assignment.creator &&
          pair[0].profileId !== pair[1].profileId
      );
    } else {
      check(pair === null);
      const authority = await peerAuthority(
        { waveUuid, creator: wave.created_by, name: wave.name },
        [],
        opts
      );
      check(authority && Date.now() < endMs);
      installedScope = { ...assignment, authority };
    }
    await insert(
      'ledger',
      {
        epochId,
        lastMs: now,
        generation: 1,
        revision: 1,
        members: [],
        pending: [],
        spent: []
      },
      endMs,
      epochId
    );
    await insert('scope', installedScope, endMs);
    return { schema_scope, installed: true };
  });
}
