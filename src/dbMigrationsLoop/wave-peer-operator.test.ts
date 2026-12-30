import { peerAuthority } from '@/wave-peer/current';
jest.mock('@/wave-peer/current', () => ({
  peerAuthority: jest.fn(),
  peerAuthorityStatus: jest.fn()
}));
import { generateKeyPairSync } from 'node:crypto';
import { WAVE_PEER_SCHEMA, wavePeerOperator } from './wave-peer-operator';
jest.mock('@/sql-executor', () => ({ dbSupplier: () => mockDb }));
jest.mock('@/identity-chain-mirror/chain-identity-reads', () => ({
  identityReadsFromChain: () => false
}));
jest.mock('@/identity-freeze/identity-freeze', () => ({
  isIdentityFrozen: () => false
}));
jest.mock('@/waves-freeze/waves-freeze', () => ({
  isWavesFrozen: () => false
}));
const assigned = new Map<string, string>();
const mockDb = {
  executeNativeQueriesInTransaction: (op: (tx: object) => Promise<unknown>) =>
    op({}),
  execute: async (sql: string, p: Record<string, string>) => {
    if (sql.includes('information_schema.columns'))
      return [
        { n: 'kind', t: 'varchar(16)', c: 'ascii_bin' },
        { n: 'entry_id', t: 'varchar(66)', c: 'ascii_bin' },
        { n: 'contents', t: 'mediumtext', c: 'utf8mb4_bin' },
        { n: 'expires_ms', t: 'bigint unsigned', c: null }
      ];
    if (sql.startsWith('insert into wave_peer_gate'))
      assigned.set(p.kind!, p.contents!);
    else if (sql.startsWith('update wave_peer_gate'))
      assigned.set('preview', p.contents!);
    else if (sql.startsWith('delete from wave_peer_gate'))
      assigned.delete('preview');
    else throw Error('unexpected SQL');
  },
  oneOrNull: async (sql: string, p: Record<string, string>) => {
    if (sql.includes('information_schema.tables'))
      return {
        engine: 'InnoDB',
        field_count: 4,
        pk: 'kind,entry_id',
        expiry: 'kind,expires_ms'
      };
    if (
      sql.startsWith('select id,name,created_by') &&
      p.waveUuid === importedWave.waveUuid
    )
      return {
        id: importedWave.waveUuid,
        name: importedWave.name,
        created_by: importedWave.creator
      };
    const contents = assigned.get(
      sql.includes("kind='retired'") ? 'retired' : p.kind!
    );
    return contents ? { contents } : null;
  }
};
const initial = process.env.AWS_REGION;
beforeEach(() => {
  assigned.clear();
  process.env.AWS_REGION = 'eu-west-1';
});
afterEach(() => {
  if (initial === undefined) delete process.env.AWS_REGION;
  else process.env.AWS_REGION = initial;
});
const epochId = '0x' + '1'.repeat(64);
const webServiceSpki =
  '0x' +
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('hex');
const run = (operation: string, assignment: Record<string, unknown>) =>
  wavePeerOperator({ schema_scope: WAVE_PEER_SCHEMA, operation, assignment });
const setup = {
  origin: 'https://test-client.staging.6529.io',
  epochId,
  webServiceSpki,
  untilMs: Date.now() + 3600000
};
const actor = { epochId, web: '0x' + 'a'.repeat(40), handle: 'p2pw12345678' };
it('rejects wrong order, stale assignments, invalid roles and retired epochs', async () => {
  await expect(run('preview', actor)).rejects.toThrow();
  await expect(run('probe', { ...setup, untilMs: 1 })).rejects.toThrow();
  await expect(
    run('probe', { ...setup, origin: 'https://6529.io' })
  ).rejects.toThrow();
  await expect(run('probe', setup)).resolves.toMatchObject({ probe: true });
  await expect(run('probe', setup)).rejects.toThrow();
  await expect(run('preview', { ...actor, handle: 'other' })).rejects.toThrow();
  await expect(run('preview', actor)).resolves.toMatchObject({ preview: true });
  await expect(run('preview', actor)).rejects.toThrow();
  await expect(run('retire', { epochId })).resolves.toMatchObject({
    retired: true
  });
  await expect(run('probe', setup)).rejects.toThrow();
});
it('refuses test ingress in production and unrelated operations', async () => {
  process.env.AWS_REGION = 'us-east-1';
  await expect(run('probe', setup)).rejects.toThrow();
  await expect(run('preview', actor)).rejects.toThrow();
  await expect(run('enable', setup)).rejects.toThrow();
  await expect(run('other', setup)).rejects.toThrow();
  expect(assigned.size).toBe(0);
});

const importedWave = {
  waveUuid: '00000000-0000-4000-8000-000000000001',
  creator: '00000000-0000-4000-8000-000000000002',
  name: 'Example'
};
it('reports eligibility without installing the Wave, and rechecks on activation', async () => {
  await expect(run('inspect', importedWave)).rejects.toThrow();
  process.env.AWS_REGION = 'us-east-1';
  const authority = '0x' + '4'.repeat(64);
  jest
    .mocked(peerAuthority)
    .mockResolvedValueOnce(authority)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(authority);
  await expect(run('inspect', importedWave)).resolves.toEqual({
    schema_scope: WAVE_PEER_SCHEMA,
    eligible: true
  });
  expect(assigned.size).toBe(0);
  const request = {
    ...importedWave,
    epochId,
    policyHash: '0x' + '3'.repeat(64),
    spki: webServiceSpki,
    audience: 'api.6529.io',
    startMs: Date.now() - 1000,
    endMs: Date.now() + 60000,
    pair: null
  };
  await expect(run('enable', request)).rejects.toThrow();
  expect(assigned.size).toBe(0);
  await expect(run('enable', request)).resolves.toEqual({
    schema_scope: WAVE_PEER_SCHEMA,
    installed: true
  });
  expect(JSON.parse(assigned.get('scope')!)).toEqual({ ...request, authority });
  await expect(run('inspect', importedWave)).rejects.toThrow();
  expect(peerAuthority).toHaveBeenCalledTimes(3);
});
