import {
  ChainGatewayError,
  cidHex
} from '@/chain-gateway/chain-gateway.client';
import { ChainFeedBlock } from '@/chain-gateway/chain-gateway.types';
import { RELAUNCH_ALLOWED_ENV } from '@/identity-chain-mirror/identity-chain-mirror.service';
import { encodeTestProfileDoc } from '@/tests/fixtures/profile-cms-chain.fixture';
import { PinOutcome, RawBlock } from './ipfs-add-pinner';
import {
  ADD_RESERVE_MS,
  IdentityContentWatcher,
  MAX_PIN_ATTEMPTS,
  OUTAGE_WAIT_MS,
  PIN_MIN_MS,
  PROFILE_DOCS_WATCH,
  problemStatus,
  REARM_FAILED_MS,
  RETRY_AFTER_MS,
  WatcherDb
} from './identity-content-watcher';
import { WatchPosition } from './identity-content.db';
import { KEEP_REPLACED_MS } from './profile-doc-cids';
import { rawCidOf } from './raw-cid';

jest.mock('@/identity-chain-mirror/identity-chain-mirror.service', () => ({
  RELAUNCH_ALLOWED_ENV: 'IDENTITY_CHAIN_MIRROR_RELAUNCH_ALLOWED'
}));

// Made-up principals and network.
const ALICE = `0x${'a1'.repeat(32)}`;
const BOB = `0x${'b2'.repeat(32)}`;
const NET = 'made-up-net';
const NOW = 1_800_000_000_000;
const RETRY = { maxAttempts: MAX_PIN_ATTEMPTS, retryAfterMs: RETRY_AFTER_MS };

const docOf = (principal: string, bio: string) =>
  encodeTestProfileDoc({ principal, version: 1, fields: { bio } });

const first = docOf(ALICE, 'First made-up document.');
const second = docOf(BOB, 'Second made-up document.');

function profileRecord(principal: string, version: number, hex: string) {
  return {
    family: '0x0104',
    name: 'Profile',
    key: `0x0104${principal.slice(2)}`,
    value: '0x01',
    keyFields: { principalId: principal },
    valueFields: { version, docCid: hex }
  };
}

function block(height: number, records: unknown[]): ChainFeedBlock {
  return {
    height,
    slot: height,
    root: '0x',
    time: height * 1_000,
    complete: true,
    records: records as ChainFeedBlock['records']
  };
}

const page = (from: number, through: number, blocks: ChainFeedBlock[]) => ({
  from,
  through,
  next: through + 1,
  blocks,
  nextHeight: through + 1,
  atHead: false
});

const atHead = (from: number) => ({
  from,
  through: from - 1,
  next: from,
  blocks: [],
  nextHeight: from,
  atHead: true
});

function fakeDb(
  opts: {
    saved?: WatchPosition | null;
    pending?: string[];
    blocked?: string[];
  } = {}
) {
  const connection = { connection: 'tx' };
  const db = {
    getWatchPosition: jest.fn(async () => opts.saved ?? null),
    setWatchPosition: jest.fn(async () => undefined),
    setWatchError: jest.fn(async () => undefined),
    applyNamed: jest.fn(async () => undefined),
    pendingPins: jest.fn(async () => opts.pending ?? []),
    markPinned: jest.fn(async () => undefined),
    markProblem: jest.fn(async () => undefined),
    deferPins: jest.fn(async () => undefined),
    rearmFailed: jest.fn(async () => undefined),
    release: jest.fn(async () => undefined),
    blockedOf: jest.fn(
      async (cids: readonly string[]) =>
        new Set(cids.filter((cid) => (opts.blocked ?? []).includes(cid)))
    ),
    executeNativeQueriesInTransaction: jest.fn(
      async (work: (c: unknown) => Promise<unknown>) => work(connection)
    )
  };
  return { db, connection };
}

