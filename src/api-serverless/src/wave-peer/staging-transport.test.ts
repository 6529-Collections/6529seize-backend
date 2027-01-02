import { generateKeyPairSync, sign } from 'node:crypto';
import type { Request } from 'express';
import { approvedTransport } from './staging-transport';
const QA_ORIGIN = 'https://test-client.staging.6529.io';
import { hash } from './policy';

jest.mock('@/api/auth/auth', () => ({ getJwtSecret: () => undefined }));
jest.mock('@/api/auth/live-access-token', () => ({
  getLiveAccessWalletOrNull: jest.fn().mockResolvedValue(null)
}));
jest.mock('@/sql-executor', () => ({ dbSupplier: () => mockDb }));
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const time = Date.now();
const epochId = hash('isolated');
const seat = { web: '0x' + '1'.repeat(40), handle: 'p2pw12345678' };
const assignment = {
  origin: QA_ORIGIN,
  epochId,
  untilMs: time + 60000,
  webServiceSpki:
    '0x' +
    keys.publicKey.export({ format: 'der', type: 'spki' }).toString('hex')
};
let selected: unknown = assignment;
const used = new Set<string>();
const mockDb = {
  executeNativeQueriesInTransaction: (op: (v: object) => Promise<boolean>) =>
    op({}),
  oneOrNull: async (_: string, p: { kind: string }) =>
    p.kind === 'preview' ? { contents: JSON.stringify(selected) } : null,
  execute: async (q: string, p: { id?: string }) => {
    if (!q.startsWith('insert') || !p.id) return;
    if (used.has(p.id)) throw Error('duplicate');
    used.add(p.id);
  }
};
function prepare(
  path = '/api/',
  origin = '',
  issued = time,
  domain = 'stage.public-wave.web-service.1'
) {
  const payload = JSON.stringify([
    domain,
    'api.staging.6529.io',
    epochId,
    issued,
    hash(path),
    'GET',
    path,
    hash(''),
    hash(''),
    origin,
    hash('')
  ]);
  const signature =
    '0x' +
    sign('sha256', Buffer.from(payload), {
      key: keys.privateKey,
      dsaEncoding: 'ieee-p1363'
    }).toString('hex');
  const headers: Record<string, string> = {
    origin,
    host: 'api.staging.6529.io',
    'x-6529-peer-service': Buffer.from(
      JSON.stringify({ payload, signature })
    ).toString('base64url')
  };
  return {
    method: 'GET',
    headers,
    get: (k: string) => headers[k],
    originalUrl: path
  } as unknown as Request;
}
const initial = process.env.AWS_REGION;
beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(time);
  process.env.AWS_REGION = 'eu-west-1';
  used.clear();
  selected = assignment;
});
afterEach(() => {
  jest.restoreAllMocks();
  if (initial === undefined) delete process.env.AWS_REGION;
  else process.env.AWS_REGION = initial;
});
it('only admits a unique access check until Web assignment', async () => {
  const check = prepare();
  const own = prepare('/api/identities/' + seat.web, QA_ORIGIN);
  expect(await approvedTransport(own)).toBe(false);
  expect(await approvedTransport(check)).toBe(true);
  expect(await approvedTransport(check)).toBe(false);
  selected = { ...assignment, ...seat };
  expect(
    await approvedTransport(
      prepare('/api/identities/' + seat.web, 'https://other.staging.6529.io')
    )
  ).toBe(false);
  expect(await approvedTransport(own)).toBe(true);
  expect(
    await approvedTransport(prepare('/api/identities/other', QA_ORIGIN))
  ).toBe(false);
});
it('rejects cross-service, expired and modified gate observations', async () => {
  expect(
    await approvedTransport(
      prepare('/api/', '', time, 'stage.public-wave.service.1')
    )
  ).toBe(false);
  expect(await approvedTransport(prepare('/api/', '', time - 10000))).toBe(
    false
  );
  expect(await approvedTransport(prepare('/api/', '', time + 1001))).toBe(
    false
  );
  const changed = prepare();
  changed.headers.cookie = 'unrelated=true';
  expect(await approvedTransport(changed)).toBe(false);
  selected = { ...assignment, untilMs: time };
  expect(await approvedTransport(prepare())).toBe(false);
  selected = assignment;
  process.env.AWS_REGION = 'us-east-1';
  expect(await approvedTransport(prepare())).toBe(false);
});
