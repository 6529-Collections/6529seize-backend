import { verifiedRankings } from './wave-pending-entries-scores';
import { nativeCompetitionRecord } from '@/waves-chain-mirror/waves-chain-mirror.objects';
import {
  aDecisionConfig,
  aDecisionDoc
} from '@/tests/fixtures/waves-chain-mirror.objects.fixture';
import {
  chainId,
  entryManifestDoc,
  uuid
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { prePublicationModerationService as moderation } from '@/content-moderation/pre-publication-moderation.service';
import {
  WavesChainMirrorDb,
  EMPTY_MIRROR_STATE
} from '@/waves-chain-mirror/waves-chain-mirror.db';
import { assertWaveVisible } from './wave-rep.handlers';
import { handleGetWavePendingEntriesV2 } from './wave-pending-entries.handler';
import { pendingEntries } from './wave-pending-entries';
import { dbSupplier } from '@/sql-executor';

jest.mock('@/waves-chain-index/waves-chain-mapping', () => ({
  ...jest.requireActual('@/waves-chain-index/waves-chain-mapping'),
  expectedChainNetwork: () => chainId('ab')
}));
jest.mock('@/waves-freeze/waves-freeze', () => ({
  ...jest.requireActual('@/waves-freeze/waves-freeze'),
  isWavesSwitchedOn: () => true
}));
jest.mock('@/sql-executor', () => ({
  ...jest.requireActual('@/sql-executor'),
  dbSupplier: jest.fn()
}));
jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: async () => undefined
}));
jest.mock('./wave-rep.handlers', () => ({ assertWaveVisible: jest.fn() }));
jest.mock('@/waves-chain-mirror/waves-chain-mirror.entry-checks', () => ({
  ...jest.requireActual('@/waves-chain-mirror/waves-chain-mirror.entry-checks'),
  entryCheckReads: () => ({
    profileHandles: async () => new Map([['p', 'Alice']]),
    profileIdsByHandles: async () => new Map()
  })
}));

const site = uuid(900),
  competition = uuid(2),
  wave = chainId('a0'),
  author = chainId('a1'),
  decision = chainId('d1'),
  entry = chainId('e1'),
  retry = chainId('e2');
const time = 1764500000000;
const read = {
  network: chainId('ab'),
  at: 'head',
  root: chainId('ca'),
  height: 101,
  headHeight: 101,
  finalizedHeight: 100
};
function block(
  id = entry,
  timestamp = time,
  opType = '0x0604',
  decisionId = decision
) {
  return {
    time: timestamp,
    complete: true,
    records: [
      {
        family: '0x0603',
        value: '0x01',
        keyFields: { entryId: id },
        valueFields: { decisionId },
        writer: { kind: 'tx', txId: chainId('bb'), opType }
      }
    ]
  };
}
const doc = entryManifestDoc({
  nonce: '0x' + '5a'.repeat(16),
  decision,
  wave,
  author,
  createdAt: time,
  fields: {
    wave_id: site,
    drop_type: 'PARTICIPATORY',
    title: 'An entry',
    parts: [{ content: 'hello', media: [] }],
    metadata: [],
    referenced_nfts: [],
    mentioned_users: [],
    mentioned_waves: []
  }
});
const context = {
  waveId: site,
  waveName: 'Wave',
  terms: null,
  signatureRequired: false,
  mainStage: false,
  existing: new Set<string>(),
  dropUpdatedAt: new Map(),
  participation: {}
};
function fixture() {
  const feed = jest
    .spyOn(gateway, 'getCompletedChanges')
    .mockResolvedValue({ read, head: [block()], blocks: [] } as never);
  const response = (id: string) => ({
    read,
    data: {
      entryId: id,
      decisionId: decision,
      author,
      createdMs: id === retry ? time + 930000 : time,
      origin: 'native',
      status: 'active',
      contentCid: doc.contentCid,
      manifestHash: doc.manifestHash
    }
  });
  const lookup = jest
    .spyOn(gateway, 'read')
    .mockImplementation(
      async (path) => response(path.split('/').pop()!) as never
    );
  const mirror = WavesChainMirrorDb.prototype;
  jest.spyOn(mirror, 'loadState').mockResolvedValue({
    ...EMPTY_MIRROR_STATE,
    network: read.network,
    indexHeight: 100
  });
  const target = jest
    .spyOn(mirror, 'nativeEntryContext')
    .mockResolvedValue(context);
  const holds = jest.spyOn(mirror, 'heldEntries').mockResolvedValue(new Map());
  jest.spyOn(mirror, 'findDocument').mockResolvedValue(null);
  const save = jest.spyOn(mirror, 'saveDocument').mockResolvedValue(undefined);
  const fetch = jest
    .spyOn(gateway, 'getDocument')
    .mockResolvedValue(Buffer.from(doc.bytes));
  jest
    .spyOn(chainIdResolver, 'toChainIds')
    .mockResolvedValue(new Map([[site, wave]]));
  jest
    .spyOn(chainIdResolver, 'toSiteIds')
    .mockImplementation(async (kind) =>
      kind === 'competition'
        ? new Map([[decision, competition]])
        : new Map([[author, 'p']])
    );
  const execute = jest.fn(async (sql: string) =>
    sql.includes('competitions') ? [{ id: competition }] : []
  );
  jest.mocked(dbSupplier).mockReturnValue({ execute } as never);
  const viewer = { author_blocked: false, drop_hidden: false };
  jest
    .spyOn(contentModerationDb, 'getPresentations')
    .mockImplementation(
      async (rows) =>
        Object.fromEntries(
          rows.map(({ id }) => [
            id,
            { moderation: { status: 'VISIBLE', can_view: true }, viewer }
          ])
        ) as never
    );
  const screen = jest
    .spyOn(moderation, 'canDisplaySubmission')
    .mockResolvedValue(true);
  jest.mocked(assertWaveVisible).mockResolvedValue({ id: site } as never);
  const request = { params: { id: site }, res: { setHeader: jest.fn() } };
  const invoke = () => handleGetWavePendingEntriesV2(request as never);
  return {
    feed,
    lookup,
    response,
    save,
    screen,
    holds,
    target,
    viewer,
    fetch,
    execute,
    invoke,
    request
  };
}

