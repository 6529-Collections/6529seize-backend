import { objectId } from '@/chain-relay/chain-relay.service';
import {
  aBoardRow,
  aChainDecision,
  aChainDecisionState,
  aChainEntry,
  aChainVote,
  aCompetition,
  anEvent,
  applyWritesInMemory,
  aTargetState,
  chainId,
  someLookups,
  uuid
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import { EntryManifest } from './waves-chain-mirror.docs';
import {
  editTimesOf,
  entryVersions,
  ratingResets
} from './waves-chain-mirror.edits';
import { HistoryWrite, VoteEvent } from './waves-chain-mirror.history';
import { nativeEntryRowId } from './waves-chain-mirror.ids';
import {
  NativeEntryLookup,
  nativeEntryContent
} from './waves-chain-mirror.native-entries';
import { planDecision, planWrites } from './waves-chain-mirror.plan';
import { mapEntries } from './waves-chain-mirror.plan-support';
import { voteEventOf } from './waves-chain-mirror.service';
import {
  ChainDecisionState,
  ChainEntryRow,
  ChainVoteRow,
  TargetCompetitionState
} from './waves-chain-mirror.types';
import { WeightedRatings } from './waves-chain-mirror.weighted';

/**
 * Submission edits (rule version 16): an edit leaves the entry EDITED and
 * puts a new ACTIVE entry in its place, linked by EntryEditedTo. 6529.io
 * keeps one drop and one entry row, the first version's, which shows the
 * latest version; the votes on a replaced version count for nothing from
 * the edit's block.
 */

const D = chainId('d1');
const C = uuid(1);
const WAVE = uuid(900);
/** The first version: its id is the drop's. */
const E1 = chainId('e1');
/** Its edit, and an edit of that. */
const E2 = chainId('e2');
const E3 = chainId('e3');
const AUTHOR = chainId('a9');
const V1 = chainId('b1');
const V2 = chainId('b2');
const ROW = nativeEntryRowId(C, E1);
const CREATED = 1_764_500_000_000;
const EDIT_HEIGHT = 30;
const EDITED_AT = 1_764_500_300_000;
const EDIT2_HEIGHT = 40;
const EDITED2_AT = 1_764_500_600_000;
const NOW = 1_765_000_000_000;

const fields = (title: string) => ({
  wave_id: WAVE,
  drop_type: 'PARTICIPATORY',
  title,
  parts: [{ content: `${title}: the text`, media: [] }],
  metadata: [],
  referenced_nfts: [],
  mentioned_users: [],
  mentioned_waves: []
});

const contentOf = (title: string): NativeEntryLookup =>
  nativeEntryContent(
    {
      nonce: `0x${'5a'.repeat(16)}`,
      decision: D,
      wave: chainId('a0'),
      author: AUTHOR,
      createdAt: 1,
      consent: null,
      fields: fields(title)
    } as EntryManifest,
    { waveId: WAVE }
  );

const decision = aChainDecision({
  decisionId: D,
  legacyId: C,
  data: { configVersion: 3, counted: true, config: { timeLock: '0' } }
});

function native(
  entryId: string,
  more: Partial<ChainEntryRow> = {}
): ChainEntryRow {
  return aChainEntry({
    entryId,
    decisionId: D,
    legacyId: null,
    origin: 'native',
    author: AUTHOR,
    total: '0',
    data: { createdMs: CREATED, lastIncrease: { time: 0 } },
    ...more
  });
}

/** An entry an edit replaced: its total kept, linked to the next one. */
function edited(
  entryId: string,
  next: string,
  height: number,
  total = '0'
): ChainEntryRow {
  return native(entryId, {
    status: 'edited',
    total,
    data: {
      createdMs: CREATED,
      lastIncrease: { time: 0 },
      entryEditedTo: next,
      editedHeight: height
    }
  });
}

/** An entry as the node gives it, with its last change (`tLast`). */
const lastChanged = (entry: ChainEntryRow, tLast: number): ChainEntryRow => ({
  ...entry,
  data: { ...entry.data, tLast: String(tLast) }
});

const before = aChainDecisionState(decision, {
  entries: [native(E1, { total: '5' })],
  votes: [aChainVote(E1, V1, 5)],
  board: [aBoardRow(E1, 1, 5, 5)]
});

/** After E1's edit: V1's vote on E1 stays until it is released. */
function afterEdit(
  parts: {
    entries?: ChainEntryRow[];
    votes?: ChainVoteRow[];
    board?: ReturnType<typeof aBoardRow>[];
    editTimes?: Map<string, number> | null;
  } = {}
): ChainDecisionState {
  return aChainDecisionState(decision, {
    entries: parts.entries ?? [edited(E1, E2, EDIT_HEIGHT, '5'), native(E2)],
    votes: parts.votes ?? [aChainVote(E1, V1, 5)],
    board: parts.board ?? [aBoardRow(E2, 1, 0, 0)],
    ...(parts.editTimes === null
      ? {}
      : { editTimes: parts.editTimes ?? new Map([[E1, EDITED_AT]]) })
  });
}

const lookups = (
  nativeEntries: Record<string, NativeEntryLookup> = {
    [E1]: contentOf('First'),
    [E2]: contentOf('Second'),
    [E3]: contentOf('Third')
  },
  events: {
    voteEvents?: VoteEvent[];
    editBlockVotes?: VoteEvent[];
    releasedVotes?: Record<string, Record<string, string>>;
  } = {}
) =>
  someLookups({
    ...events,
    now: NOW,
    profiles: { [AUTHOR]: 'author', [V1]: 'p1', [V2]: 'p2' },
    blockTimes: {
      10: 5_000,
      [EDIT_HEIGHT]: EDITED_AT,
      35: EDITED_AT + 5_000,
      [EDIT2_HEIGHT]: EDITED2_AT
    },
    nativeEntries
  });

const empty = () => aTargetState(aCompetition({ id: C, waveId: WAVE }));

/** 6529.io once the mirror wrote the first version. */
function shown(): TargetCompetitionState {
  const target = empty();
  return applyWritesInMemory(
    target,
    planDecision({ chain: before, target, lookups: lookups() }).writes
  );
}

/** The rows a rebuild and a live run must agree on. */
const rowsOf = (t: TargetCompetitionState) => ({
  entries: t.entries,
  votes: t.votes,
  runtime: t.runtime,
  board: t.board
});

describe('submission edits: the versions of an entry', () => {
  it('follows the links from the first version to the latest, whatever order the entries come in', () => {
    const entries = [
      edited(E1, E2, EDIT_HEIGHT),
      edited(E2, E3, EDIT2_HEIGHT),
      native(E3)
    ];
    for (const order of [entries, [...entries].reverse()]) {
      const versions = entryVersions({
        entries: order,
        editTimes: new Map([
          [E1, EDITED_AT],
          [E2, EDITED2_AT]
        ])
      });
      expect([E1, E2, E3].map((e) => versions.rootOf(e))).toEqual([E1, E1, E1]);
      expect(versions.chainOf(E1)).toEqual([E1, E2, E3]);
      expect([E1, E2, E3].map((e) => versions.isLatest(e))).toEqual([
        false,
        false,
        true
      ]);
      expect([E1, E2, E3].map((e) => versions.madeAt(e))).toEqual([
        null,
        EDITED_AT,
        EDITED2_AT
      ]);
    }
  });

  it("takes each edit's time from the log's event at its block, else the replaced version's last change", () => {
    const entries = [
      edited(E1, E2, EDIT_HEIGHT),
      lastChanged(edited(E2, E3, EDIT2_HEIGHT), EDITED2_AT - 9_000),
      native(E3)
    ];
    const logged: Record<number, number> = {
      [EDIT_HEIGHT]: EDITED_AT,
      [EDIT2_HEIGHT]: EDITED2_AT
    };
    expect(editTimesOf(entries, (h) => logged[h] ?? null)).toEqual({
      times: new Map([
        [E1, EDITED_AT],
        [E2, EDITED2_AT]
      ]),
      bounded: []
    });
    // The index read past the second edit's block (a full read): the log
    // has no event there, and that entry alone takes its last change.
    expect(
      editTimesOf(entries, (h) => (h === EDIT_HEIGHT ? EDITED_AT : null))
    ).toEqual({
      times: new Map([
        [E1, EDITED_AT],
        [E2, EDITED2_AT - 9_000]
      ]),
      bounded: [E2]
    });
    // No height kept and no last change: its creation, still a bound.
    const noHeight = native(E1, {
      status: 'edited',
      data: { createdMs: CREATED, entryEditedTo: E2 }
    });
    expect(editTimesOf([noHeight, native(E2)], () => EDITED_AT)).toEqual({
      times: new Map([[E1, CREATED]]),
      bounded: [E1]
    });
  });

  it('maps every version to the one row: the latest, and later its withdrawal or win', () => {
    const target = shown();
    for (const status of ['active', 'withdrawn', 'winner']) {
      const entries = mapEntries(
        [edited(E1, E2, EDIT_HEIGHT), native(E2, { status })],
        target.entries
      );
      expect(entries.get(E2)?.id).toBe(ROW);
      expect(entries.has(E1)).toBe(false);
    }
  });
});

describe('submission edits: one drop per entry', () => {
  it("rewrites the first version's drop with the latest content, and makes no second drop", () => {
    const target = shown();
    const p = planDecision({ chain: afterEdit(), target, lookups: lookups() });
    expect(p.writes.nativeEntries).toEqual([
      expect.objectContaining({
        edit: true,
        entryRowId: ROW,
        dropId: E1,
        createdAt: CREATED,
        configVersion: 3,
        updatedAt: EDITED_AT,
        content: expect.objectContaining({ title: 'Second' })
      })
    ]);
    expect(p.changes.drops).toEqual({ insert: 0, update: 1, delete: 0 });
    expect(p.changes.competition_entries).toBeUndefined();
    expect(p.writes.entryRemovals).toEqual([]);
    expect(p.waiting.entry_without_row).toBeUndefined();
  });

  it('writes nothing the second time', () => {
    const target = shown();
    const chain = afterEdit();
    const first = planDecision({ chain, target, lookups: lookups() });
    const after = applyWritesInMemory(target, first.writes);
    expect(after.entries).toHaveLength(1);
    const second = planDecision({ chain, target: after, lookups: lookups() });
    expect(planWrites(second)).toBe(0);
  });

  it('follows a chain of edits to the latest version, on the same drop', () => {
    const target = applyWritesInMemory(
      shown(),
      planDecision({ chain: afterEdit(), target: shown(), lookups: lookups() })
        .writes
    );
    const chain = afterEdit({
      entries: [
        edited(E1, E2, EDIT_HEIGHT, '5'),
        edited(E2, E3, EDIT2_HEIGHT),
        native(E3)
      ],
      board: [aBoardRow(E3, 1, 0, 0)],
      editTimes: new Map([
        [E1, EDITED_AT],
        [E2, EDITED2_AT]
      ])
    });
    const p = planDecision({ chain, target, lookups: lookups() });
    expect(p.writes.nativeEntries).toEqual([
      expect.objectContaining({
        edit: true,
        entryRowId: ROW,
        dropId: E1,
        updatedAt: EDITED2_AT,
        content: expect.objectContaining({ title: 'Third' })
      })
    ]);
  });

  it('gives a rebuild the rows a live mirror reaches, in one edit or two', () => {
    const one = afterEdit();
    const two = afterEdit({
      entries: [
        edited(E1, E2, EDIT_HEIGHT, '5'),
        edited(E2, E3, EDIT2_HEIGHT),
        native(E3)
      ],
      board: [aBoardRow(E3, 1, 0, 0)],
      editTimes: new Map([
        [E1, EDITED_AT],
        [E2, EDITED2_AT]
      ])
    });
    const apply = (t: TargetCompetitionState, chain: ChainDecisionState) =>
      applyWritesInMemory(
        t,
        planDecision({ chain, target: t, lookups: lookups() }).writes
      );
    const live1 = apply(shown(), one);
    const live2 = apply(live1, two);
    expect(rowsOf(apply(empty(), one))).toEqual(rowsOf(live1));
    expect(rowsOf(apply(empty(), two))).toEqual(rowsOf(live2));
    // The rebuild writes the drop once, as the latest version.
    const rebuilt = planDecision({
      chain: two,
      target: empty(),
      lookups: lookups()
    });
    expect(rebuilt.writes.nativeEntries).toEqual([
      expect.objectContaining({
        edit: false,
        entryRowId: ROW,
        dropId: E1,
        createdAt: CREATED,
        updatedAt: EDITED2_AT,
        content: expect.objectContaining({ title: 'Third' })
      })
    ]);
  });

  it('plans the same whatever order the entries of a block come in', () => {
    const target = shown();
    const chain = afterEdit();
    const reversed = { ...chain, entries: [...chain.entries].reverse() };
    expect(
      planDecision({ chain: reversed, target, lookups: lookups() }).writes
    ).toEqual(planDecision({ chain, target, lookups: lookups() }).writes);
  });

  it("removes the row when the latest version is withdrawn, as any entry's", () => {
    const target = shown();
    const p = planDecision({
      chain: afterEdit({
        entries: [
          edited(E1, E2, EDIT_HEIGHT, '5'),
          native(E2, { status: 'withdrawn' })
        ],
        votes: [],
        board: []
      }),
      target,
      lookups: lookups()
    });
    expect(p.writes.entryRemovals).toEqual([
      expect.objectContaining({ id: ROW, dropId: E1 })
    ]);
    expect(p.writes.nativeEntries).toEqual([]);
  });

  it('keeps the content it shows while the new one is held, and resets the votes all the same', () => {
    const target = shown();
    const p = planDecision({
      chain: afterEdit(),
      target,
      lookups: lookups({
        [E1]: contentOf('First'),
        [E2]: { ok: false, reason: 'commitment_mismatch' }
      })
    });
    expect(p.writes.nativeEntries).toEqual([]);
    expect(p.waiting).toMatchObject({
      native_entry_held_commitment_mismatch: 1
    });
    expect(p.writes.votes.remove).toEqual(target.votes.map((v) => v.id));
    expect(
      p.writes.runtime.upsert.map((r) => [r.entryId, r.realTimeRating])
    ).toEqual([[ROW, 0]]);
  });

  it('waits, writing no content, for an edit with no time at all', () => {
    const p = planDecision({
      chain: afterEdit({ editTimes: null }),
      target: shown(),
      lookups: lookups()
    });
    expect(p.writes.nativeEntries).toEqual([]);
    expect(p.waiting).toMatchObject({ native_entry_edit_without_time: 1 });
  });
});

describe('submission edits: an index row behind the chain', () => {
  /** An entry's row with its place in the decision's list. */
  const placed = (entry: ChainEntryRow, place: number): ChainEntryRow => ({
    ...entry,
    data: { ...entry.data, listIndex: place }
  });

  it('makes no second drop while the new version shares its place with the entry it replaced, not yet read as edited', () => {
    const target = shown();
    // The new version's row is in; the replaced entry's is not read again.
    const behind = afterEdit({
      entries: [placed(native(E1, { total: '5' }), 0), placed(native(E2), 0)],
      board: [aBoardRow(E1, 1, 5, 5)],
      editTimes: null
    });
    const p = planDecision({ chain: behind, target, lookups: lookups() });
    expect(p.writes.nativeEntries).toEqual([]);
    expect(p.changes.drops?.insert ?? 0).toBe(0);
    expect(p.changes.competition_entries).toBeUndefined();
    expect(p.waiting).toMatchObject({ native_entry_place_shared: 1 });
    // Once it is, the edit goes into the first version's drop.
    const next = planDecision({
      chain: afterEdit({
        entries: [
          placed(edited(E1, E2, EDIT_HEIGHT, '5'), 0),
          placed(native(E2), 0)
        ]
      }),
      target: applyWritesInMemory(target, p.writes),
      lookups: lookups()
    });
    expect(next.writes.nativeEntries).toEqual([
      expect.objectContaining({ edit: true, entryRowId: ROW, dropId: E1 })
    ]);
    expect(next.waiting.native_entry_place_shared).toBeUndefined();
  });

  it('goes on with an edit whose drop exists while its new version shares its place', () => {
    // N, with a drop of its own, left the list in a block the index has not
    // read again; E1 had taken N's place before its edit.
    const N = chainId('e4');
    const contents = {
      [E1]: contentOf('First'),
      [E2]: contentOf('Second'),
      [N]: contentOf('Other')
    };
    const start = aChainDecisionState(decision, {
      entries: [native(E1, { total: '5' }), native(N)],
      votes: [aChainVote(E1, V1, 5)],
      board: [aBoardRow(E1, 1, 5, 5)]
    });
    const base = empty();
    const target = applyWritesInMemory(
      base,
      planDecision({ chain: start, target: base, lookups: lookups(contents) })
        .writes
    );
    const p = planDecision({
      chain: afterEdit({
        entries: [
          placed(edited(E1, E2, EDIT_HEIGHT, '5'), 0),
          placed(native(E2), 0),
          placed(native(N), 0)
        ]
      }),
      target,
      lookups: lookups(contents)
    });
    expect(p.writes.nativeEntries).toEqual([
      expect.objectContaining({
        edit: true,
        entryRowId: ROW,
        dropId: E1,
        content: expect.objectContaining({ title: 'Second' })
      })
    ]);
    expect(p.waiting.native_entry_place_shared).toBeUndefined();
  });

  it('holds a new drop, and not an edit, while new drops are held', () => {
    const held = { ...lookups(), newDropsHeld: true };
    const fresh = empty();
    const p = planDecision({ chain: before, target: fresh, lookups: held });
    expect(p.writes.nativeEntries).toEqual([]);
    expect(p.waiting).toMatchObject({ native_entry_full_read_after_gap: 1 });
    const edit = planDecision({
      chain: afterEdit(),
      target: shown(),
      lookups: held
    });
    expect(edit.writes.nativeEntries).toEqual([
      expect.objectContaining({ edit: true, entryRowId: ROW, dropId: E1 })
    ]);
    expect(edit.waiting.native_entry_full_read_after_gap).toBeUndefined();
  });

  it("makes one drop, under the first version's id, for an entry made and edited inside a feed gap", () => {
    // While the full read after the gap runs, the index has E2's row and
    // not yet E1's: E2 looks new, and waits.
    const fresh = empty();
    const during = planDecision({
      chain: aChainDecisionState(decision, { entries: [native(E2)] }),
      target: fresh,
      lookups: { ...lookups(), newDropsHeld: true }
    });
    expect(during.writes.nativeEntries).toEqual([]);
    expect(during.waiting).toMatchObject({
      native_entry_full_read_after_gap: 1
    });
    const target = applyWritesInMemory(fresh, during.writes);
    // Once the read ends, E1 is in, edited into E2: one drop, E1's.
    const after = planDecision({
      chain: afterEdit(),
      target,
      lookups: lookups()
    });
    expect(after.writes.nativeEntries).toEqual([
      expect.objectContaining({
        edit: false,
        entryRowId: ROW,
        dropId: E1,
        content: expect.objectContaining({ title: 'Second' })
      })
    ]);
    const written = applyWritesInMemory(target, after.writes);
    expect(written.entries.map((e) => e.dropId)).toEqual([E1]);
    // And no second drop after it.
    const again = planDecision({
      chain: afterEdit(),
      target: written,
      lookups: lookups()
    });
    expect(again.writes.nativeEntries.filter((w) => !w.edit)).toEqual([]);
    expect(
      applyWritesInMemory(written, again.writes).entries.map((e) => e.dropId)
    ).toEqual([E1]);
  });

  it("writes a new entry's drop after a withdrawal moved the last entry into the freed place", () => {
    // A and B have drops. A is withdrawn, and in the same block the chain
    // moves B, the last, into A's place; X then takes the next place.
    const A = chainId('e5');
    const B = chainId('e6');
    const X = chainId('e7');
    const contents = {
      [A]: contentOf('A'),
      [B]: contentOf('B'),
      [X]: contentOf('X')
    };
    const start = aChainDecisionState(decision, {
      entries: [placed(native(A), 0), placed(native(B), 1)]
    });
    const base = empty();
    const target = applyWritesInMemory(
      base,
      planDecision({ chain: start, target: base, lookups: lookups(contents) })
        .writes
    );
    const withdrawn = placed(native(A, { status: 'withdrawn' }), 0);
    const moved = aChainDecisionState(decision, {
      entries: [withdrawn, placed(native(B), 0), placed(native(X), 1)]
    });
    const p = planDecision({
      chain: moved,
      target,
      lookups: lookups(contents)
    });
    expect(p.writes.nativeEntries).toEqual([
      expect.objectContaining({ edit: false, dropId: X })
    ]);
    expect(p.waiting.native_entry_place_shared).toBeUndefined();
    // Had the index not read B's move yet, X would wait for it.
    const behind = aChainDecisionState(decision, {
      entries: [withdrawn, placed(native(B), 1), placed(native(X), 1)]
    });
    const q = planDecision({
      chain: behind,
      target,
      lookups: lookups(contents)
    });
    expect(q.writes.nativeEntries).toEqual([]);
    expect(q.waiting).toMatchObject({ native_entry_place_shared: 1 });
  });
});

describe("submission edits: the edit's time, from the log or the bound", () => {
  /** E1's last vote change, before its edit. */
  const LAST_CHANGE = EDITED_AT - 100_000;
  const entries = [
    lastChanged(edited(E1, E2, EDIT_HEIGHT, '5'), LAST_CHANGE),
    native(E2)
  ];
  const cases = [
    { from: 'the log', logged: { [EDIT_HEIGHT]: EDITED_AT }, at: EDITED_AT },
    { from: 'the bound', logged: {}, at: LAST_CHANGE }
  ] as { from: string; logged: Record<number, number>; at: number }[];

  for (const { from, logged, at } of cases) {
    it(`updates the decision with the time from ${from}, and a rebuild gives the rows a live run does`, () => {
      const { times } = editTimesOf(entries, (h) => logged[h] ?? null);
      const chain = afterEdit({ entries, editTimes: times });
      const target = shown();
      const p = planDecision({ chain, target, lookups: lookups() });
      expect(p.writes.nativeEntries).toEqual([
        expect.objectContaining({
          edit: true,
          entryRowId: ROW,
          dropId: E1,
          updatedAt: at,
          content: expect.objectContaining({ title: 'Second' })
        })
      ]);
      expect(p.writes.votes.remove).toEqual(target.votes.map((v) => v.id));
      expect(
        p.writes.runtime.upsert.map((r) => [r.entryId, r.realTimeRating])
      ).toEqual([[ROW, 0]]);
      const live = applyWritesInMemory(target, p.writes);
      expect(
        planWrites(planDecision({ chain, target: live, lookups: lookups() }))
      ).toBe(0);
      const rebuilt = applyWritesInMemory(
        empty(),
        planDecision({ chain, target: empty(), lookups: lookups() }).writes
      );
      expect(rowsOf(rebuilt)).toEqual(rowsOf(live));
    });
  }

  it('rates the row the same at a result after the edit, whichever time it took', () => {
    const stored = [
      {
        kind: 'AGGREGATE' as const,
        entryId: ROW,
        voterProfileId: '',
        value: 5,
        occurredAt: LAST_CHANGE,
        sequence: 1
      },
      {
        kind: 'VOTER' as const,
        entryId: ROW,
        voterProfileId: 'p1',
        value: 5,
        occurredAt: LAST_CHANGE,
        sequence: 1
      }
    ];
    const rated = cases.map(({ logged }) => {
      const { times } = editTimesOf(entries, (h) => logged[h] ?? null);
      const weighted = new WeightedRatings(
        stored,
        [],
        ratingResets(
          afterEdit({ entries, editTimes: times }),
          new Map([[E2, shown().entries[0]]])
        )
      );
      return [
        weighted.entryRating(ROW, EDITED_AT + 60_000, 0),
        weighted.voterVotes(ROW, EDITED_AT + 60_000, 0)
      ];
    });
    // No point of the latest version: none from history (the board takes
    // the chain's score), from either time.
    expect(rated).toEqual([
      [null, new Map()],
      [null, new Map()]
    ]);
  });

  it("rates it the same with a time lock whose window holds both the bound and the log's time", () => {
    const LOCK = 300_000;
    const at = EDITED_AT + 60_000;
    // The lock's window reaches back past both times the edit can take.
    expect(at - LOCK).toBeLessThan(LAST_CHANGE);
    const point = (
      kind: 'AGGREGATE' | 'VOTER',
      voterProfileId: string,
      value: number,
      occurredAt: number,
      sequence: number
    ) => ({ kind, entryId: ROW, voterProfileId, value, occurredAt, sequence });
    const stored = [
      // The replaced version's vote, from before the window.
      point('AGGREGATE', '', 5, at - LOCK - 60_000, 1),
      point('VOTER', 'p1', 5, at - LOCK - 60_000, 1),
      // A vote on the latest version after the edit.
      point('AGGREGATE', '', 6, EDITED_AT + 10_000, 2),
      point('VOTER', 'p2', 6, EDITED_AT + 10_000, 2)
    ];
    const rated = cases.map(({ logged }) => {
      const { times } = editTimesOf(entries, (h) => logged[h] ?? null);
      const weighted = new WeightedRatings(
        stored,
        [],
        ratingResets(
          afterEdit({ entries, editTimes: times }),
          new Map([[E2, shown().entries[0]]])
        )
      );
      return [
        weighted.entryRating(ROW, at, LOCK),
        weighted.voterVotes(ROW, at, LOCK)
      ];
    });
    // The latest version's 6 for the last 50 s of the 300 s window: 1,
    // from either time.
    expect(rated).toEqual([
      [1, new Map([['p2', 1]])],
      [1, new Map([['p2', 1]])]
    ]);
    // Without the edit the replaced version's vote would count.
    expect(new WeightedRatings(stored, []).entryRating(ROW, at, LOCK)).toBe(5);
  });

  describe('a second edit', () => {
    /** E2 unvoted since the edit that made it: its tLast is that edit's. */
    const twice = [
      edited(E1, E2, EDIT_HEIGHT, '5'),
      lastChanged(edited(E2, E3, EDIT2_HEIGHT), EDITED_AT),
      native(E3)
    ];
    const afterTwo = (times: Map<string, number>) =>
      afterEdit({
        entries: twice,
        board: [aBoardRow(E3, 1, 0, 0)],
        editTimes: times
      });
    /** 6529.io showing E2, the first edit's time from the log. */
    function showingSecond(): TargetCompetitionState {
      const target = shown();
      return applyWritesInMemory(
        target,
        planDecision({ chain: afterEdit(), target, lookups: lookups() }).writes
      );
    }

    it("shows the latest version when the log lacks its edit's block and the bound would equal the drop's time, and a rebuild agrees", () => {
      const target = showingSecond();
      expect(target.entries.map((e) => e.dropUpdatedAt)).toEqual([EDITED_AT]);
      const logged: Record<number, number> = { [EDIT_HEIGHT]: EDITED_AT };
      const found = editTimesOf(twice, (h) => logged[h] ?? null);
      // Later than the first edit, so not the time the drop shows.
      expect(found.times).toEqual(
        new Map([
          [E1, EDITED_AT],
          [E2, EDITED_AT + 1]
        ])
      );
      expect(found.bounded).toEqual([E2]);
      // The same in either order of the entries.
      expect(
        editTimesOf([...twice].reverse(), (h) => logged[h] ?? null).times
      ).toEqual(found.times);
      const chain = afterTwo(found.times);
      const p = planDecision({ chain, target, lookups: lookups() });
      expect(p.writes.nativeEntries).toEqual([
        expect.objectContaining({
          edit: true,
          entryRowId: ROW,
          dropId: E1,
          updatedAt: EDITED_AT + 1,
          content: expect.objectContaining({ title: 'Third' })
        })
      ]);
      const live = applyWritesInMemory(target, p.writes);
      expect(
        planWrites(planDecision({ chain, target: live, lookups: lookups() }))
      ).toBe(0);
      const rebuilt = applyWritesInMemory(
        empty(),
        planDecision({ chain, target: empty(), lookups: lookups() }).writes
      );
      expect(rowsOf(rebuilt)).toEqual(rowsOf(live));
    });

    it('takes the log time of both edits when the log has both blocks', () => {
      const logged: Record<number, number> = {
        [EDIT_HEIGHT]: EDITED_AT,
        [EDIT2_HEIGHT]: EDITED2_AT
      };
      const found = editTimesOf(twice, (h) => logged[h] ?? null);
      expect(found).toEqual({
        times: new Map([
          [E1, EDITED_AT],
          [E2, EDITED2_AT]
        ]),
        bounded: []
      });
      const p = planDecision({
        chain: afterTwo(found.times),
        target: showingSecond(),
        lookups: lookups()
      });
      expect(p.writes.nativeEntries).toEqual([
        expect.objectContaining({
          edit: true,
          dropId: E1,
          updatedAt: EDITED2_AT,
          content: expect.objectContaining({ title: 'Third' })
        })
      ]);
    });

    it("takes the replaced version's last change alone when the blocks are the same or one is unknown", () => {
      const logged: Record<number, number> = { [EDIT_HEIGHT]: EDITED_AT };
      const sameBlock = [
        edited(E1, E2, EDIT_HEIGHT, '5'),
        lastChanged(edited(E2, E3, EDIT_HEIGHT), EDITED_AT),
        native(E3)
      ];
      // Neither block in the log: both bounds.
      expect(editTimesOf(sameBlock, () => null).times.get(E2)).toBe(EDITED_AT);
      const unknownBlock = [
        edited(E1, E2, EDIT_HEIGHT, '5'),
        lastChanged(
          native(E2, {
            status: 'edited',
            data: {
              createdMs: CREATED,
              lastIncrease: { time: 0 },
              entryEditedTo: E3
            }
          }),
          EDITED_AT
        ),
        native(E3)
      ];
      expect(
        editTimesOf(unknownBlock, (h) => logged[h] ?? null).times.get(E2)
      ).toBe(EDITED_AT);
    });
  });
});

describe("submission edits: the replaced version's votes count for nothing", () => {
  it('removes the old votes from the row, and rates it from the latest version alone', () => {
    const target = shown();
    expect(target.votes.map((v) => [v.entryId, v.voterProfileId])).toEqual([
      [ROW, 'p1']
    ]);
    const p = planDecision({ chain: afterEdit(), target, lookups: lookups() });
    expect(p.writes.votes.remove).toEqual([target.votes[0].id]);
    expect(p.writes.votes.upsert).toEqual([]);
    expect(
      p.writes.runtime.upsert.map((r) => [r.entryId, r.realTimeRating])
    ).toEqual([[ROW, 0]]);
    expect(
      p.writes.board.upsert.map((b) => [b.entryId, b.dropId, b.rank])
    ).toEqual([[ROW, E1, 1]]);
    // The replaced version's vote waits for nothing: it has no row.
    expect(p.waiting.vote_entry_without_row).toBeUndefined();
  });

  it("gives the row the latest version's last increase, none while it has none, and a rebuild agrees", () => {
    const INCREASED = CREATED + 60_000;
    const increased = aChainDecisionState(decision, {
      entries: [
        native(E1, {
          total: '5',
          data: { createdMs: CREATED, lastIncrease: { time: INCREASED } }
        })
      ],
      votes: [aChainVote(E1, V1, 5)],
      board: [aBoardRow(E1, 1, 5, 5)]
    });
    const fresh = empty();
    const target = applyWritesInMemory(
      fresh,
      planDecision({ chain: increased, target: fresh, lookups: lookups() })
        .writes
    );
    const increasedAt = (t: TargetCompetitionState) =>
      t.runtime.map((r) => [r.entryId, r.lastIncreasedAt]);
    expect(increasedAt(target)).toEqual([[ROW, INCREASED]]);
    // E2 has no vote yet.
    const chain = afterEdit();
    const live = applyWritesInMemory(
      target,
      planDecision({ chain, target, lookups: lookups() }).writes
    );
    expect(increasedAt(live)).toEqual([[ROW, null]]);
    const rebuilt = applyWritesInMemory(
      empty(),
      planDecision({ chain, target: empty(), lookups: lookups() }).writes
    );
    expect(increasedAt(rebuilt)).toEqual([[ROW, null]]);
    expect(rowsOf(rebuilt)).toEqual(rowsOf(live));
  });

  // The store reads a decision's entries ordered by id; the other order
  // shows the result does not hang on it.
  for (const byIdOrder of [true, false]) {
    const order = byIdOrder
      ? "in the store's order (by id)"
      : 'in the reverse order';
    it(`gives the row the latest version's last increase when its id sorts before the version it replaced, with the entries ${order}`, () => {
      // F, the first version, sorts after E2, its edit: the order of the
      // ids does not choose the version the row follows.
      const F = chainId('f1');
      expect(E2 < F).toBe(true);
      const ROW_F = nativeEntryRowId(C, F);
      const OLD = CREATED + 60_000;
      const INCREASED = EDITED_AT + 10_000;
      const contents = { [F]: contentOf('First'), [E2]: contentOf('Second') };
      const first = aChainDecisionState(decision, {
        entries: [
          native(F, {
            total: '5',
            data: { createdMs: CREATED, lastIncrease: { time: OLD } }
          })
        ],
        votes: [aChainVote(F, V1, 5)],
        board: [aBoardRow(F, 1, 5, 5)]
      });
      const fresh = empty();
      const target = applyWritesInMemory(
        fresh,
        planDecision({
          chain: first,
          target: fresh,
          lookups: lookups(contents)
        }).writes
      );
      const increasedAt = (t: TargetCompetitionState) =>
        t.runtime.map((r) => [r.entryId, r.lastIncreasedAt]);
      expect(increasedAt(target)).toEqual([[ROW_F, OLD]]);
      const byId = [
        native(F, {
          status: 'edited',
          total: '5',
          data: {
            createdMs: CREATED,
            lastIncrease: { time: OLD },
            entryEditedTo: E2,
            editedHeight: EDIT_HEIGHT
          }
        }),
        native(E2, {
          total: '3',
          data: { createdMs: CREATED, lastIncrease: { time: INCREASED } }
        })
      ].sort((a, b) => (a.entryId < b.entryId ? -1 : 1));
      const chain = afterEdit({
        entries: byIdOrder ? byId : byId.reverse(),
        votes: [aChainVote(F, V1, 5), aChainVote(E2, V2, 3, 35)],
        board: [aBoardRow(E2, 1, 3, 3)],
        editTimes: new Map([[F, EDITED_AT]])
      });
      const live = applyWritesInMemory(
        target,
        planDecision({ chain, target, lookups: lookups(contents) }).writes
      );
      expect(increasedAt(live)).toEqual([[ROW_F, INCREASED]]);
      const rebuilt = applyWritesInMemory(
        empty(),
        planDecision({ chain, target: empty(), lookups: lookups(contents) })
          .writes
      );
      expect(increasedAt(rebuilt)).toEqual([[ROW_F, INCREASED]]);
      expect(rowsOf(rebuilt)).toEqual(rowsOf(live));
    });
  }

  it('credits a vote on the latest version to the one row', () => {
    const target = shown();
    const p = planDecision({
      chain: afterEdit({
        entries: [edited(E1, E2, EDIT_HEIGHT, '5'), native(E2, { total: '3' })],
        votes: [aChainVote(E1, V1, 5), aChainVote(E2, V2, 3, 35)],
        board: [aBoardRow(E2, 1, 3, 3)]
      }),
      target,
      lookups: lookups()
    });
    expect(
      p.writes.votes.upsert.map((v) => [
        v.entryId,
        v.voterProfileId,
        v.value,
        v.updatedAt
      ])
    ).toEqual([[ROW, 'p2', 3, EDITED_AT + 5_000]]);
    expect(p.writes.votes.remove).toEqual([target.votes[0].id]);
    expect(
      p.writes.runtime.upsert.map((r) => [r.entryId, r.realTimeRating])
    ).toEqual([[ROW, 3]]);
  });

  it("restarts the row's weighted ratings at the edit, the latest version's votes counting from then", () => {
    const stored = [
      {
        kind: 'AGGREGATE' as const,
        entryId: ROW,
        voterProfileId: '',
        value: 5,
        occurredAt: EDITED_AT - 60_000,
        sequence: 1
      },
      {
        kind: 'VOTER' as const,
        entryId: ROW,
        voterProfileId: 'p1',
        value: 5,
        occurredAt: EDITED_AT - 60_000,
        sequence: 1
      }
    ];
    const resets = ratingResets(
      afterEdit(),
      new Map([[E2, shown().entries[0]]])
    );
    expect(resets).toEqual(new Map([[ROW, { at: EDITED_AT, latest: E2 }]]));
    const weighted = new WeightedRatings(stored, [], resets);
    // No point since the edit: no rating from history.
    expect(weighted.entryRating(ROW, EDITED_AT + 1, 0)).toBeNull();
    expect(weighted.voterVotes(ROW, EDITED_AT + 1, 0)).toEqual(new Map());
    // A point of the latest version since: it alone counts.
    const since = new WeightedRatings(
      [
        ...stored,
        { ...stored[0], value: 2, occurredAt: EDITED_AT + 1, sequence: 2 }
      ],
      [],
      resets
    );
    expect(since.entryRating(ROW, EDITED_AT + 60_000, 60_000)).toBe(1);
    // Before the edit the old votes stood.
    const unreset = new WeightedRatings(stored, []);
    expect(unreset.entryRating(ROW, EDITED_AT + 1, 0)).toBe(5);
  });

  it('writes no history for a change the log reads on the replaced version after its edit', () => {
    // As the index logs a vote record of E1 that moved after the edit, its
    // stored value unknown and its voter under reduction: a scan's cut.
    const cut = voteEventOf(
      anEvent(35, 2, {
        kind: 'VOTE',
        origin: 'SCAN',
        decisionId: D,
        entryId: E1,
        actor: V1,
        data: { oldValue: null, newValue: '4', entryTotalAfter: '5' }
      })
    )!;
    // A change on E1 in the edit's own block, before the edit, stays.
    const atEdit = voteEventOf(
      anEvent(EDIT_HEIGHT, 1, {
        kind: 'VOTE',
        decisionId: D,
        entryId: E1,
        actor: V1,
        data: { oldValue: '5', newValue: '7', entryTotalAfter: '7' }
      })
    )!;
    const p = planDecision({
      chain: afterEdit(),
      target: shown(),
      lookups: lookups(undefined, { voteEvents: [atEdit, cut] })
    });
    expect(
      p.writes.history.map((h) => [h.height, h.seq, h.entryRowId, h.reason])
    ).toEqual([[EDIT_HEIGHT, 1, ROW, null]]);
  });
});

describe("submission edits: votes on the new version in its edit's own block", () => {
  // The chain's id of the edit's new entry: ObjectId(txId, 0, 0x0603).
  const EDIT_TX = `0x${'7e'.repeat(32)}`;
  const NEXT = objectId(EDIT_TX, 0, 0x0603);
  const LOCK = 60_000;
  const locked = aChainDecision({
    decisionId: D,
    legacyId: C,
    nextResultTime: EDITED_AT + 2 * LOCK,
    data: { configVersion: 3, counted: true, config: { timeLock: '0' } }
  });
  const lockedEmpty = () =>
    aTargetState(
      aCompetition({
        id: C,
        waveId: WAVE,
        decisionConfig: { time_lock_ms: LOCK, next_decision_time: null }
      })
    );
  const contents = {
    [E1]: contentOf('First'),
    [NEXT]: contentOf('Second')
  };
  const vote = (
    height: number,
    seq: number,
    blockTime: number,
    entryId: string,
    voter: string,
    oldValue: string | null,
    newValue: string
  ): VoteEvent => ({
    height,
    seq,
    blockTime,
    origin: 'OPERATION',
    entryId,
    voter,
    oldValue,
    newValue,
    entryTotalAfter: newValue
  });
  // V1 votes 5 on E1. In the edit's block V1 raises it to 7, then E1 is
  // edited (seq 2), then V2 votes 3 on the new version.
  const first = vote(10, 0, 5_000, E1, V1, null, '5');
  const onOld = vote(EDIT_HEIGHT, 1, EDITED_AT, E1, V1, '5', '7');
  const onNew = vote(EDIT_HEIGHT, 3, EDITED_AT, NEXT, V2, null, '3');
  const beforeChain = aChainDecisionState(locked, {
    entries: [native(E1, { total: '5' })],
    votes: [aChainVote(E1, V1, 5)],
    board: [aBoardRow(E1, 1, 5, 5)]
  });
  const afterChain = (newVote: boolean) =>
    aChainDecisionState(locked, {
      entries: [
        edited(E1, NEXT, EDIT_HEIGHT, '7'),
        native(NEXT, { total: newVote ? '3' : '0' })
      ],
      votes: [
        aChainVote(E1, V1, 7, EDIT_HEIGHT),
        ...(newVote ? [aChainVote(NEXT, V2, 3, EDIT_HEIGHT)] : [])
      ],
      board: [aBoardRow(NEXT, 1, newVote ? 3 : 0, newVote ? 3 : 0)],
      editTimes: new Map([[E1, EDITED_AT]])
    });

  /** The score points the history writes store, as applyHistoryWrites does. */
  const stored = (history: readonly HistoryWrite[], from: number) =>
    history.flatMap((w, i) => [
      {
        kind: 'AGGREGATE' as const,
        entryId: w.entryRowId,
        voterProfileId: '',
        value: w.aggregate,
        occurredAt: w.occurredAt,
        sequence: from + i + 1
      },
      ...(w.voterProfileId
        ? [
            {
              kind: 'VOTER' as const,
              entryId: w.entryRowId,
              voterProfileId: w.voterProfileId,
              value: w.value,
              occurredAt: w.occurredAt,
              sequence: from + i + 1
            }
          ]
        : [])
    ]);

  /** One run: its plan, and 6529.io after it, with the history it stored. */
  function run(
    target: TargetCompetitionState,
    chain: ChainDecisionState,
    voteEvents: VoteEvent[],
    editBlockVotes: VoteEvent[]
  ) {
    const p = planDecision({
      chain,
      target,
      lookups: lookups(contents, { voteEvents, editBlockVotes })
    });
    const after = applyWritesInMemory(target, p.writes);
    return {
      p,
      after: {
        ...after,
        scoreHistory: [
          ...target.scoreHistory,
          ...stored(p.writes.history, target.scoreHistory.length)
        ]
      }
    };
  }

  const decisionRatings = (t: TargetCompetitionState) =>
    t.board.map((b) => [b.entryId, b.decisionRating]);

  it('rates a vote there the same in a live run, the run after it, and a rebuild', () => {
    // What the mirror reads from the log every run: the new version's
    // votes at its edit's height.
    const editBlock = [onNew];
    const chain = afterChain(true);
    const a = run(lockedEmpty(), beforeChain, [first], []);
    const b = run(a.after, chain, [onOld, onNew], editBlock);
    expect(decisionRatings(b.after)).toEqual([[ROW, 3]]);
    const c = run(b.after, chain, [], editBlock);
    expect(planWrites(c.p)).toBe(0);
    const rebuilt = run(lockedEmpty(), chain, [first, onOld, onNew], editBlock);
    expect(rowsOf(c.after)).toEqual(rowsOf(rebuilt.after));
    expect(decisionRatings(c.after)).toEqual([[ROW, 3]]);
  });

  it('takes them from the log in every run when the latest version also has votes in a later block', () => {
    // V2 votes 3 in the edit's block, then raises it to 5 at height 40, a
    // later block at EDITED2_AT (no second edit here). The next result is
    // 30 s after that, so its 60 s window holds 30 s at 3 and 30 s at 5:
    // (3 * 30_000 + 5 * 30_000) / 60_000 = 4. Without the edit block's vote
    // the row stays at 0 until the raise: 5 * 30_000 / 60_000 = 2.5, which
    // floors to 2. The chain's score, the rating now, is 5.
    const due = { ...locked, nextResultTime: EDITED2_AT + LOCK / 2 };
    const raised = vote(EDIT2_HEIGHT, 0, EDITED2_AT, NEXT, V2, '3', '5');
    const editBlock = [onNew];
    const start = aChainDecisionState(due, {
      entries: [native(E1, { total: '5' })],
      votes: [aChainVote(E1, V1, 5)],
      board: [aBoardRow(E1, 1, 5, 5)]
    });
    const edit = (total: number, height: number) =>
      aChainDecisionState(due, {
        entries: [
          edited(E1, NEXT, EDIT_HEIGHT, '7'),
          native(NEXT, { total: String(total) })
        ],
        votes: [
          aChainVote(E1, V1, 7, EDIT_HEIGHT),
          aChainVote(NEXT, V2, total, height)
        ],
        board: [aBoardRow(NEXT, 1, total, total)],
        editTimes: new Map([[E1, EDITED_AT]])
      });
    const atRaise = edit(5, EDIT2_HEIGHT);
    const a = run(lockedEmpty(), start, [first], []);
    const b = run(a.after, edit(3, EDIT_HEIGHT), [onOld, onNew], editBlock);
    const c = run(b.after, atRaise, [raised], editBlock);
    expect(decisionRatings(c.after)).toEqual([[ROW, 4]]);
    const d = run(c.after, atRaise, [], editBlock);
    expect(planWrites(d.p)).toBe(0);
    expect(decisionRatings(d.after)).toEqual([[ROW, 4]]);
    const rebuilt = run(
      lockedEmpty(),
      atRaise,
      [first, onOld, onNew, raised],
      editBlock
    );
    expect(decisionRatings(rebuilt.after)).toEqual([[ROW, 4]]);
  });

  it("still counts nothing of the replaced version's votes from earlier in that block", () => {
    const chain = afterChain(false);
    const a = run(lockedEmpty(), beforeChain, [first], []);
    const b = run(a.after, chain, [onOld], []);
    const c = run(b.after, chain, [], []);
    const rebuilt = run(lockedEmpty(), chain, [first, onOld], []);
    expect(planWrites(c.p)).toBe(0);
    expect(rowsOf(c.after)).toEqual(rowsOf(rebuilt.after));
    expect(decisionRatings(c.after)).toEqual([[ROW, 0]]);
    // Its history keeps it, before the edit.
    expect(b.p.writes.history.map((h) => [h.occurredAt, h.value])).toEqual([
      [EDITED_AT, 7]
    ]);
  });

  it("takes the chain's score while the log has none of the latest version's votes", () => {
    // V2 voted 3 on the new version at height 35, where the log has no
    // events.
    const chain = aChainDecisionState(locked, {
      entries: [
        edited(E1, NEXT, EDIT_HEIGHT, '7'),
        native(NEXT, { total: '3' })
      ],
      votes: [aChainVote(E1, V1, 7, EDIT_HEIGHT), aChainVote(NEXT, V2, 3, 35)],
      board: [aBoardRow(NEXT, 1, 3, 3)],
      editTimes: new Map([[E1, EDITED_AT]])
    });
    const a = run(lockedEmpty(), beforeChain, [first], []);
    const b = run(a.after, chain, [onOld], []);
    expect(decisionRatings(b.after)).toEqual([[ROW, 3]]);
    const c = run(b.after, chain, [], []);
    const rebuilt = run(lockedEmpty(), chain, [first, onOld], []);
    expect(planWrites(c.p)).toBe(0);
    expect(rowsOf(c.after)).toEqual(rowsOf(rebuilt.after));
  });
});

describe('submission edits: the notice to the voters an edit reset', () => {
  /** A voter 6529.io has no profile of. */
  const V3 = chainId('b3');
  const onFirst = [
    aChainVote(E1, V1, 100),
    aChainVote(E1, V2, -1),
    aChainVote(E1, AUTHOR, 7),
    aChainVote(E1, V3, 4)
  ];
  const voted = aChainDecisionState(decision, {
    entries: [native(E1, { total: '110' })],
    votes: onFirst,
    board: [aBoardRow(E1, 1, 110, 110)]
  });
  /** 6529.io showing the first version and its mapped voters' votes. */
  function shownVoted(): TargetCompetitionState {
    const target = empty();
    return applyWritesInMemory(
      target,
      planDecision({ chain: voted, target, lookups: lookups() }).writes
    );
  }
  const editedVoted = (votes = onFirst) =>
    afterEdit({
      entries: [edited(E1, E2, EDIT_HEIGHT, '110'), native(E2)],
      votes
    });

  it("plans one notice per voter it reset, with the voter's own number, the author and unmapped voters left out", () => {
    const target = shownVoted();
    expect(target.entries[0].submitterId).toBe('author');
    expect(target.votes.map((v) => v.voterProfileId).sort()).toEqual([
      'author',
      'p1',
      'p2'
    ]);
    const p = planDecision({
      chain: editedVoted(),
      target,
      lookups: lookups()
    });
    expect(p.writes.creditReleases).toEqual([
      {
        entryRowId: ROW,
        replacedEntryId: E1,
        occurredAt: EDITED_AT,
        recipients: [
          { voterProfileId: 'p1', amount: 100 },
          { voterProfileId: 'p2', amount: 1 }
        ]
      }
    ]);
    expect(p.changes.voting_credit_releases).toEqual({
      insert: 1,
      update: 0,
      delete: 0
    });
  });

  it('plans it once: the run after the reset plans none, and nor does a rebuild', () => {
    const chain = editedVoted();
    const target = shownVoted();
    const first = planDecision({ chain, target, lookups: lookups() });
    const after = applyWritesInMemory(target, first.writes);
    const again = planDecision({ chain, target: after, lookups: lookups() });
    expect(again.writes.creditReleases).toEqual([]);
    expect(planWrites(again)).toBe(0);
    const rebuilt = planDecision({
      chain,
      target: empty(),
      lookups: lookups()
    });
    expect(rebuilt.writes.creditReleases).toEqual([]);
  });

  it('counts a vote a release took off since, at the value it had', () => {
    const p = planDecision({
      chain: editedVoted(onFirst.filter((v) => v.voter !== V1)),
      target: shownVoted(),
      lookups: lookups(undefined, { releasedVotes: { [E1]: { [V1]: '100' } } })
    });
    expect(p.writes.creditReleases?.[0].recipients).toEqual([
      { voterProfileId: 'p1', amount: 100 },
      { voterProfileId: 'p2', amount: 1 }
    ]);
  });

  it('plans none for an edit with no vote to reset', () => {
    const p = planDecision({
      chain: editedVoted([aChainVote(E1, AUTHOR, 7)]),
      target: shownVoted(),
      lookups: lookups()
    });
    expect(p.writes.creditReleases).toEqual([]);
  });

  it('gives each edit of a chain of edits its own notice, at its own time', () => {
    const p = planDecision({
      chain: afterEdit({
        entries: [
          edited(E1, E2, EDIT_HEIGHT, '110'),
          edited(E2, E3, EDIT2_HEIGHT, '3'),
          native(E3)
        ],
        votes: [...onFirst, aChainVote(E2, V2, 3, 35)],
        board: [aBoardRow(E3, 1, 0, 0)],
        editTimes: new Map([
          [E1, EDITED_AT],
          [E2, EDITED2_AT]
        ])
      }),
      target: shownVoted(),
      lookups: lookups()
    });
    expect(
      p.writes.creditReleases?.map((r) => [
        r.replacedEntryId,
        r.occurredAt,
        r.recipients
      ])
    ).toEqual([
      [
        E1,
        EDITED_AT,
        [
          { voterProfileId: 'p1', amount: 100 },
          { voterProfileId: 'p2', amount: 1 }
        ]
      ],
      [E2, EDITED2_AT, [{ voterProfileId: 'p2', amount: 3 }]]
    ]);
  });

  it('after an edit 6529.io shows, plans only the edits after it', () => {
    const target = shownVoted();
    const shownEdit = applyWritesInMemory(
      target,
      planDecision({ chain: editedVoted(), target, lookups: lookups() }).writes
    );
    expect(shownEdit.entries[0].dropUpdatedAt).toBe(EDITED_AT);
    const p = planDecision({
      chain: afterEdit({
        entries: [
          edited(E1, E2, EDIT_HEIGHT, '110'),
          edited(E2, E3, EDIT2_HEIGHT, '3'),
          native(E3)
        ],
        votes: [...onFirst, aChainVote(E2, V2, 3, 35)],
        board: [aBoardRow(E3, 1, 0, 0)],
        editTimes: new Map([
          [E1, EDITED_AT],
          [E2, EDITED2_AT]
        ])
      }),
      target: shownEdit,
      lookups: lookups()
    });
    expect(p.writes.creditReleases).toEqual([
      {
        entryRowId: ROW,
        replacedEntryId: E2,
        occurredAt: EDITED2_AT,
        recipients: [{ voterProfileId: 'p2', amount: 3 }]
      }
    ]);
  });

  it('while the new content is held, plans it with the reset, and counts it in no run after', () => {
    const held = lookups({
      [E1]: contentOf('First'),
      [E2]: { ok: false, reason: 'commitment_mismatch' }
    });
    const chain = editedVoted();
    const target = shownVoted();
    const first = planDecision({ chain, target, lookups: held });
    expect(first.writes.nativeEntries).toEqual([]);
    expect(first.writes.creditReleases?.map((r) => r.replacedEntryId)).toEqual([
      E1
    ]);
    // It goes with the reset's own writes.
    expect(first.writes.votes.remove).toHaveLength(target.votes.length);
    const after = applyWritesInMemory(target, first.writes);
    const again = planDecision({ chain, target: after, lookups: held });
    expect(again.changes.voting_credit_releases).toBeUndefined();
  });
});
