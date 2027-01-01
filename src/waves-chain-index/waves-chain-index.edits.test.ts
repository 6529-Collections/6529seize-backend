import {
  FakeChain,
  FakeClock,
  FakeIndexDb,
  id
} from '@/tests/fixtures/waves-chain-index.fixture';
import { IndexRow } from './waves-chain-index.rows';
import { WavesChainIndex } from './waves-chain-index.service';

/**
 * Submission edits (rule version 16, SUBMISSION_EDIT): the old entry is
 * EDITED (status 5) and EntryEditedTo links it to the entry that replaced
 * it. The index keeps the link on the edited entry's row, from the feed or
 * read by key, and logs the edit.
 */

const BIG = 1_000_000;
const W1 = id('a1');
const D1 = id('d1');
const E1 = id('e1');
const E2 = id('e2');
const E3 = id('e3');
const V1 = id('f1');

function aWorld(clock: FakeClock): FakeChain {
  const chain = new FakeChain(clock);
  chain.putWave(W1);
  chain.putDecision(D1, W1, {
    counted: true,
    nextResultTime: clock.t + 3600_000
  });
  chain.putEntry(E1, D1);
  chain.vote(E1, V1, 5);
  return chain;
}

function indexOf(chain: FakeChain, clock: FakeClock) {
  const db = new FakeIndexDb();
  const index = new WavesChainIndex(chain, db.asDb(), clock.now);
  return { db, index };
}

const entryRow = (db: FakeIndexDb, entryId: string): IndexRow | undefined =>
  db.rows('entries').find((row) => row.entry_id === entryId);

describe('the chain index: submission edits', () => {
  let clock: FakeClock;
  let chain: FakeChain;

  beforeEach(() => {
    clock = new FakeClock();
    chain = aWorld(clock);
  });

  it("follows an edit in the feed: the old entry edited, with its link and its block from the block's record", async () => {
    const { db, index } = indexOf(chain, clock);
    await index.run({ budgetMs: BIG });
    chain.edit(E1, E2);
    const editBlock = chain.height;
    await index.run({ budgetMs: BIG });
    expect(chain.feedFamilies).toContain('0x0617');
    expect(entryRow(db, E1)).toMatchObject({
      status: 'edited',
      data: expect.objectContaining({
        entryEditedTo: E2,
        editedHeight: editBlock,
        version: 2
      })
    });
    // The new entry: in the old one's place, with its first submission's
    // time, and no link of its own.
    const old = entryRow(db, E1)?.data as Record<string, unknown>;
    expect(entryRow(db, E2)).toMatchObject({
      status: 'active',
      total: '0',
      data: expect.objectContaining({ createdMs: old.createdMs })
    });
    expect(
      (entryRow(db, E2)?.data as Record<string, unknown>).entryEditedTo
    ).toBeUndefined();
    // The feed gave the link and the block: nothing was read by key.
    expect(chain.editReads).toEqual([]);
    expect(chain.numberReads).toEqual([]);
    // The old entry's vote stays until it is released.
    expect(db.rows('votes').map((v) => [v.entry_id, v.voter])).toEqual([
      [E1, V1]
    ]);
  });

  it('logs the edit as the old entry leaving, EDITED, with the entry that replaced it', async () => {
    const { db, index } = indexOf(chain, clock);
    await index.run({ budgetMs: BIG });
    chain.edit(E1, E2);
    await index.run({ budgetMs: BIG });
    const block = chain.blocks[chain.blocks.length - 1];
    const released = db.events.filter((e) => e.kind === 'ENTRY_RELEASED');
    expect(
      released.map((e) => [
        e.entryId,
        e.height,
        e.blockTime,
        e.data.status,
        e.data.reason,
        e.data.next
      ])
    ).toEqual([[E1, block.height, block.time, 'edited', 'EDITED', E2]]);
    // The new entry keeps the first submission's time: no ENTRY_CREATED.
    expect(db.events.filter((e) => e.kind === 'ENTRY_CREATED')).toEqual([]);
  });

  it("reads the link and the next entry's number block by key in a full read, so an edit the feed never gave is kept", async () => {
    chain.edit(E1, E2);
    const first = chain.height;
    chain.edit(E2, E3);
    const second = chain.height;
    const { db, index } = indexOf(chain, clock);
    const report = await index.run({ budgetMs: BIG });
    expect(report.full.completed).toBe(true);
    expect(chain.editReads.sort()).toEqual([E1, E2].sort());
    expect(chain.numberReads.sort()).toEqual([E2, E3].sort());
    expect(entryRow(db, E1)).toMatchObject({
      status: 'edited',
      data: expect.objectContaining({
        entryEditedTo: E2,
        editedHeight: first
      })
    });
    expect(entryRow(db, E2)).toMatchObject({
      status: 'edited',
      data: expect.objectContaining({
        entryEditedTo: E3,
        editedHeight: second
      })
    });
    expect(entryRow(db, E3)).toMatchObject({ status: 'active' });
  });

  it('gives the same rows following the feed as a full read of the same chain', async () => {
    const followed = indexOf(chain, clock);
    await followed.index.run({ budgetMs: BIG });
    chain.edit(E1, E2);
    chain.edit(E2, E3);
    await followed.index.run({ budgetMs: BIG });
    const read = indexOf(chain, clock);
    await read.index.run({ budgetMs: BIG });
    for (const entryId of [E1, E2, E3]) {
      expect(entryRow(read.db, entryId)).toEqual(
        entryRow(followed.db, entryId)
      );
    }
  });
});