function mirroredRanking() {
  const draft = aDecisionDoc({}, { time_lock_ms: null });
  return nativeCompetitionRecord(
    {
      ...draft,
      participation: { ...draft.participation, required_media: [] }
    } as never,
    {
      id: competition,
      waveId: site,
      chainId: decision,
      configVersion: 2,
      createdAt: time,
      now: time
    }
  );
}

it('accepts a native ranking after its actual configuration and mirror decoding', async () => {
  const c = mirroredRanking();
  const stored = JSON.stringify(c.participation_config);
  const db = new WavesChainMirrorDb(
    () =>
      ({
        oneOrNull: async () => ({
          wave_id: site,
          participation_config: stored,
          main_stage: 0
        }),
        execute: async () => []
      }) as never
  );
  const restored = await db.nativeEntryContext(competition, []);
  expect(restored?.participation.anonymous_submissions).toBe(false);
  const { invoke, target } = ranking({
    policy: { ...c, participation_config: stored }
  });
  target.mockResolvedValue(restored);
  expect((await invoke()).data[0]).toMatchObject({
    rating: 0,
    real_time_rating: -17
  });
});

it('skips all optional policy reads above the three Decision bound', async () => {
  const { lookup } = ranking();
  const c = mirroredRanking();
  const decisions = new Map(
    [1, 2, 3, 4].map((n) => [chainId(n), { ...c, chain_id: chainId(n) }])
  );
  const allowed = await verifiedRankings(
    decisions,
    wave,
    { ...read, at: 'head', slot: 1, time },
    Date.now() + 1000
  );
  expect(allowed.size).toBe(0);
  expect(lookup).not.toHaveBeenCalled();
});

