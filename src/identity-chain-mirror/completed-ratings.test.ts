import { completedNetworkRatings, completedRatings } from './completed-ratings';
import { CATEGORY_FAMILY } from './rating-events';
import { identityChainMirrorDb } from './identity-chain-mirror.db';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
jest.mock('@/identity-freeze/identity-freeze', () => ({
  isIdentityOnChain: () => true
}));
jest.mock('@/chain-gateway/chain-gateway.client', () => ({
  identityReadsGatewayClient: { getCompletedChanges: jest.fn() }
}));
jest.mock('./identity-chain-mirror.db', () => ({
  identityChainMirrorDb: {
    getState: jest.fn(),
    ratingLedgerOf: async () => new Map(),
    ratingLedgerTotalsOf: async () => new Map(),
    profileIdsOfPrincipals: async () =>
      new Map([
        ['0x' + '11'.repeat(32), 'giver'],
        ['0x' + '22'.repeat(32), 'receiver']
      ]),
    ratingCategoryNamesOf: async () => new Map()
  }
}));
const state = {
  chain_id: 'network',
  events_next_height: 4,
  events_rebuild_height: null
};
const page = identityReadsGatewayClient.getCompletedChanges as jest.Mock;
const cursor = identityChainMirrorDb.getState as jest.Mock;
const block = (height: number, value: unknown) => ({
  height,
  time: height * 1000,
  root: 'root' + height,
  records: [
    {
      family: '0x0701',
      key: 'key',
      keyFields: {
        targetKind: 1,
        matter: 2,
        rater: '0x' + '11'.repeat(32),
        target: '0x' + '22'.repeat(32),
        category: '0x' + '00'.repeat(32)
      },
      value: '0x01',
      valueFields: { value },
      writer: { kind: 'tx', opName: 'RATING_SET', txId: 'tx' + height }
    }
  ]
});
beforeEach(() => {
  jest.clearAllMocks();
  cursor.mockResolvedValue(state);
});
it('replaces the entire public branch on reorg, removal, re-inclusion and mirror catch-up', async () => {
  const edit = block(4, '9');
  const replacement = { ...block(4, '-3'), root: 'other' };
  page
    .mockResolvedValueOnce({ blocks: [], head: [edit] })
    .mockResolvedValueOnce({ blocks: [], head: [replacement] })
    .mockResolvedValueOnce({ blocks: [], head: [] })
    .mockRejectedValueOnce(new Error('404'))
    .mockResolvedValueOnce({ blocks: [edit], head: null })
    .mockResolvedValueOnce({ blocks: [edit], head: [] })
    .mockResolvedValueOnce({ blocks: [], head: [] });
  expect(await completedNetworkRatings()).toMatchObject({
    status: 'completed',
    events: [
      {
        rater_profile_id: 'giver',
        target_profile_id: 'receiver',
        new_rating: 9
      }
    ]
  });
  expect((await completedNetworkRatings())?.events).toMatchObject([
    { new_rating: -3, blockRoot: 'other' }
  ]);
  for (const status of ['completed', 'finalized', 'finalized']) {
    expect(await completedNetworkRatings()).toMatchObject({
      status,
      events: []
    });
  }
  expect((await completedNetworkRatings())?.events).toMatchObject([
    { new_rating: 9 }
  ]);
  cursor.mockResolvedValue({ ...state, events_next_height: 5 });
  expect(await completedNetworkRatings()).toMatchObject({
    status: 'completed',
    from: 5,
    events: []
  });
  expect(page).toHaveBeenLastCalledWith(
    5,
    expect.objectContaining({ network: 'network' })
  );
});

