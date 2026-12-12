import { createHash } from 'node:crypto';
import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import { ChainFeedBlock } from '@/chain-gateway/chain-gateway.types';
import { RawBlock } from './ipfs-add-pinner';
import {
  IdentityContentWatcher,
  MAX_PIN_ATTEMPTS,
  PIN_MIN_MS,
  PROFILE_DOCS_WATCH,
  problemStatus,
  WatcherDb
} from './identity-content-watcher';
import { KEEP_REPLACED_MS } from './profile-doc-cids';
import { rawCidOf } from './raw-cid';

const ALICE = `0x${'a1'.repeat(32)}`;
const BOB = `0x${'b2'.repeat(32)}`;
const NOW = 1_800_000_000_000;

const hexOf = (bytes: Buffer) =>
  `0x01551220${createHash('sha256').update(bytes).digest('hex')}`;

const first = Buffer.from('first document');
const second = Buffer.from('second document');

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

function fakeDb(opts: {
  saved?: number | null;
  pending?: string[];
  blocked?: string[];
}) {
  const connection = { connection: 'tx' };
  const db = {
    getWatchHeight: jest.fn(async () => opts.saved ?? null),
    setWatchHeight: jest.fn(async () => undefined),
    applyNamed: jest.fn(async () => undefined),
    pendingPins: jest.fn(async () =>
      (opts.pending ?? []).map((cid) => ({ cid }))
    ),
    markPinned: jest.fn(async () => undefined),
    markProblem: jest.fn(async () => undefined),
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

const recordingPinner = () => {
  const sent: string[] = [];
  return {
    sent,
    pin: jest.fn(async (blocks: readonly RawBlock[]) =>
      blocks.map((it) => {
        sent.push(it.cid);
        return { cid: it.cid, status: 'pinned' as const };
      })
    )
  };
};

describe('IdentityContentWatcher', () => {
  it('starts at the identity import, records each page with its cursor, and stops at the head', async () => {
    const { db, connection } = fakeDb({});
    const getChanges = jest
      .fn()
      .mockResolvedValueOnce(
        page(43511, 43512, [
          block(43512, [
            profileRecord(ALICE, 1, hexOf(first)),
            { ...profileRecord(BOB, 1, hexOf(second)), family: '0x0105' }
          ])
        ])
      )
      .mockResolvedValueOnce(atHead(43513));
    const watcher = new IdentityContentWatcher({
      db: db as unknown as WatcherDb,
      gateway: {
        getChanges,
        getDocument: jest.fn(),
        getMembership: jest.fn(async () => ({
          import: { startHeight: 43511 }
        }))
      } as any,
      pinner: null,
      now: () => NOW
    });

    const report = await watcher.run({ budgetMs: 180_000 });

    expect(getChanges).toHaveBeenNthCalledWith(1, 43511, {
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
    expect(db.setWatchHeight).toHaveBeenCalledWith(
      PROFILE_DOCS_WATCH,
      43513,
      NOW,
      null,
      connection
    );
    expect(db.release).toHaveBeenCalledWith(NOW, KEEP_REPLACED_MS);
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
      refused: 0
    });
  });

  it('goes on from its saved height and records nothing at the head', async () => {
    const { db } = fakeDb({ saved: 500 });
    const getMembership = jest.fn();
    const getChanges = jest.fn().mockResolvedValueOnce(atHead(500));
    const report = await new IdentityContentWatcher({
      db: db as unknown as WatcherDb,
      gateway: { getChanges, getDocument: jest.fn(), getMembership } as any,
      pinner: null,
      now: () => NOW
    }).run({ budgetMs: 180_000 });
    expect(getMembership).not.toHaveBeenCalled();
    expect(getChanges).toHaveBeenCalledWith(500, expect.anything());
    expect(db.executeNativeQueriesInTransaction).not.toHaveBeenCalled();
    expect(report).toMatchObject({ fromHeight: 500, nextHeight: 500 });
  });

  it('pins what waits, leaves a blocked CID unread, and records each problem', async () => {
    const pinnedCid = rawCidOf(first);
    const blockedCid = rawCidOf(second);
    const missingCid = rawCidOf(Buffer.from('nowhere'));
    const wrongCid = rawCidOf(Buffer.from('expected'));
    const { db } = fakeDb({
      saved: 10,
      pending: [pinnedCid, blockedCid, missingCid, wrongCid],
      blocked: [blockedCid]
    });
    const getDocument = jest.fn(async (cid: string) => {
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
    });
    const pinner = recordingPinner();

    const report = await new IdentityContentWatcher({
      db: db as unknown as WatcherDb,
      gateway: {
        getChanges: jest.fn().mockResolvedValue(atHead(10)),
        getDocument,
        getMembership: jest.fn()
      } as any,
      pinner,
      now: () => NOW
    }).run({ budgetMs: 180_000 });

    expect(getDocument).not.toHaveBeenCalledWith(blockedCid);
    expect(pinner.sent).toEqual([pinnedCid]);
    expect(db.markPinned).toHaveBeenCalledWith([pinnedCid], NOW);
    expect(db.markProblem).toHaveBeenCalledWith(
      blockedCid,
      'blocked',
      'on the block list',
      MAX_PIN_ATTEMPTS,
      NOW
    );
    expect(db.markProblem).toHaveBeenCalledWith(
      missingCid,
      'failed',
      expect.any(String),
      MAX_PIN_ATTEMPTS,
      NOW
    );
    expect(db.markProblem).toHaveBeenCalledWith(
      wrongCid,
      'refused',
      expect.any(String),
      MAX_PIN_ATTEMPTS,
      NOW
    );
    expect(report).toMatchObject({
      asked: 4,
      pinned: 1,
      blocked: 1,
      failed: 1,
      refused: 1
    });
  });

  it('records but starts no add it could not finish in its budget', async () => {
    const { db } = fakeDb({ saved: 10, pending: [rawCidOf(first)] });
    const pinner = recordingPinner();
    const report = await new IdentityContentWatcher({
      db: db as unknown as WatcherDb,
      gateway: {
        getChanges: jest.fn().mockResolvedValue(atHead(10)),
        getDocument: jest.fn(),
        getMembership: jest.fn()
      } as any,
      pinner,
      now: () => NOW
    }).run({ budgetMs: PIN_MIN_MS - 1 });
    expect(db.release).toHaveBeenCalled();
    expect(db.pendingPins).not.toHaveBeenCalled();
    expect(pinner.pin).not.toHaveBeenCalled();
    expect(report).toMatchObject({ asked: 0, pinned: 0 });
  });

  it('fails when the gateway gives no import start and no height is saved', async () => {
    const { db } = fakeDb({});
    await expect(
      new IdentityContentWatcher({
        db: db as unknown as WatcherDb,
        gateway: {
          getChanges: jest.fn(),
          getDocument: jest.fn(),
          getMembership: jest.fn(async () => ({}))
        } as any,
        pinner: null
      }).run({ budgetMs: 180_000 })
    ).rejects.toThrow('no identity import start');
  });
});

describe('problemStatus', () => {
  it('tries a fetch or add again, and refuses bytes that can never pin', () => {
    expect(problemStatus('missing')).toBe('failed');
    expect(problemStatus('failed')).toBe('failed');
    expect(problemStatus('mismatched')).toBe('refused');
    expect(problemStatus('tooLarge')).toBe('refused');
    expect(problemStatus('notRawCid')).toBe('refused');
    expect(problemStatus('refused')).toBe('refused');
  });
});
