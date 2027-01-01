import { pollDoc } from '@/tests/fixtures/waves-chain-mirror.fixture';
import { ChainGatewayError } from '@/chain-gateway/chain-gateway.client';
import { ChainTx } from '@/chain-gateway/chain-gateway.types';
import { DOC_CLASS, DocumentSource } from './waves-chain-mirror.docs';
import { PlanCounter } from './waves-chain-mirror.plan-support';
import {
  BallotActors,
  BallotEventRow,
  ChainPollRow,
  DOCUMENT_GRACE_MS,
  LinkedPoll,
  onceEach,
  PollLink,
  PollMessage,
  PollProgress,
  PollsStore,
  PollVoteRow,
  planLink,
  POLL_BALLOT_SET_OP_TYPE,
  voteChanges,
  votesOfBallots,
  WavesChainPollsMirror
} from './waves-chain-mirror.polls';
import { ballotEventOf, chainPollOf } from './waves-chain-mirror.polls.db';

const id = (n: string) => `0x${n.padStart(64, '0')}`;
const P1 = id('b1');
const W1 = id('a1');
const AUTHOR = id('aa');
const OTHER = id('ab');
const NONCE = `0x${'5a'.repeat(16)}`;
const NOW = 1_765_000_000_000;

function made(overrides: Partial<Parameters<typeof pollDoc>[0]> = {}) {
  return pollDoc({
    nonce: NONCE,
    wave: W1,
    author: AUTHOR,
    options: ['Red', 'Blue', 'Green'],
    ...overrides
  });
}

function chainPoll(
  doc: ReturnType<typeof made>,
  overrides: Partial<ChainPollRow> = {}
): ChainPollRow {
  return {
    pollId: P1,
    waveId: W1,
    waveLegacyId: 'wave-legacy-1',
    optionsHash: doc.optionsHash,
    optionCount: 3,
    maxChoices: 1,
    closeTime: NOW + 3_600_000,
    onlyPosters: true,
    ...overrides
  };
}

function message(
  doc: ReturnType<typeof made>,
  overrides: Partial<PollMessage> = {}
): PollMessage {
  return {
    dropId: 'drop-1',
    authorId: 'profile-author',
    dropType: 'CHAT',
    documentCid: doc.documentCid,
    hasPoll: false,
    // Posted a minute ago.
    createdAt: NOW - 60_000,
    ...overrides
  };
}

const ballot = (
  height: number,
  cid: string,
  selection: number,
  txId: string | null,
  blockTime = height * 1000
): BallotEventRow => ({ height, seq: 0, blockTime, cid, selection, txId });

class FakePollsStore implements PollsStore {
  unlinked: ChainPollRow[] = [];
  messages = new Map<string, PollMessage[]>();
  polls = new Map<string, PollLink>();
  events = new Map<string, BallotEventRow[]>();
  votes = new Map<string, PollVoteRow[]>();
  linkCalls = 0;
  progress: PollProgress = { nextLink: null, pending: [] };

  async loadPollProgress() {
    return this.progress;
  }
  async savePollProgress(_network: string, progress: PollProgress) {
    this.progress = progress;
  }

  async unlinkedChainPolls(closingAfter: number) {
    return this.unlinked.filter(
      (p) => p.closeTime >= closingAfter && !this.polls.has(p.pollId)
    );
  }
  async pollMessages(pollId: string, waveId: string) {
    return this.messages.get(`${pollId}|${waveId}`) ?? [];
  }
  async linkPoll(link: PollLink) {
    this.linkCalls++;
    if (this.polls.has(link.pollId)) return false;
    this.polls.set(link.pollId, link);
    return true;
  }
  async linkedChainPolls(
    pollIds: readonly string[] | null,
    closingAfter: number
  ): Promise<LinkedPoll[]> {
    return Array.from(this.polls.values())
      .filter(
        (p) =>
          p.closingTime >= closingAfter &&
          (pollIds === null || pollIds.includes(p.pollId))
      )
      .map((p) => ({
        pollId: p.pollId,
        waveId: p.waveId,
        dropId: p.dropId,
        optionCount: p.options.length
      }));
  }
  async ballotEvents(pollId: string) {
    return this.events.get(pollId) ?? [];
  }
  async pollVotes(pollId: string) {
    return this.votes.get(pollId) ?? [];
  }
  async replacePollVotes(poll: LinkedPoll, votes: readonly PollVoteRow[]) {
    const changes = voteChanges(this.votes.get(poll.pollId) ?? [], votes);
    const kept = (this.votes.get(poll.pollId) ?? []).filter(
      (row) => !changes.deleteVoters.includes(row.voterId)
    );
    this.votes.set(poll.pollId, [...kept, ...changes.insert]);
    return changes;
  }
}

