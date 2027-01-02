import type { GetCompletedIdentityRequest } from '@/api/generated/routes/operations';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { identitiesDb } from '@/identities/identities.db';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';
import { handleGetCompletedIdentity } from './completed-identity.handler';

jest.mock('@/identity-freeze/identity-freeze', () => ({
  isIdentityOnChain: jest.fn()
}));
jest.mock('@/waves-chain-index/waves-chain-mapping', () => ({
  expectedChainNetwork: jest.fn()
}));
jest.mock('@/identity-chain-mirror/identity-chain-mirror.db', () => ({
  identityChainMirrorDb: {
    mirrorChainState: jest.fn(),
    profileIdOfPrincipal: jest.fn()
  }
}));
jest.mock('@/identities/identities.db', () => ({
  identitiesDb: { getProfileIdByIdentityKeyFast: jest.fn() }
}));
jest.mock('@/chain-gateway/chain-gateway.client', () => ({
  identityReadsGatewayClient: { getCompletedIdentityRead: jest.fn() }
}));

const head = identityReadsGatewayClient.getCompletedIdentityRead as jest.Mock;
const principal = '0x' + '12'.repeat(32);
const root = '0x' + '34'.repeat(32);
const network = '0x' + '56'.repeat(32);
const wallet = '0x' + '78'.repeat(20);
const read = { height: 101, finalizedHeight: 100, root, network };
const data = {
  status: 'active',
  kind: 'person',
  mergedInto: null,
  legacyId: null,
  principalId: principal,
  createdHeight: 101,
  rep: { total: '21' },
  nic: { total: '-3' },
  level: null,
  profile: { docCid: 'omit' },
  wallets: [wallet],
  handle: 'hello'
};
const setHeader = jest.fn();
const lookup = (identity_key = 'HELLO') =>
  handleGetCompletedIdentity({
    params: { identity_key },
    res: { setHeader }
  } as unknown as GetCompletedIdentityRequest);

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(isIdentityOnChain).mockReturnValue(true);
  jest.mocked(expectedChainNetwork).mockReturnValue(network);
  jest.mocked(identityChainMirrorDb.mirrorChainState).mockResolvedValue(null);
  jest
    .mocked(identityChainMirrorDb.profileIdOfPrincipal)
    .mockResolvedValue(null);
  jest
    .mocked(identitiesDb.getProfileIdByIdentityKeyFast)
    .mockResolvedValue(null);
  head.mockResolvedValue({ read, data });
});

it.each([
  ['HELLO', 'handle'],
  ['T-BlueBird', 'handle'],
  ['t-abc_123456789', 'handle'],
  [wallet, 'wallet'],
  [principal, 'principal']
])(
  'projects only public scores and history keys for %s before any mapping',
  async (key, kind) => {
    await expect(lookup(key)).resolves.toEqual({
      chain_id: principal,
      network,
      root,
      height: 101,
      finalized_height: 100,
      created_height: 101,
      rep: 21,
      cic: -3,
      level: null
    });
    expect(head).toHaveBeenCalledWith(kind, key.toLowerCase(), network);
    expect(setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store'
    );
    expect(setHeader).toHaveBeenCalledWith('X-6529-Display', 'completed');
  }
);

it('withdraws a replaced identity and gives way to the durable mapping', async () => {
  await expect(lookup()).resolves.toMatchObject({ root });
  head.mockResolvedValueOnce(null);
  await expect(lookup()).rejects.toThrow('Identity unavailable');
  head.mockResolvedValueOnce({
    data: { ...data, principalId: root },
    read: { ...read, root: principal }
  });
  await expect(lookup()).resolves.toMatchObject({
    root: principal,
    chain_id: root
  });
  jest
    .mocked(identityChainMirrorDb.profileIdOfPrincipal)
    .mockResolvedValue('site');
  await expect(lookup(principal)).rejects.toThrow('Identity unavailable');
});

it('does not claim an alias with an existing site id', async () => {
  jest
    .mocked(identitiesDb.getProfileIdByIdentityKeyFast)
    .mockResolvedValue('site');
  await expect(lookup()).rejects.toThrow('Identity unavailable');
  await expect(lookup(wallet)).rejects.toThrow('Identity unavailable');
});

it.each([
  { status: 'held' },
  { kind: 'other' },
  { legacyId: 'profile' },
  { legacyId: undefined },
  { mergedInto: root }
])('excludes non-public or imported data %j', async (fields) => {
  head.mockResolvedValue({ read, data: { ...data, ...fields } });
  await expect(lookup()).rejects.toThrow('Identity unavailable');
});
it.each([
  { createdHeight: 102 },
  { principalId: wallet },
  { rep: { total: '' } },
  { nic: { total: null } },
  { level: { level: -1 } }
])('discards incomplete data %j', async (fields) => {
  head.mockResolvedValue({ read, data: { ...data, ...fields } });
  await expect(lookup()).rejects.toThrow('Network identity unavailable');
  expect(setHeader).not.toHaveBeenCalledWith('X-6529-Display', 'completed');
});
it('requires a trusted network and active switch before any read', async () => {
  jest.mocked(expectedChainNetwork).mockReturnValue(null);
  await expect(lookup()).rejects.toThrow('Network identity unavailable');
  jest.mocked(isIdentityOnChain).mockReturnValue(false);
  await expect(lookup()).rejects.toThrow('Identity unavailable');
  expect(head).not.toHaveBeenCalled();
});
it.each([
  '0x' + '0'.repeat(64),
  'a',
  'alpha.eth',
  't-1234567',
  't-12345678901234',
  'x-bluebird',
  't-blue-bird',
  '\u212aey',
  '12345678-1234-1234-1234-123456789abc',
  'a/b'
])('never resolves %s via site aliases or gateway', async (key) => {
  await expect(lookup(key)).rejects.toThrow('Identity unavailable');
  expect(head).not.toHaveBeenCalled();
});