it('maps public REP category and actor identities without leaking into another profile', async () => {
  const item = block(4, '11');
  const category = '0x' + '33'.repeat(32);
  const record = item.records[0];
  const head = [
    {
      ...item,
      records: [
        { ...record, keyFields: { ...record.keyFields, matter: 1, category } },
        {
          family: CATEGORY_FAMILY,
          key: 'cat',
          keyFields: { categoryId: category },
          value: '0x01',
          valueFields: { name: 'art' }
        }
      ]
    }
  ];
  page
    .mockResolvedValueOnce({ blocks: [], head })
    .mockResolvedValueOnce({ blocks: [], head });
  expect((await completedNetworkRatings())?.events).toMatchObject([
    {
      matter: 'REP',
      matter_category: 'art',
      origin: 'OPERATION',
      rater_profile_id: 'giver',
      target_profile_id: 'receiver',
      new_rating: 11
    }
  ]);
  expect((await completedRatings('other'))?.events).toEqual([]);
});

it('does not publish partial global mappings or mix another network into a refresh', async () => {
  const unknown = block(4, '2');
  unknown.records[0].keyFields.rater = '0x' + '99'.repeat(32);
  page
    .mockResolvedValueOnce({ blocks: [], head: [unknown] })
    .mockResolvedValueOnce({ blocks: [], head: [block(4, '3')] });
  expect(await completedNetworkRatings()).toMatchObject({
    status: 'finalized',
    events: []
  });
  cursor
    .mockResolvedValueOnce(state)
    .mockResolvedValueOnce({ ...state, chain_id: 'other' });
  expect(await completedNetworkRatings()).toMatchObject({
    status: 'finalized',
    events: []
  });
});

it('starts at the ledger and drops replaced provisional effects', async () => {
  page
    .mockResolvedValueOnce({ blocks: [block(4, '-1')], head: [block(5, '10')] })
    .mockResolvedValueOnce({ blocks: [block(4, '-1')], head: [] });
  const initial = await completedRatings('receiver');
  expect(initial?.events).toMatchObject([
    { new_rating: -1, old_rating: 0 },
    { new_rating: 10, old_rating: -1, txId: 'tx5', total_after: 10 }
  ]);
  expect(page).toHaveBeenCalledWith(
    4,
    expect.objectContaining({ network: 'network' })
  );
  expect((await completedRatings('receiver'))?.events).toHaveLength(1);
});
it.each([null, '', true, '1.5', '9007199254740992'])(
  'never converts malformed value %p to a tombstone',
  async (value) => {
    page.mockResolvedValueOnce({ blocks: [], head: [block(4, value)] });
    expect(await completedRatings('receiver')).toMatchObject({
      status: 'finalized',
      events: []
    });
  }
);
it('rejects duplicate keys, partial responses and a moved ledger', async () => {
  const item = block(4, 2);
  page
    .mockResolvedValueOnce({
      blocks: [],
      head: [{ ...item, records: [...item.records, ...item.records] }]
    })
    .mockResolvedValueOnce({ blocks: [item], head: null })
    .mockResolvedValueOnce({ blocks: [], head: [item] });
  for (let n = 0; n < 2; n++)
    expect((await completedRatings('receiver'))?.status).toBe('finalized');
  cursor
    .mockResolvedValueOnce(state)
    .mockResolvedValueOnce({ ...state, events_next_height: 5 });
  expect(await completedRatings('receiver')).toMatchObject({
    status: 'finalized',
    events: []
  });
});

it('does not overlay until the first ledger window is available', async () => {
  cursor
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...state, events_next_height: null })
    .mockResolvedValueOnce({ ...state, events_rebuild_height: 3 });
  expect(await completedRatings('receiver')).toBeNull();
  expect(await completedRatings('receiver')).toBeNull();
  expect(await completedRatings('receiver')).toMatchObject({
    status: 'finalized',
    events: []
  });
  expect(page).not.toHaveBeenCalled();
  page.mockResolvedValueOnce({ blocks: [], head: [block(4, '7')] });
  expect(await completedRatings('receiver')).toMatchObject({
    status: 'completed',
    events: [{ old_rating: 0, new_rating: 7 }]
  });
});