function gateway(parts: Record<string, unknown> = {}) {
  return {
    getHead: jest.fn(async () => ({ network: NET })),
    getChanges: jest.fn().mockResolvedValue(atHead(10)),
    getDocument: jest.fn(),
    getMembership: jest.fn(async () => ({ import: { startHeight: 43511 } })),
    ...parts
  };
}

const recordingPinner = (answer?: (block: RawBlock) => PinOutcome) => {
  const sent: string[] = [];
  return {
    sent,
    pin: jest.fn(async (blocks: readonly RawBlock[]) =>
      blocks.map((it) => {
        sent.push(it.cid);
        return answer ? answer(it) : { cid: it.cid, status: 'pinned' as const };
      })
    )
  };
};

function watcher(
  db: unknown,
  gw: unknown,
  pinner: unknown = null,
  now: (() => number) | undefined = () => NOW
) {
  return new IdentityContentWatcher({
    db: db as WatcherDb,
    gateway: gw as any,
    pinner: pinner as any,
    now
  });
}

const saved10 = { nextHeight: 10, chainId: NET };

describe('IdentityContentWatcher: the feed', () => {
  afterEach(() => {
    delete process.env[RELAUNCH_ALLOWED_ENV];
  });

  it('starts at the identity import on its chain, records each page with its cursor, and stops at the head', async () => {
    const { db, connection } = fakeDb();
    const gw = gateway({
      getChanges: jest
        .fn()
        .mockResolvedValueOnce(
          page(43511, 43512, [
            block(43512, [
              profileRecord(ALICE, 1, cidHex(rawCidOf(first))),
              {
                ...profileRecord(BOB, 1, cidHex(rawCidOf(second))),
                family: '0x0105'
              }
            ])
          ])
        )
        .mockResolvedValueOnce(atHead(43513))
    });

    const report = await watcher(db, gw).run({ budgetMs: 120_000 });

    expect(db.setWatchPosition).toHaveBeenNthCalledWith(
      1,
      PROFILE_DOCS_WATCH,
      { nextHeight: 43511, chainId: NET },
      NOW
    );
    expect(gw.getChanges).toHaveBeenNthCalledWith(1, 43511, {
      limit: 20,
      families: ['0x0104']
    });
    expect(db.applyNamed).toHaveBeenCalledTimes(1);
    expect(db.applyNamed).toHaveBeenCalledWith(
      [
        {
          principal: ALICE,
          kind: 'profile_doc',
          cid: rawCidOf(first),
          height: 43512,
          timeMs: 43_512_000
        }
      ],
      NOW,
      connection
    );
    expect(db.setWatchPosition).toHaveBeenNthCalledWith(
      2,
      PROFILE_DOCS_WATCH,
      { nextHeight: 43513, chainId: NET },
      NOW,
      connection
    );
    expect(db.release).toHaveBeenCalledWith(NOW, KEEP_REPLACED_MS);
    expect(db.rearmFailed).toHaveBeenCalledWith(NOW, REARM_FAILED_MS);
    expect(db.pendingPins).not.toHaveBeenCalled();
    expect(report).toEqual({
      fromHeight: 43511,
      nextHeight: 43513,
      atHead: true,
      changes: 1,
      asked: 0,
      pinned: 0,
      blocked: 0,
      failed: 0,
      refused: 0,
      deferred: 0
    });
  });

  it('goes on from its saved height on the same chain and writes nothing at the head', async () => {
    const { db } = fakeDb({ saved: { nextHeight: 500, chainId: NET } });
    const gw = gateway({
      getChanges: jest.fn().mockResolvedValueOnce(atHead(500))
    });
    const report = await watcher(db, gw).run({ budgetMs: 120_000 });
    expect(gw.getMembership).not.toHaveBeenCalled();
    expect(gw.getChanges).toHaveBeenCalledWith(500, expect.anything());
    expect(db.setWatchPosition).not.toHaveBeenCalled();
    expect(db.executeNativeQueriesInTransaction).not.toHaveBeenCalled();
    expect(report).toMatchObject({ fromHeight: 500, nextHeight: 500 });
  });

  it('stops on another chain, and says why where it stopped', async () => {
    const { db } = fakeDb({ saved: { nextHeight: 500, chainId: 'old-net' } });
    const gw = gateway();
    await expect(watcher(db, gw).run({ budgetMs: 120_000 })).rejects.toThrow(
      'another chain'
    );
    expect(gw.getChanges).not.toHaveBeenCalled();
    expect(db.setWatchError).toHaveBeenCalledWith(
      PROFILE_DOCS_WATCH,
      expect.stringContaining('another chain'),
      NOW
    );
  });

  it('starts again from the new import where a relaunch is allowed', async () => {
    process.env[RELAUNCH_ALLOWED_ENV] = 'true';
    const { db } = fakeDb({ saved: { nextHeight: 500, chainId: 'old-net' } });
    const gw = gateway({
      getChanges: jest.fn().mockResolvedValueOnce(atHead(43511))
    });
    const report = await watcher(db, gw).run({ budgetMs: 120_000 });
    expect(db.setWatchPosition).toHaveBeenCalledWith(
      PROFILE_DOCS_WATCH,
      { nextHeight: 43511, chainId: NET },
      NOW
    );
    expect(report).toMatchObject({ fromHeight: 43511 });
  });

  it('keeps its cursor where a failing page starts and records the error', async () => {
    const { db } = fakeDb({ saved: { nextHeight: 500, chainId: NET } });
    db.applyNamed.mockRejectedValue(new Error('made-up write failure'));
    const gw = gateway({
      getChanges: jest
        .fn()
        .mockResolvedValueOnce(
          page(500, 500, [
            block(500, [profileRecord(ALICE, 1, cidHex(rawCidOf(first)))])
          ])
        )
    });
    await expect(watcher(db, gw).run({ budgetMs: 120_000 })).rejects.toThrow(
      'made-up write failure'
    );
    expect(db.setWatchPosition).not.toHaveBeenCalled();
    expect(db.setWatchError).toHaveBeenCalledWith(
      PROFILE_DOCS_WATCH,
      'made-up write failure',
      NOW
    );
  });

  it('records page after page, each with its own cursor', async () => {
    const { db } = fakeDb({ saved: { nextHeight: 500, chainId: NET } });
    const gw = gateway({
      getChanges: jest
        .fn()
        .mockResolvedValueOnce(
          page(500, 501, [
            block(501, [profileRecord(ALICE, 1, cidHex(rawCidOf(first)))])
          ])
        )
        .mockResolvedValueOnce(page(502, 503, [block(503, [])]))
        .mockResolvedValueOnce(atHead(504))
    });
    const report = await watcher(db, gw).run({ budgetMs: 120_000 });
    expect(db.executeNativeQueriesInTransaction).toHaveBeenCalledTimes(2);
    expect(
      (db.setWatchPosition.mock.calls as unknown[][]).map((call) => call[1])
    ).toEqual([
      { nextHeight: 502, chainId: NET },
      { nextHeight: 504, chainId: NET }
    ]);
    expect(report).toMatchObject({
      fromHeight: 500,
      nextHeight: 504,
      atHead: true,
      changes: 1
    });
  });

  it('stops reading at half its budget and goes on next run', async () => {
    let t = NOW;
    const { db } = fakeDb({ saved: { nextHeight: 500, chainId: NET } });
    const gw = gateway({
      getChanges: jest.fn(async () => {
        t += 60_001;
        return page(500, 501, [block(501, [])]);
      })
    });
    const report = await watcher(db, gw, null, () => t).run({
      budgetMs: 120_000
    });
    expect(gw.getChanges).toHaveBeenCalledTimes(1);
    expect(report).toMatchObject({ nextHeight: 502, atHead: false });
  });

  it('stops where the gateway no longer holds the height', async () => {
    const { db } = fakeDb({ saved: { nextHeight: 500, chainId: NET } });
    const gone = new ChainGatewayError('gone', 410, 'gone', '/v1/feed');
    const gw = gateway({ getChanges: jest.fn().mockRejectedValue(gone) });
    await expect(
      new IdentityContentWatcher({
        db: db as unknown as WatcherDb,
        gateway: gw as any,
        pinner: null,
        now: () => NOW,
        sleep: async () => undefined
      }).run({ budgetMs: 120_000 })
    ).rejects.toThrow('no longer holds height 500');
    expect(db.setWatchPosition).not.toHaveBeenCalled();
    expect(db.setWatchError).toHaveBeenCalledWith(
      PROFILE_DOCS_WATCH,
      expect.stringContaining('no longer holds height 500'),
      NOW
    );
  });

  it('fails when the gateway gives no import start, null included', async () => {
    for (const membership of [{}, { import: { startHeight: null } }]) {
      const { db } = fakeDb();
      const gw = gateway({ getMembership: jest.fn(async () => membership) });
      await expect(watcher(db, gw).run({ budgetMs: 120_000 })).rejects.toThrow(
        'no identity import start'
      );
      expect(gw.getChanges).not.toHaveBeenCalled();
    }
  });
});

