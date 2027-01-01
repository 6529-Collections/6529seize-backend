import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import { CLOUDFRONT_LINK } from '@/constants/media';
import { chainId, uuid } from '@/tests/fixtures/waves-chain-mirror.fixture';
import { aWaveDoc } from '@/tests/fixtures/waves-chain-mirror.objects.fixture';
import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { prePublicationModerationService as moderation } from '@/content-moderation/pre-publication-moderation.service';
import {
  WavesChainMirrorDb,
  EMPTY_MIRROR_STATE
} from '@/waves-chain-mirror/waves-chain-mirror.db';
import { WavesChainObjectsDb } from '@/waves-chain-mirror/waves-chain-mirror.objects.db';
import { docCid } from '@/waves-chain-mirror/waves-chain-mirror.docs';
import { wavesApiDb } from './waves.api.db';
import { assertWaveVisible } from './wave-rep.handlers';
import { handleGetCompletedWaveV2 } from './wave-revision.handler';

jest.mock('@/waves-chain-index/waves-chain-mapping', () => ({
  ...jest.requireActual('@/waves-chain-index/waves-chain-mapping'),
  expectedChainNetwork: () => chainId('ab')
}));
jest.mock('@/waves-freeze/waves-freeze', () => ({
  ...jest.requireActual('@/waves-freeze/waves-freeze'),
  isWavesSwitchedOn: () => true
}));
jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(async () => undefined)
}));
jest.mock('./wave-rep.handlers', () => ({ assertWaveVisible: jest.fn() }));

const wave = chainId('cb'),
  controller = chainId('a1'),
  parent = chainId('cc'),
  author = uuid(8);
