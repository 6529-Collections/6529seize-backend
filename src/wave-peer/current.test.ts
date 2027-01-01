import { peerAuthority, readPeerAuthority } from './current';
import { provePeerChain } from './chain-proof';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';

jest.mock('./chain-proof', () => ({ provePeerChain: jest.fn() }));
jest.mock('@/identity-freeze/identity-freeze', () => ({
  isIdentityOnChain: jest.fn()
}));
jest.mock('@/waves-freeze/waves-freeze', () => ({
  isWavesSwitchedOn: jest.fn()
}));
jest.mock('@/waves-chain-index/waves-chain-mapping', () => ({
  expectedChainNetwork: jest.fn(),
  CHAIN_INDEX_STATE_ROW: 'waves',
  CHAIN_INDEX_STATE_TABLE_NAME: 'idx',
  IMPORTED_ORIGIN: 'legacy'
}));
jest.mock('@/sql-executor', () => ({
  dbSupplier: () => ({ execute: mockQuery })
}));
const mockQuery = jest.fn();
const target = {
  waveUuid: '00000000-0000-4000-8000-000000000001',
  creator: '00000000-0000-4000-8000-000000000002',
  name: 'Example'
};
const actor = {
  address: '0x' + '1'.repeat(40),
  profileId: '00000000-0000-4000-8000-000000000003'
};
const network = '0x' + 'a'.repeat(64);
const creatorPrincipalId = '0x' + '2'.repeat(64);
const principalId = '0x' + '3'.repeat(64);
const waveChainId = '0x' + '4'.repeat(64);
const creator = {
  profile_id: target.creator,
  principal_id: creatorPrincipalId
};
const author = { profile_id: actor.profileId, principal_id: principalId };
const prove = jest.mocked(provePeerChain);
const proved = (proof: string) => ({ proof, failures: [], retryable: false });
beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(expectedChainNetwork).mockReturnValue(network);
  jest.mocked(isIdentityOnChain).mockReturnValue(true);
  jest.mocked(isWavesSwitchedOn).mockReturnValue(true);
  prove.mockResolvedValue(proved('0x' + 'b'.repeat(64)));
});
function records(rows: (typeof creator)[]) {
  mockQuery
    .mockResolvedValueOnce([{ wave_id: waveChainId }])
    .mockResolvedValueOnce(rows);
}
it('checks each wallet once and binds the same Wave across viewer sets', async () => {
  records([creator, author]);
  const active = await peerAuthority(target, [actor, actor], {});
  expect(active).toMatch(/^0x[0-9a-f]{64}$/);
  expect(prove).toHaveBeenCalledWith({
    waveUuid: target.waveUuid,
    waveChainId,
    creatorPrincipalId,
    actors: [{ wallet: actor.address, profileId: actor.profileId, principalId }]
  });
  expect(mockQuery).toHaveBeenCalledWith(
    expect.stringContaining('w.chat_links_disabled=0'),
    expect.objectContaining({ network, origin: 'legacy' }),
    {}
  );
  records([creator]);
  expect(await peerAuthority(target, [], {})).toBe(active);
  records([creator]);
  prove.mockResolvedValue(proved('0x' + 'c'.repeat(64)));
  expect(await peerAuthority(target, [], {})).not.toBe(active);
});
it('requires both switches and an explicit network before looking up any actor', async () => {
  jest.mocked(isIdentityOnChain).mockReturnValueOnce(false);
  expect(await peerAuthority(target, [], {})).toBeNull();
  jest.mocked(isWavesSwitchedOn).mockReturnValueOnce(false);
  expect(await peerAuthority(target, [], {})).toBeNull();
  jest.mocked(expectedChainNetwork).mockReturnValueOnce(null);
  expect(await peerAuthority(target, [], {})).toBeNull();
  expect(await peerAuthority(target, Array(130).fill(actor), {})).toBeNull();
  expect(mockQuery).not.toHaveBeenCalled();
});
it('does not trust missing, ambiguous or stale local rows', async () => {
  mockQuery.mockResolvedValueOnce([]);
  expect(await peerAuthority(target, [], {})).toBeNull();
  for (const rows of [
    [creator],
    [author],
    [creator, creator, author],
    [creator, { ...author, principal_id: creatorPrincipalId }]
  ]) {
    records(rows);
    expect(await peerAuthority(target, [actor], {})).toBeNull();
  }
  expect(prove).not.toHaveBeenCalled();
  records([creator, author]);
  prove.mockResolvedValue({
    proof: null,
    failures: ['policy'],
    retryable: false
  });
  expect(await peerAuthority(target, [actor], {})).toBeNull();
});
it('passes on a retryable proof failure, and only that', async () => {
  records([creator, author]);
  prove.mockResolvedValue({
    proof: null,
    failures: ['moved', 'moved'],
    retryable: true
  });
  expect(await readPeerAuthority(target, [actor], {})).toEqual({
    authority: null,
    retryable: true
  });
  records([creator, author]);
  expect(await peerAuthority(target, [actor], {})).toBeNull();
  records([creator, author]);
  prove.mockResolvedValue({
    proof: null,
    failures: ['policy'],
    retryable: false
  });
  expect(await readPeerAuthority(target, [actor], {})).toEqual({
    authority: null,
    retryable: false
  });
  records([creator]);
  expect(await readPeerAuthority(target, [actor], {})).toEqual({
    authority: null,
    retryable: false
  });
  records([creator, author]);
  prove.mockResolvedValue(proved('0x' + 'b'.repeat(64)));
  const { authority, retryable } = await readPeerAuthority(target, [actor], {});
  expect(authority).toMatch(/^0x[0-9a-f]{64}$/);
  expect(retryable).toBe(false);
});