it('stops at the 500ms policy deadline even if the gateway does not answer', async () => {
  jest.useFakeTimers();
  try {
    const { lookup } = ranking();
    lookup.mockImplementation(() => new Promise(() => {}));
    const c = { ...mirroredRanking(), chain_id: decision };
    const pending = verifiedRankings(
      new Map([[decision, c]]),
      wave,
      { ...read, at: 'head', slot: 1, time },
      Date.now() + 1000
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    const done = jest.fn();
    const receipt = pending.then(done);
    await jest.advanceTimersByTimeAsync(499);
    expect(done).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await receipt;
    expect(done).toHaveBeenCalledWith(new Set());
  } finally {
    jest.useRealTimers();
  }
});

const participation = { group_id: null, anonymous_submissions: false };
function ranking(
  options: {
    policy?: Record<string, unknown>;
    native?: Record<string, unknown>;
    nativeWave?: Record<string, unknown>;
    stamp?: Record<string, unknown>;
    waveFields?: Record<string, unknown>;
    values?: Record<string, unknown>;
  } = {}
) {
  const mocks = fixture();
  jest.mocked(assertWaveVisible).mockResolvedValue({
    id: site,
    is_direct_message: false,
    parent_wave_id: null,
    visibility_group_id: null,
    ...options.waveFields
  } as never);
  mocks.target.mockResolvedValue({ ...context, participation });
  const published = {
    id: competition,
    type: 'RANK',
    execution_mode: 'DISABLED',
    legacy_wave_id: null,
    chain_id: decision,
    config_version: 2,
    participation_config: JSON.stringify(participation),
    voting_config: { group_id: null },
    decision_config: { time_lock_ms: null },
    presentation_config: [],
    ...options.policy
  };
  mocks.execute.mockImplementation(async (sql: string) =>
    sql.includes('competitions') ? [published] : []
  );
  const native = {
    decisionId: decision,
    waveId: wave,
    origin: 'native',
    status: 'published',
    configVersion: 2,
    kind: 'rank',
    frozen: true,
    livePauses: 0,
    submitGroup: { groupId: chainId(0), version: 0 },
    voteGroup: { groupId: chainId(0), version: 0 },
    config: aDecisionConfig({ timeLock: '0' }),
    ...options.native
  };
  mocks.lookup.mockImplementation(async (path) => {
    if (path === '/v1/waves/' + wave)
      return {
        read,
        data: {
          waveId: wave,
          status: 'open',
          membersOnly: false,
          readGroup: { groupId: chainId(0), version: 0 },
          ...options.nativeWave
        }
      } as never;
    if (path === '/v1/decisions/' + decision)
      return { read: { ...read, ...options.stamp }, data: native } as never;
    return {
      read,
      data: {
        ...mocks.response(entry).data,
        score: '0',
        total: '-17',
        ...options.values
      }
    } as never;
  });
  return mocks;
}

it('binds both weights to the public native Decision and removes them together on rollback', async () => {
  const { invoke, lookup, feed } = ranking();
  const rows = (await invoke()).data;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ rating: 0, real_time_rating: -17 });
  expect(rows[0]).not.toHaveProperty('rank');
  expect(lookup).toHaveBeenCalledTimes(3);
  feed.mockResolvedValue({
    read: { ...read, root: chainId('cc') },
    blocks: [],
    head: []
  } as never);
  expect((await invoke()).data).toEqual([]);
});

it.each([
  { waveFields: { visibility_group_id: 'members' } },
  { waveFields: { parent_wave_id: uuid(1) } },
  { policy: { type: 'APPROVE' } },
  { policy: { chain_id: chainId(241) } },
  { policy: { legacy_wave_id: site } },
  { policy: { execution_mode: 'LIVE' } },
  {
    policy: {
      presentation_config: [{ data_key: 'hide_score', data_value: 'true' }]
    }
  },
  { policy: { voting_config: { group_id: 'members' } } },
  { policy: { voting_config: 'invalid' } },
  {
    policy: {
      participation_config: { ...participation, anonymous_submissions: true }
    }
  },
  { policy: { decision_config: { time_lock_ms: 1000 } } },
  { policy: { decision_config: { time_lock_ms: 0, aggregate_only: true } } },
  { native: { decisionId: chainId('aa') } },
  { native: { waveId: chainId('ff') } },
  { nativeWave: { membersOnly: true } },
  { nativeWave: { status: 'closed' } },
  { nativeWave: { waveId: chainId(1) } },
  { nativeWave: { readGroup: { groupId: chainId(1), version: 1 } } },
  { stamp: { stale: true } },
  { native: { frozen: false } },
  { native: { livePauses: 1 } },
  { native: { configVersion: 3 } },
  { native: { origin: 'imported' } },
  { native: { status: 'closed' } },
  { native: { voteGroup: { groupId: chainId(3) } } },
  { native: { submitGroup: null } },
  { native: { config: aDecisionConfig() } },
  { native: { config: aDecisionConfig({ kind: 2, timeLock: '0' }) } },
  { stamp: { root: chainId('ff') } },
  { stamp: { at: 'finalized' } },
  { stamp: { network: chainId('fc') } },
  { stamp: { headHeight: 102 } },
  { stamp: { finalizedHeight: 101 } },
  { values: { total: 1.2 } },
  { values: { score: '9007199254740992' } },
  { values: { score: null } }
])(
  'keeps the authorized preview without either weight on a policy or snapshot mismatch %#',
  async (options) => {
    const { invoke } = ranking(options);
    const rows = (await invoke()).data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('rating');
    expect(rows[0]).not.toHaveProperty('real_time_rating');
  }
);

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});
it('does not request weights for a blocked or withheld preview', async () => {
  const { invoke, viewer, lookup, screen } = ranking();
  viewer.drop_hidden = true;
  expect((await invoke()).data).toEqual([]);
  viewer.drop_hidden = false;
  screen.mockResolvedValueOnce(false);
  expect((await invoke()).data).toEqual([]);
  expect(lookup.mock.calls.map(([path]) => path)).toEqual([
    '/v1/entries/' + entry,
    '/v1/entries/' + entry
  ]);
});