const stamp = {
  network: chainId('ab'),
  at: 'head',
  root: chainId('ca'),
  height: 101,
  headHeight: 101,
  finalizedHeight: 100
};
const site = {
  id: wave,
  created_by: author,
  description_drop_id: uuid(9),
  visibility_group_id: null,
  parent_wave_id: null,
  is_direct_message: false
};
function fixture(parentId: string | null = null) {
  const bytes = Buffer.from(
    JSON.stringify(aWaveDoc({ parent_wave: parentId }))
  );
  const policy = {
    waveId: wave,
    legacyId: null,
    type: 'chat',
    status: 'open',
    controller,
    origin: 'native',
    membersOnly: false,
    readGroup: { groupId: chainId(0), version: 0 },
    policyVersion: 1,
    metadataCid: docCid(bytes)
  };
  const block = {
    complete: true,
    records: [
      {
        family: '0x0502',
        value: '0x01',
        keyFields: { waveId: wave, version: 1 },
        writer: { kind: 'tx', txId: chainId('bb'), opType: '0x0501' }
      }
    ]
  };
  const read = { ...stamp };
  const lookup = jest.spyOn(gateway, 'read').mockImplementation(
    async (path) =>
      ({
        read,
        data: path.includes('/rights/')
          ? { waveId: parent, principalId: controller, isManager: true }
          : path.endsWith(parent)
            ? { ...policy, waveId: parent }
            : policy
      }) as never
  );
  const feed = jest
    .spyOn(gateway, 'getCompletedChanges')
    .mockResolvedValue({ read, head: [block], blocks: [] } as never);
  jest
    .spyOn(gateway, 'getHead')
    .mockResolvedValue({ ...read, ready: true } as never);
  const mirror = WavesChainMirrorDb.prototype,
    objects = WavesChainObjectsDb.prototype;
  jest.spyOn(mirror, 'loadState').mockResolvedValue({
    ...EMPTY_MIRROR_STATE,
    network: read.network,
    indexHeight: 100
  });
  const record = jest
    .spyOn(objects, 'mirroredWaves')
    .mockResolvedValue(new Map());
  const hold = jest.spyOn(objects, 'descriptionHold').mockResolvedValue(null);
  jest.spyOn(mirror, 'findDocument').mockResolvedValue(null);
  const save = jest.spyOn(mirror, 'saveDocument').mockResolvedValue(undefined);
  const fetch = jest.spyOn(gateway, 'getDocument').mockResolvedValue(bytes);
  jest
    .spyOn(chainIdResolver, 'toSiteIds')
    .mockResolvedValue(new Map([[controller, author]]));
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
  const find = jest.spyOn(wavesApiDb, 'findWaveById').mockResolvedValue(null);
  const visible = jest
    .mocked(assertWaveVisible)
    .mockResolvedValue({ ...site, id: parent } as never);
  const request = { params: { id: wave }, res: { setHeader: jest.fn() } };
  const invoke = () => handleGetCompletedWaveV2(request as never);
  return {
    invoke,
    request,
    find,
    visible,
    screen,
    viewer,
    save,
    fetch,
    feed,
    lookup,
    read,
    record,
    hold,
    policy
  };
}
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});
it('shows only the verified creation receipt before the first site row and clears it on rollback', async () => {
  const { invoke, save, request, feed, read } = fixture();
  expect(await invoke()).toEqual({
    wave_id: wave,
    chain_id: wave,
    policy_version: 1,
    root: read.root,
    height: 101,
    site_state: 'CREATING'
  });
  expect(request.res.setHeader).toHaveBeenCalledWith(
    'Cache-Control',
    'private, no-store'
  );
  expect(save).not.toHaveBeenCalled();
  feed.mockResolvedValue({ read, blocks: [], head: [] } as never);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
});
it('restores the previous version on a same-height reorg without projecting unreviewed metadata', async () => {
  const { invoke, find, record, policy, read, visible } = fixture();
  find.mockResolvedValue(site as never);
  visible.mockResolvedValue(site as never);
  record.mockResolvedValue(
    new Map([
      [
        wave,
        {
          waveId: wave,
          written: JSON.stringify([
            1,
            policy.metadataCid,
            controller,
            'open',
            null,
            null,
            null
          ])
        }
      ]
    ]) as never
  );
  policy.policyVersion = 2;
  expect(await invoke()).toEqual({
    wave_id: wave,
    chain_id: wave,
    policy_version: 2,
    root: read.root,
    height: 101,
    site_state: 'UPDATING'
  });
  policy.policyVersion = 1;
  read.root = chainId('ef');
  expect(await invoke()).toMatchObject({
    policy_version: 1,
    root: read.root,
    site_state: 'CURRENT'
  });
  policy.metadataCid = docCid(Buffer.from('changed'));
  await expect(invoke()).rejects.toThrow('Wave revision unavailable');
});
it('requires a visible top-level public parent and confirmed creator management', async () => {
  const { invoke, visible, lookup } = fixture(parent);
  await expect(invoke()).resolves.toMatchObject({ site_state: 'CREATING' });
  expect(lookup).toHaveBeenCalledWith(
    '/v1/waves/' + parent + '/rights/' + controller,
    {},
    expect.objectContaining({ at: 'head' })
  );
  visible.mockResolvedValueOnce({
    ...site,
    id: parent,
    visibility_group_id: uuid(3)
  } as never);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  visible.mockResolvedValueOnce({
    ...site,
    id: parent,
    parent_wave_id: uuid(4)
  } as never);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  lookup.mockResolvedValueOnce(null);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
});
it('does not resurrect a removed or hidden Wave when the mirror still remembers it', async () => {
  const { invoke, record } = fixture();
  record.mockResolvedValue(
    new Map([[wave, { waveId: wave, written: '[1]' }]]) as never
  );
  await expect(invoke()).rejects.toThrow('Wave unavailable');
});
it('denies both missing and existing private Waves without reading their document', async () => {
  const { invoke, policy, find, fetch } = fixture();
  policy.readGroup.groupId = chainId('12');
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  policy.readGroup.groupId = chainId(0);
  find.mockResolvedValueOnce({
    ...site,
    visibility_group_id: uuid(11)
  } as never);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  find.mockResolvedValueOnce({ ...site, is_direct_message: true } as never);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  expect(fetch).not.toHaveBeenCalled();
});
it('fails closed on holds, moderation, bad content, missing writer proof and inconsistent roots', async () => {
  const { invoke, screen, hold, fetch, feed, read, viewer } = fixture();
  hold.mockResolvedValueOnce({ reason: 'held' } as never);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  screen.mockResolvedValueOnce(false);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  viewer.author_blocked = true;
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  viewer.author_blocked = false;
  fetch.mockResolvedValueOnce(Buffer.from('tampered'));
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  feed.mockResolvedValueOnce({
    read,
    head: [{ complete: true, records: [] }],
    blocks: []
  } as never);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  feed.mockResolvedValueOnce({
    read: { ...read, root: chainId('ac') },
    head: [],
    blocks: []
  } as never);
  await expect(invoke()).rejects.toThrow('Wave revision unavailable');
});