describe('IdentityContentWatcher: pinning', () => {
  it('pins documents, leaves a blocked CID unread, and records each problem', async () => {
    const pinnedCid = rawCidOf(first);
    const blockedCid = rawCidOf(second);
    const missingCid = rawCidOf(Buffer.from('nowhere'));
    const wrongCid = rawCidOf(Buffer.from('expected'));
    const { db } = fakeDb({
      saved: saved10,
      pending: [pinnedCid, blockedCid, missingCid, wrongCid],
      blocked: [blockedCid]
    });
    const gw = gateway({
      getDocument: jest.fn(async (cid: string) => {
        if (cid === pinnedCid) return first;
        if (cid === wrongCid) {
          throw new ChainGatewayError(
            'the document does not match its CID',
            200,
            'cid_mismatch',
            '/v1/docs'
          );
        }
        return null;
      })
    });
    const pinner = recordingPinner();

    const report = await watcher(db, gw, pinner).run({ budgetMs: 120_000 });

    expect(gw.getDocument).not.toHaveBeenCalledWith(blockedCid);
    expect(pinner.sent).toEqual([pinnedCid]);
    // The add is bounded by the watcher's deadline.
    expect(pinner.pin).toHaveBeenCalledWith(
      expect.any(Array),
      undefined,
      NOW + 120_000
    );
    expect(db.markPinned).toHaveBeenCalledWith([pinnedCid], NOW);
    expect(db.markProblem).toHaveBeenCalledWith(
      blockedCid,
      'blocked',
      'on the block list',
      RETRY,
      NOW
    );
    expect(db.markProblem).toHaveBeenCalledWith(
      missingCid,
      'failed',
      expect.any(String),
      RETRY,
      NOW
    );
    expect(db.markProblem).toHaveBeenCalledWith(
      wrongCid,
      'refused',
      expect.any(String),
      RETRY,
      NOW
    );
    expect(report).toMatchObject({
      asked: 4,
      pinned: 1,
      blocked: 1,
      failed: 1,
      refused: 1,
      deferred: 0
    });
  });

  it('refuses bytes that are not a profile document and never pins them', async () => {
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
      'hex'
    );
    const jsonDoc = Buffer.from('{"bio":"made-up"}');
    const pngCid = rawCidOf(png);
    const jsonCid = rawCidOf(jsonDoc);
    const { db } = fakeDb({ saved: saved10, pending: [pngCid, jsonCid] });
    const gw = gateway({
      getDocument: jest.fn(async (cid: string) =>
        cid === pngCid ? png : jsonDoc
      )
    });
    const pinner = recordingPinner();

    const report = await watcher(db, gw, pinner).run({ budgetMs: 120_000 });

    expect(pinner.pin).not.toHaveBeenCalled();
    expect(db.markPinned).toHaveBeenCalledWith([], NOW);
    for (const cid of [pngCid, jsonCid]) {
      expect(db.markProblem).toHaveBeenCalledWith(
        cid,
        'refused',
        'not a CE ProfileDoc.v1',
        RETRY,
        NOW
      );
    }
    expect(report).toMatchObject({ pinned: 0, refused: 2 });
  });

  it('counts no try when the whole add fails, and waits before the next', async () => {
    const cid = rawCidOf(first);
    const { db } = fakeDb({ saved: saved10, pending: [cid] });
    const gw = gateway({ getDocument: jest.fn(async () => first) });
    const pinner = recordingPinner((it) => ({
      cid: it.cid,
      status: 'failed',
      reason: 'HTTP 502: made-up outage',
      batch: 'failed'
    }));

    const report = await watcher(db, gw, pinner).run({ budgetMs: 120_000 });

    expect(db.markProblem).not.toHaveBeenCalled();
    expect(db.deferPins).toHaveBeenCalledWith(
      [cid],
      NOW + OUTAGE_WAIT_MS,
      expect.stringContaining('made-up outage'),
      NOW
    );
    expect(db.markPinned).toHaveBeenCalledWith([], NOW);
    expect(report).toMatchObject({ pinned: 0, failed: 0, deferred: 1 });
  });

  it('starts no pinning without the time for it', async () => {
    const { db } = fakeDb({ saved: saved10, pending: [rawCidOf(first)] });
    const pinner = recordingPinner();
    const report = await watcher(db, gateway(), pinner).run({
      budgetMs: PIN_MIN_MS - 1
    });
    expect(db.release).toHaveBeenCalled();
    expect(db.pendingPins).not.toHaveBeenCalled();
    expect(pinner.pin).not.toHaveBeenCalled();
    expect(report).toMatchObject({ asked: 0, pinned: 0 });
  });

  describe('with a fetch that never answers', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: NOW });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('stops waiting at the add reserve and counts no try', async () => {
      const cid = rawCidOf(first);
      const { db } = fakeDb({ saved: saved10, pending: [cid] });
      const gw = gateway({
        getDocument: jest.fn(() => new Promise<Buffer>(() => undefined))
      });
      const pinner = recordingPinner();
      let done = false;
      const running = watcher(db, gw, pinner, undefined)
        .run({ budgetMs: PIN_MIN_MS })
        .then((report) => {
          done = true;
          return report;
        });

      await jest.advanceTimersByTimeAsync(PIN_MIN_MS - ADD_RESERVE_MS - 1);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      const report = await running;

      expect(Date.now()).toBeLessThanOrEqual(NOW + PIN_MIN_MS);
      expect(pinner.pin).not.toHaveBeenCalled();
      expect(db.markProblem).not.toHaveBeenCalled();
      expect(db.deferPins).not.toHaveBeenCalled();
      expect(report).toMatchObject({ asked: 1, pinned: 0, deferred: 1 });
    });
  });
});

describe('problemStatus', () => {
  it('tries a fetch again, waits out an outage, and refuses bytes that can never pin', () => {
    expect(problemStatus('missing')).toBe('failed');
    expect(problemStatus('failed')).toBe('failed');
    expect(problemStatus('deferred')).toBe('deferred');
    expect(problemStatus('unavailable')).toBe('unavailable');
    expect(problemStatus('mismatched')).toBe('refused');
    expect(problemStatus('tooLarge')).toBe('refused');
    expect(problemStatus('notRawCid')).toBe('refused');
    expect(problemStatus('undecodable')).toBe('refused');
    expect(problemStatus('refused')).toBe('refused');
  });
});