it('keeps a preview if the optional Decision read becomes unavailable', async () => {
  const { invoke, lookup, response } = ranking();
  const current = response(entry);
  lookup.mockResolvedValueOnce({
    ...current,
    data: { ...current.data, total: '0', score: '0' }
  } as never);
  lookup.mockRejectedValueOnce(new Error('Unavailable'));
  const rows = (await invoke()).data;
  expect(rows).toHaveLength(1);
  expect(rows[0]).not.toHaveProperty('rating');
  expect(rows[0]).not.toHaveProperty('real_time_rating');
});

it('returns a read-only preview then removes it on a reorg', async () => {
  const { invoke, request, feed, save } = fixture();
  expect(await invoke()).toEqual({
    wave_id: site,
    root: read.root,
    height: 101,
    data: [
      {
        chain_id: entry,
        competition_id: competition,
        author_handle: 'Alice',
        created_at: time,
        title: 'An entry',
        text: 'hello',
        image_url: null
      }
    ]
  });
  expect(request.res.setHeader).toHaveBeenCalledWith(
    'Cache-Control',
    'private, no-store'
  );
  expect(save).not.toHaveBeenCalled();
  feed.mockResolvedValue({
    read: { ...read, root: chainId('cb') },
    head: [],
    blocks: []
  } as never);
  expect((await invoke()).data).toEqual([]);
});
it('keeps distinct retries of the same title, even after finality, until the site row arrives', async () => {
  const { feed, target } = fixture();
  feed.mockResolvedValue({
    read: { ...read, finalizedHeight: 101 },
    blocks: [block(), block(), block(retry, time + 930000)],
    head: []
  } as never);
  expect((await pendingEntries(site, {})).data.map((x) => x.chain_id)).toEqual([
    retry,
    entry
  ]);
  target.mockResolvedValue({ ...context, existing: new Set([entry]) });
  expect((await pendingEntries(site, {})).data.map((x) => x.chain_id)).toEqual([
    retry
  ]);
});
it('recognizes same-block vote last writers only at the creation time', async () => {
  const { feed } = fixture();
  feed.mockResolvedValue({
    read,
    blocks: [],
    head: [block(entry, time, '0x0606')]
  } as never);
  expect((await pendingEntries(site, {})).data).toHaveLength(1);
  feed.mockResolvedValue({
    read,
    blocks: [],
    head: [block(entry, time + 1, '0x0606')]
  } as never);
  expect((await pendingEntries(site, {})).data).toEqual([]);
});
it('checks visibility before reading the feed', async () => {
  const { invoke, feed } = fixture();
  jest.mocked(assertWaveVisible).mockRejectedValueOnce(new Error('restricted'));
  await expect(invoke()).rejects.toThrow('restricted');
  expect(feed).not.toHaveBeenCalled();
});
it('fails closed on incomplete or inconsistent roots', async () => {
  const { invoke, feed, lookup, response } = fixture();
  feed.mockResolvedValueOnce({ read, head: null, blocks: [] } as never);
  await expect(invoke()).rejects.toThrow('Network submissions unavailable');
  const valid = response(entry);
  lookup.mockResolvedValueOnce(valid as never);
  expect((await invoke()).data.map((item) => item.chain_id)).toEqual([entry]);
  lookup.mockResolvedValueOnce({
    ...valid,
    read: { ...valid.read, root: chainId('ab') }
  } as never);
  await expect(invoke()).rejects.toThrow('Network submissions unavailable');
  lookup.mockResolvedValueOnce({
    ...valid,
    data: { ...valid.data, decisionId: chainId('d2') }
  } as never);
  await expect(invoke()).rejects.toThrow('Network submissions unavailable');
});
it('scopes the 64-entry budget to published Decisions in the requested Wave', async () => {
  const { invoke, feed, lookup } = fixture();
  const other = chainId('d2');
  jest.mocked(chainIdResolver.toSiteIds).mockImplementation(async (kind) =>
    kind === 'competition'
      ? new Map([
          [decision, competition],
          [other, uuid(3)]
        ])
      : new Map([[author, 'p']])
  );
  const unrelated = Array.from({ length: 64 }, (_, i) =>
    block(chainId(100 + i), time, '0x0604', other)
  );
  feed.mockResolvedValueOnce({
    read,
    blocks: unrelated,
    head: [block()]
  } as never);
  expect((await invoke()).data.map((item) => item.chain_id)).toEqual([entry]);
  expect(lookup).toHaveBeenCalledTimes(1);
  lookup.mockClear();
  feed.mockResolvedValueOnce({
    read,
    blocks: [],
    head: Array.from({ length: 65 }, (_, i) => block(chainId(100 + i)))
  } as never);
  await expect(invoke()).rejects.toThrow('Network submissions unavailable');
  expect(lookup).not.toHaveBeenCalled();
});
it('bounds the network scan before alias or entry lookups', async () => {
  const { invoke, feed, lookup } = fixture();
  const many = block();
  many.records = Array(1025).fill(many.records[0]);
  feed.mockResolvedValueOnce({ read, blocks: [], head: [many] } as never);
  await expect(invoke()).rejects.toThrow('Network submissions unavailable');
  expect(chainIdResolver.toSiteIds).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});