function displayFixture(name = 'Reviewed title') {
  const state = fixture();
  const id = uuid(44);
  const key = 'waves/author_' + author + '/' + id + '.png';
  const picture = CLOUDFRONT_LINK + '/' + key;
  const bytes = Buffer.from(JSON.stringify(aWaveDoc({ name, picture })));
  state.fetch.mockResolvedValue(bytes);
  const policy = Object.assign(state.policy, {
    adminGroup: { groupId: chainId(0), version: 0 },
    postGroup: { groupId: chainId(0), version: 0 },
    metadataCid: docCid(bytes)
  });
  const upload = {
    id,
    public_key: key,
    public_url: picture,
    declared_mime_type: 'image/png',
    profile_id: author,
    source: 'wave',
    purpose: 'chat',
    status: 'ready',
    sanitizer_enqueued_at: 1,
    completed_at: 2
  };
  const media = jest
    .spyOn(dropMediaUploadsDb, 'findById')
    .mockResolvedValue(upload as never);
  return { ...state, policy, picture, upload, media };
}

it('shows validated name and sanitized image only under a current public policy', async () => {
  const { invoke, picture, policy, screen, media } = displayFixture();
  expect(await invoke()).toEqual({
    wave_id: wave,
    chain_id: wave,
    policy_version: 1,
    height: 101,
    root: stamp.root,
    site_state: 'CREATING',
    name: 'Reviewed title',
    picture
  });
  expect(screen).toHaveBeenCalledWith(
    expect.objectContaining({
      title: 'Reviewed title',
      authorProfileId: author
    })
  );
  policy.adminGroup.groupId = chainId('ab');
  expect(await invoke()).not.toHaveProperty('name');
  expect(media).toHaveBeenCalledTimes(1);
  policy.adminGroup.groupId = chainId(0);
  screen.mockResolvedValueOnce(false);
  await expect(invoke()).rejects.toThrow('Wave unavailable');
  expect(media).toHaveBeenCalledTimes(1);
});
function updatingFixture() {
  const state = displayFixture();
  const { policy, find, visible, record } = state;
  find.mockResolvedValue(site as never);
  visible.mockResolvedValue(site as never);
  const before = docCid(Buffer.from('previous document'));
  record.mockResolvedValue(
    new Map([
      [
        wave,
        {
          waveId: wave,
          written: JSON.stringify([
            1,
            before,
            controller,
            'open',
            null,
            null,
            null
          ])
        }
      ]
    ]) as never
  );
  policy.policyVersion = 2;
  return { ...state, before };
}

it.each([{ height: 102, headHeight: 102 }, { root: chainId('ce') }])(
  'rejects a changed final policy stamp and retries at the new head %j',
  async (change) => {
    const { invoke, policy, lookup, read } = updatingFixture();
    const next = { ...read, ...change };
    lookup
      .mockResolvedValueOnce({ data: policy, read } as never)
      .mockResolvedValueOnce({ data: policy, read: next } as never);
    await expect(invoke()).rejects.toThrow('Wave revision unavailable');
    Object.assign(read, next);
    expect(await invoke()).toMatchObject({
      site_state: 'UPDATING',
      root: next.root,
      height: next.height
    });
  }
);

it('uses the fresh stamp on rollback even if the readiness height has a floor', async () => {
  const { invoke, read } = updatingFixture();
  jest.mocked(gateway.getHead).mockResolvedValue({
    ...read,
    ready: true,
    headHeight: read.height + 1
  } as never);
  expect(await invoke()).toMatchObject({
    height: read.height,
    root: read.root
  });
});

it('removes pending name and picture after the branch reverts an edit', async () => {
  const { invoke, policy, read, picture, before } = updatingFixture();
  expect(await invoke()).toMatchObject({
    name: 'Reviewed title',
    picture,
    site_state: 'UPDATING'
  });
  policy.policyVersion = 1;
  policy.metadataCid = before;
  read.root = chainId('cd');
  expect(await invoke()).toEqual({
    wave_id: wave,
    chain_id: wave,
    policy_version: 1,
    height: 101,
    root: read.root,
    site_state: 'CURRENT'
  });
});
it.each([
  { status: 'processing' },
  { source: 'drop' },
  { purpose: 'decision_entry' },
  { profile_id: uuid(3) },
  { sanitizer_enqueued_at: null },
  { wave_id: uuid(4) },
  { public_key: 'other' },
  { declared_mime_type: 'text/html' }
])('withholds unsupported image evidence %j', async (patch) => {
  const { invoke, media, upload } = displayFixture();
  media.mockResolvedValueOnce({ ...upload, ...patch } as never);
  const result = await invoke();
  expect(result.name).toBe('Reviewed title');
  expect(result).not.toHaveProperty('picture');
});
it.each(['<img>', 'unsafe\u202etitle', 'name\nwith break'])(
  'withholds unsafe title %j',
  async (name) => {
    const { invoke, media } = displayFixture(name);
    expect(await invoke()).not.toHaveProperty('name');
    expect(media).not.toHaveBeenCalled();
  }
);
