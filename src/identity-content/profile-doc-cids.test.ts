import { ChainFeedBlock } from '@/chain-gateway/chain-gateway.types';
import {
  KEEP_REPLACED_MS,
  ProfileDocHistory,
  readProfileDocHistory
} from './profile-doc-cids';
import { rawCidOf } from './raw-cid';

const DAY = 24 * 60 * 60 * 1000;
const ALICE = `0x${'a1'.repeat(32)}`;
const BOB = `0x${'b2'.repeat(32)}`;

/** The chain's hex form of a made-up document's CID. */
function docHex(text: string): string {
  const digest = require('node:crypto')
    .createHash('sha256')
    .update(text)
    .digest('hex');
  return `0x01551220${digest}`;
}

function profileRecord(principal: string, version: number, cidHex: string) {
  return {
    family: '0x0104',
    name: 'Profile',
    key: `0x0104${principal.slice(2)}`,
    value: '0x01',
    keyFields: { principalId: principal },
    valueFields: { version, docCid: cidHex }
  };
}

function block(
  height: number,
  time: number,
  records: unknown[]
): ChainFeedBlock {
  return {
    height,
    slot: height,
    root: '0x',
    time,
    complete: true,
    records: records as ChainFeedBlock['records']
  };
}

function page(from: number, through: number, blocks: ChainFeedBlock[]) {
  return {
    from,
    through,
    next: through + 1,
    blocks,
    nextHeight: through + 1,
    atHead: false
  };
}

const atHead = (from: number) => ({
  from,
  through: from - 1,
  next: from,
  blocks: [],
  nextHeight: from,
  atHead: true
});

describe('ProfileDocHistory', () => {
  const now = 100 * DAY;
  const change = (
    principal: string,
    height: number,
    cid: string | null,
    time = height
  ) => ({
    height,
    time_ms: time,
    principal,
    version: height,
    doc_cid: cid
  });

  it('keeps live documents and those replaced in the last 30 days', () => {
    const history = new ProfileDocHistory();
    history.apply(change(ALICE, 1, 'bafy-a1', 1));
    history.apply(change(BOB, 1, 'bafy-b1', 1));
    // Alice replaces hers 40 days ago, then again 10 days ago.
    history.apply(change(ALICE, 2, 'bafy-a2', now - 40 * DAY));
    history.apply(change(ALICE, 3, 'bafy-a3', now - 10 * DAY));
    // Bob erases his 5 days ago.
    history.apply(change(BOB, 4, null, now - 5 * DAY));

    const keep = history.toKeep(now);
    expect(keep.live).toEqual(['bafy-a3']);
    expect(keep.replaced.sort((a, b) => a.localeCompare(b))).toEqual([
      'bafy-a2',
      'bafy-b1'
    ]);
    // a1 was replaced 40 days ago.
    expect(keep.expired).toBe(1);
    expect(history.identities).toBe(1);
    expect(history.throughHeight).toBe(4);
  });

  it('keeps a replaced document exactly 30 days', () => {
    const history = new ProfileDocHistory();
    history.apply(change(ALICE, 1, 'bafy-old', 0));
    history.apply(change(ALICE, 2, 'bafy-new', 1_000));
    expect(history.toKeep(1_000 + KEEP_REPLACED_MS).replaced).toEqual([
      'bafy-old'
    ]);
    expect(history.toKeep(1_001 + KEEP_REPLACED_MS).replaced).toEqual([]);
  });
});

describe('readProfileDocHistory', () => {
  it('reads Profile writes to the head and answers where to go on', async () => {
    const first = docHex('first document');
    const second = docHex('second document');
    const getChanges = jest
      .fn()
      .mockResolvedValueOnce(
        page(100, 101, [
          block(100, 1_000, [profileRecord(ALICE, 1, first)]),
          block(101, 2_000, [
            profileRecord(BOB, 1, second),
            // Another family in the same block is not a Profile write.
            { ...profileRecord(BOB, 9, first), family: '0x0105' }
          ])
        ])
      )
      .mockResolvedValueOnce(atHead(102));
    const history = new ProfileDocHistory();

    const read = await readProfileDocHistory({ getChanges }, 100, history);

    expect(read).toEqual({ nextHeight: 102, atHead: true });
    expect(getChanges).toHaveBeenNthCalledWith(1, 100, {
      limit: 20,
      families: ['0x0104']
    });
    expect(
      history.toKeep(3_000).live.sort((a, b) => a.localeCompare(b))
    ).toEqual(
      [
        rawCidOf(Buffer.from('first document')),
        rawCidOf(Buffer.from('second document'))
      ].sort((a, b) => a.localeCompare(b))
    );
  });

  it('stops at its deadline with the height to read next', async () => {
    const getChanges = jest.fn();
    const read = await readProfileDocHistory(
      { getChanges },
      100,
      new ProfileDocHistory(),
      { deadline: 1, now: () => 2 }
    );
    expect(read).toEqual({ nextHeight: 100, atHead: false });
    expect(getChanges).not.toHaveBeenCalled();
  });
});
