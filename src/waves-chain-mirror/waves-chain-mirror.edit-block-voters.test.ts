import {
  aChainDecision,
  aChainDecisionState,
  aChainEntry,
  aChainResult,
  aCompetition,
  anEvent,
  aTargetEntry,
  aTargetState,
  chainId,
  FakeMirrorIndex,
  FakeMirrorStore
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import {
  nativeCompetitionId,
  nativeEntryRowId,
  resultDecisionId
} from './waves-chain-mirror.ids';
import {
  WavesChainMirror,
  WavesChainMirrorSettings
} from './waves-chain-mirror.service';
import { TargetScorePoint } from './waves-chain-mirror.types';

const D = chainId('d7');
const C = nativeCompetitionId(D);
const E1 = chainId('e1');
const E2 = chainId('e2');
const V = chainId('b2');
const PROFILE = 'profile-b2';
const ROW = nativeEntryRowId(C, E1);
const NOW = 1_765_000_000_000;
const EDIT_HEIGHT = 30;
const EDIT_AT = 1_764_000_030_000;
const CREATED = EDIT_AT - 300_000;
/** V takes its vote back 30 s after the edit, in the next block. */
const TAKEN_BACK = EDIT_AT + 30_000;
const LOCK = 60_000;
/** The result's window: from 15 s before the edit to 45 s after it. */
const RESULT = EDIT_AT + 45_000;
const SETTLED_HEIGHT = 40;

const WRITE: WavesChainMirrorSettings = {
  write: true,
  frozen: true,
  keepMainStage: false,
  mainStageWaveId: null
};

const vote = (
  height: number,
  seq: number,
  blockTime: number,
  oldValue: string,
  newValue: string
) =>
  anEvent(height, seq, {
    kind: 'VOTE',
    decisionId: D,
    entryId: E2,
    actor: V,
    blockTime,
    data: { oldValue, newValue, entryTotalAfter: newValue }
  });

/** A score point 6529.io stored when one of V's events was new. */
const point = (
  kind: TargetScorePoint['kind'],
  value: number,
  occurredAt: number,
  sequence: number
): TargetScorePoint => ({
  kind,
  entryId: ROW,
  voterProfileId: kind === 'VOTER' ? PROFILE : '',
  value,
  occurredAt,
  sequence
});

/**
 * E1 is edited at height 30 into E2. In that block V votes 10 on E2, and
 * takes it back at height 31. E2 wins the result after that: V has no vote
 * on the chain, and no release took one off it. Both of V's events are
 * behind the mirror's cursor, so a run reads no event of V. 6529.io stored
 * V's points as a voter's if V had its profile when they were read.
 */
function world(
  voterProfile: string | null,
  readWithProfile = voterProfile !== null
) {
  const store = new FakeMirrorStore();
  const index = new FakeMirrorIndex();
  store.chain.set(
    D,
    aChainDecisionState(
      aChainDecision({
        decisionId: D,
        legacyId: null,
        origin: 'native',
        status: 'published',
        nextResultTime: RESULT + 3_600_000,
        data: { counted: true, config: { timeLock: String(LOCK) } }
      }),
      {
        entries: [
          aChainEntry({
            entryId: E1,
            decisionId: D,
            origin: 'native',
            status: 'edited',
            data: {
              createdMs: CREATED,
              lastIncrease: { time: 0, height: 0, index: 0 },
              entryEditedTo: E2,
              editedHeight: EDIT_HEIGHT
            }
          }),
          aChainEntry({
            entryId: E2,
            decisionId: D,
            origin: 'native',
            status: 'winner',
            data: {
              createdMs: CREATED,
              lastIncrease: { time: 0, height: 0, index: 0 }
            }
          })
        ],
        results: [
          aChainResult({
            resultTime: RESULT,
            height: SETTLED_HEIGHT,
            data: {
              settledHeight: SETTLED_HEIGHT,
              winners: [{ entryId: E2, rank: 1, score: '5' }]
            }
          })
        ]
      }
    )
  );
  // 6529.io's drop shows E2 already; the result is not written yet.
  store.target.set(
    C,
    aTargetState(
      aCompetition({
        id: C,
        decisionConfig: { time_lock_ms: LOCK, next_decision_time: RESULT }
      }),
      {
        entries: [
          aTargetEntry({
            id: ROW,
            dropId: E1,
            submittedAt: CREATED,
            dropUpdatedAt: EDIT_AT
          })
        ],
        scoreHistory: readWithProfile
          ? [
              point('AGGREGATE', 10, EDIT_AT, 1),
              point('VOTER', 10, EDIT_AT, 1),
              point('AGGREGATE', 0, TAKEN_BACK, 2),
              point('VOTER', 0, TAKEN_BACK, 2)
            ]
          : [
              point('AGGREGATE', 10, EDIT_AT, 1),
              point('AGGREGATE', 0, TAKEN_BACK, 2)
            ]
      }
    )
  );
  index.events = [
    vote(EDIT_HEIGHT, 3, EDIT_AT, '0', '10'),
    vote(EDIT_HEIGHT + 1, 0, TAKEN_BACK, '10', '0')
  ];
  store.logged = () => index.events;
  store.blockTimesAt.set(EDIT_HEIGHT, EDIT_AT);
  store.blockTimesAt.set(SETTLED_HEIGHT, RESULT + 1_000);
  store.state = {
    ...store.state,
    network: 'net-1',
    eventsCursor: '31:0@net-1',
    indexGeneration: 1,
    indexHeight: 100,
    lastFullAt: NOW - 1000
  };
  store.live = [D];
  if (voterProfile) store.profiles.set(V, voterProfile);
  return { store, index };
}

/** One run, and the result writes it applied to the competition. */
async function run(store: FakeMirrorStore, index: FakeMirrorIndex) {
  const report = await new WavesChainMirror(
    store,
    index,
    () => WRITE,
    () => NOW,
    undefined,
    undefined,
    undefined,
    jest.fn().mockResolvedValue(null)
  ).run({ budgetMs: 10_000 });
  const results = store.applied
    .filter((a) => a.competitionId === C)
    .map((a) => a.writes.results);
  return { report, results };
}

describe('WavesChainMirror: a vote in the block of an edit', () => {
  afterEach(() => jest.restoreAllMocks());

  it('writes the winner vote of a voter whose only vote on the winner was in the block of its edit, taken back since', async () => {
    const { store, index } = world(PROFILE);
    const { report, results } = await run(store, index);
    expect(report.decisions.failed).toBe(0);
    expect(results.flatMap((r) => r.decisions.map((d) => d.id))).toEqual([
      resultDecisionId(C, RESULT)
    ]);
    // 10 for 30 s of the 60 s window: 5. The edit's block is read again
    // every run, and V's profile is looked up for it.
    expect(results.flatMap((r) => r.winnerVotes)).toEqual([
      {
        decisionId: resultDecisionId(C, RESULT),
        entryId: ROW,
        voterProfileId: PROFILE,
        value: 5
      }
    ]);
  });

  it('writes the result with no winner vote for a voter there with no profile', async () => {
    const { store, index } = world(null);
    const { report, results } = await run(store, index);
    expect(report.decisions.failed).toBe(0);
    expect(results.flatMap((r) => r.decisions.map((d) => d.id))).toEqual([
      resultDecisionId(C, RESULT)
    ]);
    expect(results.flatMap((r) => r.winnerVotes)).toEqual([]);
  });

  it('writes no winner vote from the block of the edit for a voter given its profile after both its events were read', async () => {
    // 6529.io stored the entry's total alone for both: V's vote of the
    // block, read again, would stand without its taking back. V counts as
    // a voter without a profile when voting: by its vote on the chain, none.
    const { store, index } = world(PROFILE, false);
    const { report, results } = await run(store, index);
    expect(report.decisions.failed).toBe(0);
    expect(results.flatMap((r) => r.decisions.map((d) => d.id))).toEqual([
      resultDecisionId(C, RESULT)
    ]);
    expect(results.flatMap((r) => r.winnerVotes)).toEqual([]);
    // The run says so.
    expect(report.waiting.edit_block_voter_not_stored).toBe(1);
  });
});
