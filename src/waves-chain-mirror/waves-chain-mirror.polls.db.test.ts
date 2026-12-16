import 'reflect-metadata';
import {
  CHAIN_EVENTS_TABLE,
  DROP_METADATA_TABLE,
  DROP_POLL_OPTIONS_TABLE,
  DROP_POLL_VOTES_TABLE,
  DROP_POLLS_TABLE,
  DROPS_TABLE
} from '@/constants';
import { DropPollsDb } from '@/api/drops/drop-polls.db';
import { RequestContext } from '@/request.context';
import { ChainTx } from '@/chain-gateway/chain-gateway.types';
import { DropType } from '@/entities/IDrop';
import {
  CHAIN_POLL_DOCUMENT_METADATA_KEY,
  CHAIN_POLL_METADATA_KEY
} from '@/drops/chain-poll-pointer';
import { sqlExecutor } from '@/sql-executor';
import {
  clearMirrorTables,
  mapPrincipals
} from '@/tests/fixtures/waves-chain-mirror.db.fixture';
import {
  chainId,
  pollDoc,
  uuid
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import { WavesChainIndexDb } from '@/waves-chain-index/waves-chain-index.db';
import { pollRow, waveRow } from '@/waves-chain-index/waves-chain-index.rows';
import { WavesChainMirrorDb } from './waves-chain-mirror.db';
import { DocumentSource } from './waves-chain-mirror.docs';
import { PlanCounter } from './waves-chain-mirror.plan-support';
import {
  BallotActors,
  POLL_BALLOT_SET_OP_TYPE,
  WavesChainPollsMirror
} from './waves-chain-mirror.polls';
import { WavesChainPollsDb } from './waves-chain-mirror.polls.db';

const NOW = 1_765_000_000_000;
const W = chainId('a1');
const WAVE = uuid(1);
const P1 = chainId('b1');
const P2 = chainId('b2');
const AUTHOR = chainId('aa');
const OTHER = chainId('ab');
const T1 = chainId('71');
const T2 = chainId('72');
const T3 = chainId('73');
const DROP = uuid(11);
const COPY = uuid(12);
const LATER = uuid(13);
const stamp = { height: 10, generation: 1 };

const doc = pollDoc({
  nonce: `0x${'5a'.repeat(16)}`,
  wave: W,
  author: AUTHOR,
  options: ['Red', 'Blue', 'Green']
});

const POLL_TABLES = [
  DROP_POLL_VOTES_TABLE,
  DROP_POLL_OPTIONS_TABLE,
  DROP_POLLS_TABLE
];

async function seedMessage(
  dropId: string,
  authorId: string,
  createdAt: number,
  pollId = P1
): Promise<void> {
  await sqlExecutor.execute(
    `insert into ${DROPS_TABLE}
       (id, author_id, drop_type, wave_id, created_at, updated_at, title,
        parts_count, signature, is_additional_action_promised,
        hide_link_preview, collapse_replies)
     values (:id, :author, :type, :wave, :at, :at, null, 1, null, 0, 0, 0)`,
    {
      id: dropId,
      author: authorId,
      type: DropType.CHAT,
      wave: WAVE,
      at: createdAt
    }
  );
  for (const [key, value] of [
    [CHAIN_POLL_METADATA_KEY, pollId],
    [CHAIN_POLL_DOCUMENT_METADATA_KEY, doc.documentCid]
  ]) {
    await sqlExecutor.execute(
      `insert into ${DROP_METADATA_TABLE} (drop_id, data_key, data_value, wave_id)
       values (:dropId, :key, :value, :wave)`,
      { dropId, key, value, wave: WAVE }
    );
  }
}

async function seedBallot(
  height: number,
  cid: string,
  selection: number,
  txId: string,
  pollId = P1
): Promise<void> {
  await sqlExecutor.execute(
    `insert into ${CHAIN_EVENTS_TABLE}
       (height, seq, block_time, kind, origin, poll_id, actor, data)
     values (:height, 0, :blockTime, 'POLL_BALLOT', 'OPERATION', :pollId,
             :cid, :data)`,
    {
      height,
      blockTime: height * 1000,
      pollId,
      cid,
      data: JSON.stringify({ newSelection: selection, version: 1, txId })
    }
  );
}

async function count(table: string): Promise<number> {
  const rows = await sqlExecutor.execute<{ n: number }>(
    `select count(*) as n from ${table}`
  );
  return Number(rows[0].n);
}

const chainPoll = (pollId: string, fields: Record<string, unknown> = {}) =>
  pollRow({
    pollId,
    waveId: W,
    status: 'open',
    origin: 'native',
    optionsHash: doc.optionsHash,
    optionCount: 3,
    maxChoices: 1,
    closeTime: NOW + 3_600_000,
    onlyPosters: false,
    tallies: [1, 1, 0],
    ...fields
  });

describe('WavesChainPollsDb: polls made on the 6529 chain in the database', () => {
  const index = new WavesChainIndexDb(() => sqlExecutor);
  const polls = new WavesChainPollsDb(() => sqlExecutor);
  const mirrorDb = new WavesChainMirrorDb(() => sqlExecutor);

  beforeEach(async () => {
    await clearMirrorTables(sqlExecutor);
    for (const table of POLL_TABLES) {
      await sqlExecutor.execute(`delete from ${table}`);
    }
    await mapPrincipals(sqlExecutor, {
      [AUTHOR]: 'profile-author',
      [OTHER]: 'profile-other'
    });
    await index.upsert(
      'waves',
      [waveRow({ waveId: W, legacyId: WAVE, origin: 'legacy' })],
      stamp
    );
  });

  it('persists a multi-page backlog independently of the event cursor', async () => {
    const pending = Array.from(
      { length: 205 },
      (_, i) => `0x${i.toString(16).padStart(64, '0')}`
    );
    const progress = { nextLink: P2, pending };
    await polls.savePollProgress('network', progress, NOW);
    expect(await polls.loadPollProgress('network')).toEqual(progress);
    const empty = { nextLink: null, pending: [] };
    expect(await polls.loadPollProgress('other')).toEqual(empty);
    await polls.savePollProgress('network', empty, NOW);
    expect(await polls.loadPollProgress('network')).toEqual(empty);
  });

  function mirror(principals: Record<string, string | null>) {
    const gateway = {
      getTx: jest.fn(
        async (txId: string) =>
          ({
            status: 'final',
            row: {
              opType: POLL_BALLOT_SET_OP_TYPE,
              principal: principals[txId] ?? null,
              state: 'final'
            }
          }) as ChainTx
      )
    };
    const documents: DocumentSource = {
      get: async (cid) => (cid === doc.documentCid ? doc.bytes : null)
    };
    const step = new WavesChainPollsMirror(
      polls,
      (ids) => mirrorDb.profilesOfPrincipals(ids),
      new BallotActors(gateway),
      () => NOW
    );
    return (touched: string[] = [], full = false) => {
      const counter = new PlanCounter();
      return step
        .run({
          write: true,
          documents,
          counter,
          outOfTime: () => false,
          touched: new Set(touched),
          full
        })
        .then((report) => ({ report, counter }));
    };
  }

  it("links a chain poll to its maker's message, and shows the chain's ballots and tallies", async () => {
    await index.upsert('polls', [chainPoll(P1)], stamp);
    // A copy of the pointer on someone else's earlier message links nothing.
    await seedMessage(COPY, 'profile-other', NOW - 2_000);
    await seedMessage(DROP, 'profile-author', NOW - 1_000);
    await seedBallot(20, chainId('c1'), 0b001, T1);
    await seedBallot(21, chainId('c2'), 0b010, T2);
    const run = mirror({ [T1]: AUTHOR, [T2]: OTHER, [T3]: OTHER });

    const { report } = await run();
    expect(report).toMatchObject({ linked: 1, refused: 1, refreshed: 1 });
    const written = await sqlExecutor.execute<Record<string, unknown>>(
      `select id, wave_id, drop_id, closing_time, multichoice, anonymous,
              only_droppers_can_respond
         from ${DROP_POLLS_TABLE}`
    );
    expect(
      written.map((row) => ({
        ...row,
        closing_time: Number(row.closing_time),
        multichoice: Number(row.multichoice),
        anonymous: Number(row.anonymous),
        only_droppers_can_respond: Number(row.only_droppers_can_respond)
      }))
    ).toEqual([
      {
        id: P1,
        wave_id: WAVE,
        drop_id: DROP,
        closing_time: NOW + 3_600_000,
        multichoice: 0,
        anonymous: 0,
        only_droppers_can_respond: 0
      }
    ]);
    expect(
      (
        await sqlExecutor.execute<{ option_no: number; option_string: string }>(
          `select option_no, option_string from ${DROP_POLL_OPTIONS_TABLE}
            where poll_id = :id order by option_no`,
          { id: P1 }
        )
      ).map((row) => ({ ...row, option_no: Number(row.option_no) }))
    ).toEqual([
      { option_no: 1, option_string: 'Red' },
      { option_no: 2, option_string: 'Blue' },
      { option_no: 3, option_string: 'Green' }
    ]);
    expect(await polls.pollVotes(P1)).toEqual(
      expect.arrayContaining([
        { voterId: 'profile-author', optionNo: 1, voteTime: 20_000 },
        { voterId: 'profile-other', optionNo: 2, voteTime: 21_000 }
      ])
    );

    // A later ballot by the same identity moves its answer; nothing else.
    await seedBallot(22, chainId('c2'), 0b100, T3);
    await index.upsert('polls', [chainPoll(P1, { tallies: [1, 0, 1] })], {
      height: 22,
      generation: 1
    });
    const next = await run([P1]);
    expect(next.counter.changes.drop_poll_votes).toEqual({
      insert: 1,
      update: 0,
      delete: 1
    });
    const votes = await polls.pollVotes(P1);
    expect(votes).toHaveLength(2);
    expect(votes).toEqual(
      expect.arrayContaining([
        { voterId: 'profile-other', optionNo: 3, voteTime: 22_000 }
      ])
    );

    // The counts shown are the chain's tallies.
    const ctx: RequestContext = {};
    const shown = await new DropPollsDb(() => sqlExecutor).findPollsByDropIds(
      [DROP],
      ctx
    );
    expect(shown[DROP].options.map((o) => o.votes)).toEqual([1, 0, 1]);
  });

  it('writes a poll once: a second message, a deleted message and a taken one link nothing', async () => {
    await seedMessage(DROP, 'profile-author', NOW - 1_000);
    await seedMessage(LATER, 'profile-author', NOW - 500);
    const link = {
      pollId: P1,
      waveId: WAVE,
      dropId: DROP,
      closingTime: NOW + 1,
      multichoice: false,
      anonymous: false,
      onlyDroppersCanRespond: false,
      options: [
        { option_no: 1, option_string: 'Red' },
        { option_no: 2, option_string: 'Blue' }
      ]
    };
    expect(await polls.linkPoll(link)).toBe(true);
    expect(await polls.linkPoll(link)).toBe(false);
    expect(await polls.linkPoll({ ...link, dropId: LATER })).toBe(false);
    expect(await polls.linkPoll({ ...link, pollId: P2 })).toBe(false);
    expect(
      await polls.linkPoll({ ...link, pollId: P2, dropId: uuid(99) })
    ).toBe(false);
    expect(
      await sqlExecutor.execute(`select id from ${DROP_POLLS_TABLE}`)
    ).toEqual([{ id: P1 }]);
    expect(await count(DROP_POLL_OPTIONS_TABLE)).toBe(2);
  });

  it('writes a poll with the most choices, each the longest', async () => {
    await seedMessage(DROP, 'profile-author', NOW - 1_000);
    const options = Array.from({ length: 32 }, (_, i) => ({
      option_no: i + 1,
      option_string: `${i}`.padEnd(500, 'Ã©')
    }));
    expect(
      await polls.linkPoll({
        pollId: P1,
        waveId: WAVE,
        dropId: DROP,
        closingTime: NOW + 1,
        multichoice: true,
        anonymous: false,
        onlyDroppersCanRespond: false,
        options
      })
    ).toBe(true);
    const rows = await sqlExecutor.execute<{ option_string: string }>(
      `select option_string from ${DROP_POLL_OPTIONS_TABLE}
        where poll_id = :id order by option_no`,
      { id: P1 }
    );
    expect(rows.map((r) => r.option_string)).toEqual(
      options.map((o) => o.option_string)
    );
  });

  it('lists native polls closing in the window that are not linked yet, and finds their messages oldest first', async () => {
    await index.upsert(
      'polls',
      [
        chainPoll(P1),
        chainPoll(P2, { closeTime: NOW - 10 }),
        chainPoll(chainId('b3'), { origin: 'legacy', legacyId: uuid(3) })
      ],
      stamp
    );
    expect((await polls.unlinkedChainPolls(NOW)).map((p) => p.pollId)).toEqual([
      P1
    ]);
    expect(
      (await polls.unlinkedChainPolls(NOW - 100))
        .map((p) => p.pollId)
        .sort((a, b) => a.localeCompare(b))
    ).toEqual([P1, P2]);
    await seedMessage(LATER, 'profile-author', NOW - 500);
    await seedMessage(DROP, 'profile-author', NOW - 1_000);
    expect(await polls.pollMessages(P1, WAVE)).toEqual([
      {
        dropId: DROP,
        authorId: 'profile-author',
        dropType: 'CHAT',
        documentCid: doc.documentCid,
        hasPoll: false,
        createdAt: NOW - 1_000
      },
      {
        dropId: LATER,
        authorId: 'profile-author',
        dropType: 'CHAT',
        documentCid: doc.documentCid,
        hasPoll: false,
        createdAt: NOW - 500
      }
    ]);
    expect(await polls.pollMessages(P2, WAVE)).toEqual([]);
  });

  it('finds only the reserved keys in lower case', async () => {
    await seedMessage(DROP, 'profile-author', NOW - 1_000);
    // A message whose keys differ in case only: the column's collation
    // would match them.
    await sqlExecutor.execute(
      `insert into ${DROPS_TABLE}
         (id, author_id, drop_type, wave_id, created_at, updated_at, title,
          parts_count, signature, is_additional_action_promised,
          hide_link_preview, collapse_replies)
       values (:id, 'profile-other', :type, :wave, :at, :at, null, 1, null,
               0, 0, 0)`,
      { id: COPY, type: DropType.CHAT, wave: WAVE, at: NOW - 2_000 }
    );
    for (const [key, value] of [
      ['CHAIN_POLL', P1],
      ['Chain_Poll_Document', doc.documentCid]
    ]) {
      await sqlExecutor.execute(
        `insert into ${DROP_METADATA_TABLE} (drop_id, data_key, data_value, wave_id)
         values (:dropId, :key, :value, :wave)`,
        { dropId: COPY, key, value, wave: WAVE }
      );
    }
    expect((await polls.pollMessages(P1, WAVE)).map((m) => m.dropId)).toEqual([
      DROP
    ]);
  });

  it('writes one desired set of answers when two runs write at once, never both', async () => {
    await seedMessage(DROP, 'profile-author', NOW - 1_000);
    expect(
      await polls.linkPoll({
        pollId: P1,
        waveId: WAVE,
        dropId: DROP,
        closingTime: NOW + 1,
        multichoice: false,
        anonymous: false,
        onlyDroppersCanRespond: false,
        options: [
          { option_no: 1, option_string: 'Red' },
          { option_no: 2, option_string: 'Blue' }
        ]
      })
    ).toBe(true);
    const poll = { pollId: P1, waveId: WAVE, dropId: DROP, optionCount: 2 };
    const one = [{ voterId: 'profile-author', optionNo: 1, voteTime: 1 }];
    const other = [{ voterId: 'profile-other', optionNo: 2, voteTime: 2 }];
    for (let i = 0; i < 5; i++) {
      await Promise.all([
        polls.replacePollVotes(poll, one),
        polls.replacePollVotes(poll, other)
      ]);
      const votes = await polls.pollVotes(P1);
      expect([one, other]).toContainEqual(votes);
      await sqlExecutor.execute(`delete from ${DROP_POLL_VOTES_TABLE}`);
    }
  });

  it('reads the ballots of one poll in order, and changes no answers of a poll with no row', async () => {
    await seedBallot(31, chainId('c1'), 0b010, T2);
    await seedBallot(30, chainId('c1'), 0b001, T1);
    await seedBallot(32, chainId('c9'), 0b001, T1, P2);
    expect(await polls.ballotEvents(P1)).toEqual([
      {
        height: 30,
        seq: 0,
        blockTime: 30_000,
        cid: chainId('c1'),
        selection: 1,
        txId: T1
      },
      {
        height: 31,
        seq: 0,
        blockTime: 31_000,
        cid: chainId('c1'),
        selection: 2,
        txId: T2
      }
    ]);
    expect(
      await polls.replacePollVotes(
        { pollId: P1, waveId: WAVE, dropId: DROP, optionCount: 3 },
        [{ voterId: 'profile-author', optionNo: 1, voteTime: 1 }]
      )
    ).toEqual({ deleteVoters: [], deleteRows: 0, insert: [] });
    expect(await count(DROP_POLL_VOTES_TABLE)).toBe(0);
  });
});