function documentsOf(...docs: ReturnType<typeof made>[]) {
  const byCid = new Map(docs.map((d) => [d.documentCid, d.bytes]));
  const source: DocumentSource & {
    get: jest.Mock;
    keepChecked: jest.Mock;
  } = {
    get: jest.fn(async (cid: string, docClass: number) => {
      expect(docClass).toBe(DOC_CLASS.POLL);
      return byCid.get(cid) ?? null;
    }),
    keepChecked: jest.fn(async () => undefined)
  };
  return source;
}

/** A document CID no store holds. */
const UNHELD_CID = `0x01551220${'dd'.repeat(32)}`;

function txOf(
  principal: string | null,
  overrides: Record<string, unknown> = {}
): ChainTx {
  return {
    status: 'final',
    row: {
      opType: POLL_BALLOT_SET_OP_TYPE,
      principal,
      state: 'final',
      ...overrides
    }
  } as ChainTx;
}

describe('waves chain mirror: polls made on the chain', () => {
  describe('planLink', () => {
    const doc = made();
    const check = (d = doc, poll = chainPoll(d)) =>
      // The document check as the step makes it.
      ({
        ok: true as const,
        document: {
          nonce: NONCE,
          wave: poll.waveId,
          author: AUTHOR,
          options: ['Red', 'Blue', 'Green'],
          multichoice: false,
          anonymous: true,
          createdAt: 1
        }
      });

    it("links a chat message whose author made the poll's document", () => {
      expect(
        planLink(chainPoll(doc), message(doc), check(), 'profile-author')
      ).toEqual({
        kind: 'link',
        link: {
          pollId: P1,
          waveId: 'wave-legacy-1',
          dropId: 'drop-1',
          closingTime: NOW + 3_600_000,
          multichoice: false,
          anonymous: true,
          onlyDroppersCanRespond: true,
          options: [
            { option_no: 1, option_string: 'Red' },
            { option_no: 2, option_string: 'Blue' },
            { option_no: 3, option_string: 'Green' }
          ]
        }
      });
      // A wave made on the chain is 6529.io's under its chain id.
      const native = planLink(
        chainPoll(doc, { waveLegacyId: null }),
        message(doc),
        check(),
        'profile-author'
      );
      expect(native.kind === 'link' && native.link.waveId).toBe(W1);
    });

    it("refuses the pointer copied onto another identity's message", () => {
      expect(
        planLink(
          chainPoll(doc),
          message(doc, { authorId: 'profile-copier' }),
          check(),
          'profile-author'
        )
      ).toEqual({ kind: 'refuse', reason: 'author_mismatch' });
    });

    it('refuses what can never link, and waits for what may come', () => {
      const poll = chainPoll(doc);
      expect(
        planLink(
          poll,
          message(doc, { dropType: 'PARTICIPATORY' }),
          check(),
          'x'
        )
      ).toEqual({ kind: 'refuse', reason: 'not_chat' });
      expect(
        planLink(poll, message(doc, { hasPoll: true }), check(), 'x')
      ).toEqual({ kind: 'refuse', reason: 'message_has_poll' });
      expect(
        planLink(poll, message(doc, { documentCid: null }), check(), 'x')
      ).toEqual({ kind: 'refuse', reason: 'no_document' });
      // A value stored before the keys were reserved: never a CID.
      expect(
        planLink(poll, message(doc, { documentCid: 'not-a-cid' }), null, 'x')
      ).toEqual({ kind: 'refuse', reason: 'bad_document_cid' });
      expect(
        planLink(
          poll,
          message(doc),
          { ok: false, reason: 'wave_mismatch' },
          'x'
        )
      ).toEqual({ kind: 'refuse', reason: 'wave_mismatch' });
      expect(planLink(poll, message(doc), null, 'x')).toEqual({
        kind: 'wait',
        reason: 'poll_document'
      });
      expect(planLink(poll, message(doc), check(), undefined)).toEqual({
        kind: 'wait',
        reason: 'poll_author'
      });
    });
  });

  describe('votesOfBallots', () => {
    const C1 = id('c1');
    const C2 = id('c2');
    const C3 = id('c3');
    const T = (n: number) => id(`7${n}`);

    it("gives each identity's latest ballot, from each cluster's latest", () => {
      const principals: Record<string, string> = {
        [T(1)]: 'pa',
        [T(2)]: 'pa',
        [T(3)]: 'pb',
        [T(4)]: 'pa',
        [T(5)]: 'pc'
      };
      const profiles: Record<string, string> = {
        pa: 'alice',
        pb: 'bob',
        pc: 'carol'
      };
      const { votes, unresolved } = votesOfBallots(
        [
          ballot(10, C1, 0b001, T(1)),
          // Alice answers again for the same cluster.
          ballot(11, C1, 0b010, T(2)),
          ballot(12, C2, 0b101, T(3)),
          // Alice answers for a second cluster later: hers stands.
          ballot(13, C3, 0b100, T(4)),
          // Bob's cluster is answered later by Carol (its wallets moved).
          ballot(14, C2, 0b001, T(5))
        ],
        3,
        (tx) => principals[tx],
        (p) => profiles[p]
      );
      expect(votes).toEqual([
        { voterId: 'alice', optionNo: 3, voteTime: 13_000 },
        { voterId: 'carol', optionNo: 1, voteTime: 14_000 }
      ]);
      expect(unresolved).toBe(0);
    });

    it('counts the ballots with no identity yet, and drops choices past the count', () => {
      const { votes, unresolved } = votesOfBallots(
        [
          ballot(10, C1, 0b1001, T(1)),
          ballot(11, C2, 0b001, null),
          ballot(12, C3, 0b001, T(3)),
          // A cluster that took its answer back needs no identity.
          ballot(13, id('c4'), 0, null)
        ],
        3,
        (tx) => (tx === T(1) ? 'pa' : tx === T(3) ? 'pz' : undefined),
        (p) => (p === 'pa' ? 'alice' : undefined)
      );
      expect(votes).toEqual([
        { voterId: 'alice', optionNo: 1, voteTime: 10_000 }
      ]);
      expect(unresolved).toBe(2);
    });
  });

  it('voteChanges rewrites only the voters whose answers moved', () => {
    const row = (voterId: string, optionNo: number, voteTime = 1) => ({
      voterId,
      optionNo,
      voteTime
    });
    expect(
      voteChanges(
        [row('a', 1), row('b', 1), row('b', 2), row('c', 3)],
        [row('a', 1, 9), row('b', 2, 9), row('d', 1, 9)]
      )
    ).toEqual({
      deleteVoters: ['b', 'c'],
      deleteRows: 3,
      insert: [row('b', 2, 9), row('d', 1, 9)]
    });
  });

  describe('BallotActors', () => {
    const TX = id('7f');

    it("reads a final ballot's principal once, and keeps it", async () => {
      const gateway = { getTx: jest.fn().mockResolvedValue(txOf(AUTHOR)) };
      const actors = new BallotActors(gateway);
      expect(
        await actors.principalOf(TX.toUpperCase().replace('0X', '0x'))
      ).toBe(AUTHOR);
      expect(await actors.principalOf(TX)).toBe(AUTHOR);
      expect(gateway.getTx).toHaveBeenCalledTimes(1);
      expect(gateway.getTx).toHaveBeenCalledWith(TX);
    });

    it('lets the oldest answer go when full, and keeps the rest', async () => {
      const gateway = { getTx: jest.fn().mockResolvedValue(txOf(AUTHOR)) };
      const actors = new BallotActors(gateway, 2);
      for (const tx of [id('a1'), id('a2'), id('a3'), id('a2'), id('a3')]) {
        await actors.principalOf(tx);
      }
      expect(gateway.getTx.mock.calls.map(([tx]) => tx)).toEqual([
        id('a1'),
        id('a2'),
        id('a3')
      ]);
      await actors.principalOf(id('a1'));
      expect(gateway.getTx).toHaveBeenCalledTimes(4);
    });

    it('says not yet for a gateway with no row, a transaction not held or not final', async () => {
      for (const answer of [
        { status: 'final' } as ChainTx,
        { status: 'final', row: null } as ChainTx,
        null,
        txOf(AUTHOR, { state: 'in_block' })
      ]) {
        const gateway = { getTx: jest.fn().mockResolvedValue(answer) };
        const actors = new BallotActors(gateway);
        expect(await actors.principalOf(TX)).toBeUndefined();
        // Not kept: read again next time.
        await actors.principalOf(TX);
        expect(gateway.getTx).toHaveBeenCalledTimes(2);
      }
    });

    it('says none for a failed transaction, another operation or principal zero', async () => {
      for (const answer of [
        txOf(AUTHOR, { state: 'failed' }),
        txOf(AUTHOR, { opType: 0x0607 }),
        txOf(null),
        txOf('0x12')
      ]) {
        const actors = new BallotActors({
          getTx: jest.fn().mockResolvedValue(answer)
        });
        expect(await actors.principalOf(TX)).toBeNull();
      }
    });

    it("throws the gateway's error", async () => {
      const actors = new BallotActors({
        getTx: jest.fn().mockRejectedValue(new Error('down'))
      });
      await expect(actors.principalOf(TX)).rejects.toThrow('down');
      const refused = new BallotActors({
        getTx: jest
          .fn()
          .mockRejectedValue(
            new ChainGatewayError('gone', 410, 'height_gone', '/v1/tx')
          )
      });
      await expect(refused.principalOf(TX)).rejects.toThrow('gone');
    });

    it('says not yet for a transaction the answering node does not hold, and asks again', async () => {
      const gateway = {
        getTx: jest
          .fn()
          .mockRejectedValueOnce(
            new ChainGatewayError('not held', 404, 'not_held', '/v1/tx')
          )
          .mockResolvedValueOnce(txOf(AUTHOR))
      };
      const actors = new BallotActors(gateway);
      expect(await actors.principalOf(TX)).toBeUndefined();
      expect(await actors.principalOf(TX)).toBe(AUTHOR);
      expect(gateway.getTx).toHaveBeenCalledTimes(2);
    });
  });

  describe('a run', () => {
    const doc = made({ anonymous: false });
    const T1 = id('71');
    const T2 = id('72');

    function world() {
      const store = new FakePollsStore();
      store.unlinked = [chainPoll(doc)];
      store.messages.set(`${P1}|wave-legacy-1`, [
        // A copy of the pointer on someone else's earlier message.
        message(doc, { dropId: 'drop-copy', authorId: 'profile-copier' }),
        message(doc)
      ]);
      store.events.set(P1, [
        ballot(10, id('c1'), 0b001, T1),
        ballot(11, id('c2'), 0b010, T2)
      ]);
      const principals = jest.fn(async (ids: readonly string[]) => {
        const map: Record<string, string> = {
          [AUTHOR]: 'profile-author',
          [OTHER]: 'profile-other'
        };
        return new Map(
          ids.filter((i) => map[i]).map((i) => [i, map[i]] as [string, string])
        );
      });
      const gateway = {
        getTx: jest.fn(async (tx: string) =>
          txOf(tx === T1 ? AUTHOR : tx === T2 ? OTHER : null)
        )
      };
      const mirror = new WavesChainPollsMirror(
        store,
        principals,
        new BallotActors(gateway),
        () => NOW
      );
      const documents = documentsOf(doc);
      const run = (
        write: boolean,
        touched: string[] = [],
        full = false,
        outOfTime = () => false
      ) => {
        const counter = new PlanCounter();
        return mirror
          .run({
            write,
            documents,
            counter,
            outOfTime,
            touched: new Set(touched),
            full
          })
          .then((report) => ({ report, counter }));
      };
      return { store, run, gateway, documents, principals };
    }

    it("links the poll to its maker's message, then shows each identity's answer", async () => {
      const { store, run } = world();
      const { report, counter } = await run(true);
      expect(report).toEqual({
        linked: 1,
        refused: 1,
        refreshed: 1,
        failed: 0,
        left: 0
      });
      expect(store.polls.get(P1)).toMatchObject({
        dropId: 'drop-1',
        waveId: 'wave-legacy-1',
        anonymous: false,
        onlyDroppersCanRespond: true
      });
      expect(store.votes.get(P1)).toEqual([
        { voterId: 'profile-author', optionNo: 1, voteTime: 10_000 },
        { voterId: 'profile-other', optionNo: 2, voteTime: 11_000 }
      ]);
      expect(counter.changes).toEqual({
        drop_polls: { insert: 1, update: 0, delete: 0 },
        drop_poll_options: { insert: 3, update: 0, delete: 0 },
        drop_poll_votes: { insert: 2, update: 0, delete: 0 }
      });
      expect(counter.notes).toEqual({ poll_author_mismatch: 1 });

      // A later ballot names the poll: its votes follow; the copy is not
      // checked again.
      store.events.get(P1)!.push(ballot(12, id('c2'), 0b100, T2));
      const next = await run(true, [P1]);
      expect(next.report.refused).toBe(0);
      expect(store.votes.get(P1)).toEqual([
        { voterId: 'profile-author', optionNo: 1, voteTime: 10_000 },
        { voterId: 'profile-other', optionNo: 3, voteTime: 12_000 }
      ]);
      expect(next.counter.changes.drop_poll_votes).toEqual({
        insert: 1,
        update: 0,
        delete: 1
      });
    });

    it('writes nothing when reporting, and says what it would write', async () => {
      const { store, run } = world();
      const { report, counter } = await run(false);
      expect(report.linked).toBe(1);
      expect(store.linkCalls).toBe(0);
      expect(store.polls.size).toBe(0);
      expect(store.votes.size).toBe(0);
      expect(counter.changes.drop_poll_votes).toEqual({
        insert: 2,
        update: 0,
        delete: 0
      });
      expect(counter.changes.drop_polls).toEqual({
        insert: 1,
        update: 0,
        delete: 0
      });
    });

    it('moves past a full page of polls with no eligible message', async () => {
      const { store, run } = world();
      store.unlinked.unshift(
        ...Array.from({ length: 100 }, (_, i) =>
          chainPoll(doc, { pollId: id((i + 1000).toString(16)) })
        )
      );
      expect((await run(true)).report.linked).toBe(0);
      expect(store.progress.nextLink).toBe(P1);
      expect((await run(true)).report.linked).toBe(1);
      expect(store.progress.nextLink).toBeNull();
    });

    it('skips obsolete transactions and retries a missing withdrawal before replacing votes', async () => {
      const { store, run, gateway } = world();
      store.events.set(P1, [ballot(1, id('c1'), 1, T1)]);
      await run(true);
      const last = store.votes.get(P1);
      const T3 = id('73');
      store.events
        .get(P1)!
        .push(ballot(2, id('c2'), 2, T2), ballot(3, id('c2'), 0, T3));
      gateway.getTx.mockRejectedValueOnce(
        new ChainGatewayError('missing', 404, 'not_held', '/v1/tx')
      );
      const deferred = await run(true, [P1]);
      expect(deferred.report.left).toBe(1);
      expect(store.votes.get(P1)).toBe(last);
      expect(gateway.getTx.mock.calls.map(([tx]) => tx)).toEqual([T1, T3]);
      gateway.getTx.mockResolvedValueOnce(txOf(AUTHOR));
      expect((await run(true)).report.refreshed).toBe(1);
      expect(store.votes.get(P1)).toEqual([]);
    });

    it('drains active reads after one fails and schedules no more until retry', async () => {
      const { store, run, gateway } = world();
      store.events.set(
        P1,
        Array.from({ length: 15 }, (_, i) =>
          ballot(i, id((i + 10).toString(16)), 1, id((i + 50).toString(16)))
        )
      );
      let active = 0;
      gateway.getTx.mockImplementation(async (tx) => {
        if (tx === id('32')) throw new Error('down');
        active++;
        await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        return txOf(AUTHOR);
      });
      expect((await run(true)).report.failed).toBe(1);
      expect(gateway.getTx).toHaveBeenCalledTimes(8);
      expect(active).toBe(0);
      expect(store.progress.pending).toEqual([P1]);
      expect(store.votes.size).toBe(0);
    });

    it('waits for a message, a document or an identity, and links once they come', async () => {
      const { store, run } = world();
      store.messages.clear();
      expect((await run(true)).counter.waiting).toEqual({ poll_message: 1 });
      store.messages.set(`${P1}|wave-legacy-1`, [
        message(doc, { documentCid: made({ question: 'Other?' }).documentCid })
      ]);
      expect((await run(true)).counter.waiting).toEqual({ poll_document: 1 });
      // A maker the identity mirror has no profile of yet.
      const lateAuthor = made({ author: id('ac') });
      store.unlinked = [chainPoll(lateAuthor)];
      store.messages.set(`${P1}|wave-legacy-1`, [message(lateAuthor)]);
      const waiting = await (async () => {
        const counter = new PlanCounter();
        const mirror = new WavesChainPollsMirror(
          store,
          async () => new Map(),
          new BallotActors({ getTx: jest.fn() }),
          () => NOW
        );
        await mirror.run({
          write: true,
          documents: documentsOf(lateAuthor),
          counter,
          outOfTime: () => false,
          touched: new Set(),
          full: false
        });
        return counter.waiting;
      })();
      expect(waiting).toEqual({ poll_author: 1 });
      expect(store.polls.size).toBe(0);
    });

    it('links past an earlier message whose document no store holds, reading that CID once', async () => {
      const { store, run, documents } = world();
      const forged = (n: number) =>
        message(doc, {
          dropId: `drop-forged-${n}`,
          authorId: 'profile-forger',
          documentCid: UNHELD_CID,
          createdAt: NOW - 120_000 - n
        });
      store.messages.set(`${P1}|wave-legacy-1`, [
        forged(1),
        forged(2),
        forged(3),
        message(doc)
      ]);
      const { report, counter } = await run(true);
      expect(report).toMatchObject({ linked: 1, refused: 0, failed: 0 });
      expect(store.polls.get(P1)?.dropId).toBe('drop-1');
      // Linked: nothing is counted as waiting.
      expect(counter.waiting).toEqual({});
      const unheldReads = documents.get.mock.calls.filter(
        ([cid]) => cid === UNHELD_CID
      );
      expect(unheldReads).toHaveLength(1);
      // Kept once its check passed; the unheld one never was.
      expect(documents.keepChecked).toHaveBeenCalledTimes(1);
      expect(documents.keepChecked).toHaveBeenCalledWith(
        doc.documentCid,
        DOC_CLASS.POLL,
        doc.bytes
      );
    });

    it("reads no more of a poll's messages once the run is out of time", async () => {
      const { store, run, documents } = world();
      store.messages.set(`${P1}|wave-legacy-1`, [
        message(doc, {
          dropId: 'drop-forged',
          authorId: 'profile-forger',
          documentCid: UNHELD_CID,
          createdAt: NOW - 120_000
        }),
        message(doc)
      ]);
      // The time runs out with the first message's document read.
      const { report, counter } = await run(
        true,
        [],
        false,
        () => documents.get.mock.calls.length > 0
      );
      expect(documents.get.mock.calls.map(([cid]) => cid)).toEqual([
        UNHELD_CID
      ]);
      expect(report).toMatchObject({ linked: 0, refused: 0, failed: 0 });
      expect(counter.waiting).toEqual({ poll_time: 1 });
      expect(store.polls.size).toBe(0);
    });

    it("writes no votes from part of a poll's ballots once the run is out of time, and goes on next run", async () => {
      const { store, run, gateway } = world();
      // The time runs out once the first ballot's signer is asked for.
      const first = await run(
        true,
        [],
        false,
        () => gateway.getTx.mock.calls.length > 0
      );
      expect(first.report).toMatchObject({
        linked: 1,
        refreshed: 0,
        failed: 0,
        left: 1
      });
      expect(gateway.getTx.mock.calls.map(([tx]) => tx)).toEqual([T1]);
      expect(store.votes.get(P1)).toBeUndefined();
      // The next run asks only for the other signer, then writes both votes.
      expect(store.progress.pending).toEqual([P1]);
      const next = await run(true);
      expect(store.progress.pending).toEqual([]);
      expect(next.report).toMatchObject({ refreshed: 1, left: 0 });
      expect(gateway.getTx.mock.calls.map(([tx]) => tx)).toEqual([T1, T2]);
      expect(store.votes.get(P1)).toEqual([
        { voterId: 'profile-author', optionNo: 1, voteTime: 10_000 },
        { voterId: 'profile-other', optionNo: 2, voteTime: 11_000 }
      ]);
    });

    it('refuses a message whose document is still missing after the grace, and waits before it', async () => {
      const { store, run } = world();
      const late = (createdAt: number) =>
        message(doc, { documentCid: UNHELD_CID, createdAt });
      store.messages.set(`${P1}|wave-legacy-1`, [
        late(NOW - DOCUMENT_GRACE_MS + 1)
      ]);
      const waiting = await run(true);
      expect(waiting.report.refused).toBe(0);
      expect(waiting.counter.waiting).toEqual({ poll_document: 1 });
      store.messages.set(`${P1}|wave-legacy-1`, [
        late(NOW - DOCUMENT_GRACE_MS)
      ]);
      const refused = await run(true);
      expect(refused.report.refused).toBe(1);
      expect(refused.counter.notes).toEqual({ poll_document_missing: 1 });
      expect(store.polls.size).toBe(0);
    });

    it("goes on to the next poll when one poll's step fails", async () => {
      const { store } = world();
      const P2 = id('b2');
      const second = made({ nonce: `0x${'6b'.repeat(16)}` });
      store.unlinked = [chainPoll(doc, { pollId: P2 }), chainPoll(second)];
      store.messages.set(`${P1}|wave-legacy-1`, [message(second)]);
      const read = store.pollMessages.bind(store);
      jest
        .spyOn(store, 'pollMessages')
        .mockImplementation(async (pollId, waveId) => {
          if (pollId === P2) throw new Error('deadlock');
          return read(pollId, waveId);
        });
      const { mirror, documents } = (() => {
        const documents = documentsOf(second);
        const mirror = new WavesChainPollsMirror(
          store,
          async (ids) =>
            new Map(ids.map((i) => [i, 'profile-author'] as [string, string])),
          new BallotActors({
            getTx: jest.fn(async () => txOf(AUTHOR))
          }),
          () => NOW
        );
        return { mirror, documents };
      })();
      const report = await mirror.run({
        write: true,
        documents,
        counter: new PlanCounter(),
        outOfTime: () => false,
        touched: new Set(),
        full: false
      });
      expect(report).toMatchObject({ linked: 1, failed: 1, refreshed: 1 });
      expect(store.polls.has(P1)).toBe(true);
      expect(store.votes.get(P1)).toEqual([
        { voterId: 'profile-author', optionNo: 2, voteTime: 11_000 }
      ]);
    });

    it('waits on a poll whose commitment the index has no copy of, refusing no message', async () => {
      const { store, run } = world();
      store.unlinked = [chainPoll(doc, { optionsHash: null })];
      const { report, counter } = await run(true);
      expect(report).toMatchObject({ linked: 0, refused: 0 });
      expect(counter.waiting).toEqual({ poll_options_hash: 1 });
      store.unlinked = [chainPoll(doc)];
      expect((await run(true)).report.linked).toBe(1);
    });

    it('reads every linked poll again on a full pass, and counts a failure without stopping', async () => {
      const { store, run, gateway } = world();
      await run(true);
      store.events.get(P1)!.push(ballot(12, id('c3'), 0b001, id('73')));
      gateway.getTx.mockRejectedValueOnce(new Error('down'));
      const failed = await run(true, [], true);
      expect(failed.report).toMatchObject({ refreshed: 0, failed: 1 });
      const again = await run(true, [], true);
      expect(again.report).toMatchObject({ refreshed: 1, failed: 0 });
      // Its principal is zero: counted as waiting, never shown.
      expect(again.counter.waiting).toEqual({ ballot_identity: 1 });
      // Without a full pass or a ballot naming it, it isn't read.
      const quiet = await run(true);
      expect(quiet.report.refreshed).toBe(0);
    });
  });

  describe('onceEach', () => {
    it('reads each CID once a run, a failed read failing each asker', async () => {
      const source = {
        get: jest
          .fn()
          .mockResolvedValueOnce(new Uint8Array([1]))
          .mockRejectedValueOnce(new Error('down'))
      };
      const documents = onceEach(source);
      const A = `0x01551220${'a1'.repeat(32)}`;
      const B = `0x01551220${'b1'.repeat(32)}`;
      expect(await documents.get(A, DOC_CLASS.POLL)).toEqual(
        new Uint8Array([1])
      );
      expect(
        await documents.get(A.toUpperCase().replace('0X', '0x'), DOC_CLASS.POLL)
      ).toEqual(new Uint8Array([1]));
      await expect(documents.get(B, DOC_CLASS.POLL)).rejects.toThrow('down');
      await expect(documents.get(B, DOC_CLASS.POLL)).rejects.toThrow('down');
      expect(source.get).toHaveBeenCalledTimes(2);
      expect(documents.keepChecked).toBeUndefined();
    });
  });

  describe('rows as the step reads them', () => {
    it('reads a chain poll row, refusing one it cannot use', () => {
      expect(
        chainPollOf({
          poll_id: P1.toUpperCase().replace('0X', '0x'),
          wave_id: W1,
          wave_legacy_id: 'w-1',
          data: JSON.stringify({
            optionsHash: id('99'),
            optionCount: 2,
            maxChoices: 1,
            closeTime: NOW,
            onlyPosters: false
          })
        })
      ).toEqual({
        pollId: P1,
        waveId: W1,
        waveLegacyId: 'w-1',
        optionsHash: id('99'),
        optionCount: 2,
        maxChoices: 1,
        closeTime: NOW,
        onlyPosters: false
      });
      expect(
        chainPollOf({ poll_id: P1, wave_id: W1, data: { optionCount: 2 } })
      ).toBeNull();
    });

    it("reads a ballot event's cluster, selection and transaction", () => {
      expect(
        ballotEventOf({
          height: '5',
          seq: 2,
          block_time: '5000',
          actor: id('c1'),
          data: { newSelection: 3, txId: id('71') }
        })
      ).toEqual({
        height: 5,
        seq: 2,
        blockTime: 5000,
        cid: id('c1'),
        selection: 3,
        txId: id('71')
      });
      // An event logged before the log kept transactions.
      expect(
        ballotEventOf({
          height: 5,
          seq: 2,
          block_time: 5000,
          actor: id('c1'),
          data: '{"newSelection":3}'
        })?.txId
      ).toBeNull();
      expect(
        ballotEventOf({ height: 5, seq: 2, actor: 'x', data: {} })
      ).toBeNull();
    });
  });
});