it('withholds unverified, anonymous, held, blocked, hidden and unscreened entries', async () => {
  const { invoke, fetch, target, holds, screen, viewer } = fixture();
  fetch.mockResolvedValueOnce(Buffer.from([1]));
  expect((await invoke()).data).toEqual([]);
  target.mockResolvedValueOnce({ ...context, signatureRequired: true });
  expect((await invoke()).data).toEqual([]);
  target.mockResolvedValueOnce({
    ...context,
    participation: { anonymous_submissions: true }
  });
  expect((await invoke()).data).toEqual([]);
  holds.mockResolvedValueOnce(new Map([[entry, {}]]) as never);
  expect((await invoke()).data).toEqual([]);
  screen.mockResolvedValueOnce(false);
  expect((await invoke()).data).toEqual([]);
  viewer.author_blocked = true;
  expect((await invoke()).data).toEqual([]);
  viewer.author_blocked = false;
  viewer.drop_hidden = true;
  expect((await invoke()).data).toEqual([]);
  expect(screen).toHaveBeenCalledTimes(1);
});

it.each([
  { indexHeight: null },
  { indexHeight: 0 },
  { fullRunning: true },
  { network: chainId('cd') },
  { lastError: 'interrupted' }
])(
  'waits for a usable mirror and recovers without restarting: %j',
  async (unavailable) => {
    const { invoke, feed, save } = fixture();
    jest.mocked(WavesChainMirrorDb.prototype.loadState).mockResolvedValueOnce({
      ...EMPTY_MIRROR_STATE,
      network: read.network,
      indexHeight: 100,
      ...unavailable
    });
    await expect(invoke()).rejects.toThrow('Network submissions unavailable');
    expect(feed).not.toHaveBeenCalled();
    expect((await invoke()).data.map((item) => item.chain_id)).toEqual([entry]);
    expect(save).not.toHaveBeenCalled();
  }
);
